/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/compiler.mjs
 *	@Date: 2026-11-22T09:39:54-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The zone compiler: zone + rrset values (the shapes of CLDMV/digby#14, already parsed by the reader) into an
 * immutable per-view snapshot shaped for authoritative lookup. Pure: no I/O, no rummage calls, no filesystem — values in,
 * frozen value out, one {@link ZoneError} refusal per invalid input.
 *
 * The exact snapshot shape, the refusal rules, the override precedence and the serial policies are documented in
 * `docs/snapshot.md`; that document and this file are meant to be read together.
 */

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { TYPE, formatName, isNameParseFailure, isWireError, parseName } from "./codec.mjs";
import { ZoneError, ZoneErrorCode, refuse } from "./errors.mjs";
import { parseStoredRrset } from "./records.mjs";

/** The rrset source values (#14). `manual` outranks the others inside one view. */
export const SOURCES = Object.freeze(["manual", "machines", "transfer", "acme"]);

/** The zone kinds (#14). */
export const ZONE_KINDS = Object.freeze(["primary", "secondary", "forward", "stub"]);

/** The serial policies. */
export const SERIAL_POLICIES = Object.freeze(["date", "increment"]);

/** The single view key of a zone with no `views[]` (every rrset is view-null there). */
export const IMPLICIT_VIEW = "all";

/** The ttl used when an rrset has none and the zone has no `defaultTtl`. */
export const DEFAULT_TTL = 3600;

/**
 * The glue address types: A/AAAA at a delegation name. Read from the seam PER CALL — the seam's surface may not be
 * captured when this module loads (nothing may read it at module-eval time).
 * @returns {number[]}
 */
function glueTypes() {
	return [TYPE.A, TYPE.AAAA];
}

/**
 * Compile one zone into its frozen, per-view snapshot.
 *
 * @param {object} zone - the zone value (#14): `name`, `kind`, `views[]`, `soa`, `serialPolicy`, `defaultTtl`, `disabled`, ...
 * @param {object[]} rrsets - the rrset values belonging to this zone (#14); the records may be parsed values or the
 *   canonical presentation strings the store holds — on the SERVED path (never a preview, never a disabled zone) they
 *   are converted to values (digby#61, `parseStoredRrset`)
 * @param {object|null} [previous] - the previous snapshot for this zone, or null on first compile
 * @param {{ now?: Date|number, preview?: boolean }} [options] - `now` pins the clock for the `date` serial policy
 *   (tests); default the real clock. `preview: true` (the r4 review's M8) relaxes ONLY the completeness checks — a
 *   missing apex SOA compiles against the stand-in SOA, the apex NS is required in NO view, and a secondary whose
 *   transfer has not brought its SOA is not refused — so a WRITE can be validated against a zone that is still being
 *   built, while every content, kind and shape rule still runs in every view. The served compile (the pass) never
 *   passes it.
 * @returns {object} the frozen snapshot (shape in docs/snapshot.md); a preview returns the compiled views for discard
 * @throws {import("./errors.mjs").ZoneError} on any refused input (codes in {@link ZoneErrorCode})
 */
export function compileZone(zone, rrsets, previous, options = {}) {
	const now = options.now instanceof Date ? options.now : typeof options.now === "number" ? new Date(options.now) : new Date();
	const preview = options.preview === true;
	validateZone(zone);

	const zoneLabels = parseOwner(zone.name, { zone: zone.name });
	const zoneKey = foldKey(zone.name);
	const hasViews = Array.isArray(zone.views) && zone.views.length > 0;
	const viewNames = hasViews ? [...zone.views].sort() : [IMPLICIT_VIEW];

	const rrsetList = Array.isArray(rrsets) ? rrsets : [];
	// A forward or stub zone carries NO rrsets (the Q4 decision): its content is the forwarding shape, and any record
	// in it is refused KIND_HAS_NO_DATA — a stray rrset there is shadow data the snapshot would never serve.
	if ((zone.kind === "forward" || zone.kind === "stub") && rrsetList.length > 0) {
		refuse(ZoneErrorCode.KIND_HAS_NO_DATA, `a ${zone.kind} zone carries no rrsets — "${rrsetList[0]?.name ?? "?"}" does not belong in one`, { zone: zone.name, field: "kind" });
	}
	// Every per-rrset rule runs WHATEVER `disabled` says (the r2 review's M4): a disabled zone is never served, but it
	// is still ruled — an rrset with an owner outside the zone, a bad wildcard, an unknown view or a negative ttl is
	// refused in a disabled zone exactly as in an enabled one. (Secondary and forward zones start disabled under the
	// plan; their records were otherwise building up unchecked.)
	for (let i = 0; i < rrsetList.length; i++) validateRrset(zone, zoneLabels, zoneKey, hasViews, viewNames, rrsetList[i], i);

	// THE STORED-FORM PARSE (digby#61): on the SERVED path only. The store holds each rrset's records as canonical
	// presentation strings (the record fields live in a JSON column, where bytes would silently round-trip as
	// `{"0":…}` objects), and the per-view compile below works on parsed values — so the rows are converted here,
	// after the per-rrset validation and before the per-view compile. The PREVIEW and the DISABLED-ZONE compile stay
	// CONTENT-BLIND: they judge shape and merged structure (the CNAME counts, the view tags, the kind rules), never
	// record content, so they compile the rows as stored and parse nothing — a zone-shape write costs no parse of
	// the zone, and the content rules a preview runs do not read rdata. A stored row whose records do not parse
	// (only data written outside the validate leaf can put one there) refuses BAD_RECORD here: the compile pass
	// classifies that a refusal and that zone alone stands down, `check` reports it, and deleting the row is allowed.
	const served = preview || zone.disabled ? rrsetList : rrsetList.map((rr) => parseStoredRrset(rr));

	if (zone.disabled) {
		// The per-view content rules (the CNAME exclusivity per view, on the merged data) run for a disabled zone too;
		// only the COMPLETENESS rules — the apex SOA and the apex NS — wait for the zone to be enabled, because a zone
		// is built record by record and a disabled one may be half-built. The compiled views are thrown away: the
		// disabled snapshot carries no content.
		const standInSoa = { ttl: ttlOf(zone), records: [zone.soa ?? null], source: "manual", comment: null };
		for (const view of viewNames) compileView(zone, zoneKey, view, rrsetList, standInSoa, { requireApexNs: false });
		return disabledSnapshot(zone, previous, now);
	}

	// A FORWARD or STUB zone compiles to its forwarding shape (the Q4 decision): no serial (the zone owns none), no
	// soa, no defaultTtl — one entry per covered view, `{ forward: { to } }` / `{ stub: { primaries } }`. The M6
	// fingerprint is taken over the canonical snapshot, so a forwarder change moves the fingerprint without a bump.
	// `forward.views` (optional) narrows the covered views to a subset of the zone's; absent, every view is covered.
	// The subset rule is the zone-value validator's above (a forward.views naming a view the zone does not list is
	// refused BAD_VIEW there, whatever `disabled` says), so the narrowing here needs no check of its own — every name
	// in it is one the zone lists.
	if (zone.kind === "forward" || zone.kind === "stub") {
		const narrowed = zone.kind === "forward" && Array.isArray(zone.forward.views) && zone.forward.views.length > 0 ? zone.forward.views : viewNames;
		const views = {};
		for (const v of narrowed) views[v] = zone.kind === "forward" ? { forward: { to: [...zone.forward.to] } } : { stub: { primaries: [...zone.secondary.primaries] } };
		return deepFreeze({ zone: zone.name, kind: zone.kind, disabled: false, fingerprint: zoneFingerprint(views), views });
	}

	// An ENABLED secondary that has not been transferred (no SOA yet) is not served: the compile reports
	// NOT_TRANSFERRED and the pass leaves the zone's last good snapshot standing. Enabling it is not a write refusal
	// (the record rules admit it); the transfer brings the SOA, and from then on the zone compiles like a primary.
	// A PREVIEW never refuses it (the r4 review's M8): the write runs every per-view content rule against the stand-in
	// SOA instead, so a coexistence hiding behind the transfer gate is refused at the write that creates it.
	if (zone.kind === "secondary" && !(zone.soa && typeof zone.soa === "object") && !preview) {
		refuse(ZoneErrorCode.NOT_TRANSFERRED, `zone "${zone.name}" is a secondary whose transfer has not brought its soa yet — nothing is served until then`, { zone: zone.name });
	}

	if (!zone.soa || typeof zone.soa !== "object") {
		if (!preview) refuse(ZoneErrorCode.APEX_SOA_REQUIRED, `zone "${zone.name}" carries no soa rdata`, { zone: zone.name });
	}

	// The synthesized apex SOA, one frozen object shared by every view (the zone value owns the SOA; an rrset never carries
	// one — SOA-typed rrsets on input are ignored). A preview of a zone whose SOA has not landed yet carries the
	// stand-in (a null record) — the completeness refusal is relaxed, the apex node is not: CNAME_AT_APEX still fires.
	const soa = { ttl: ttlOf(zone), records: [zone.soa ?? null], source: "manual", comment: null };

	// A PREVIEW runs every per-view content rule with the apex NS required in NO view (the r4 review's M8): the
	// snapshot itself is discarded — the verdict is the refusals — so the early return skips the serial bookkeeping.
	if (preview) {
		const previewViews = {};
		for (const view of viewNames) previewViews[view] = compileView(zone, zoneKey, view, rrsetList, soa, { requireApexNs: false });
		return { views: previewViews };
	}

	const views = {};
	for (const view of viewNames) views[view] = compileView(zone, zoneKey, view, served, soa);

	const serial = nextSerial(zone, views, previous, now);

	return deepFreeze({
		zone: zone.name,
		kind: zone.kind,
		disabled: false,
		serial,
		defaultTtl: ttlOf(zone),
		soa,
		views,
		// The content fingerprint this compile computed (see zoneFingerprint): the persisted compile pass writes it
		// beside the serial, and the next compile — a restart among them — compares against it, so an unchanged zone
		// keeps its serial across boots (the r2 review's M5).
		fingerprint: zoneFingerprint(views)
	});
}

/** @param {object} zone @returns {number} */
function ttlOf(zone) {
	return zone.defaultTtl ?? DEFAULT_TTL;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate the zone value itself. Runs even for a disabled zone (a malformed zone is malformed either way) — and the
 * record model's validate leaf runs it on every zone write for the same reason (the r2 review's M4: a disabled zone
 * skips nothing but the completeness rules). Exported for that leaf; the compiler is the one source of truth.
 * @param {object} zone
 */
export function validateZone(zone) {
	if (!zone || typeof zone !== "object") refuse(ZoneErrorCode.BAD_ZONE, "a zone must be an object");
	if (typeof zone.name !== "string" || zone.name.length === 0) refuse(ZoneErrorCode.BAD_ZONE, "a zone needs a name", { zone: String(zone.name), field: "name" });
	try {
		parseName(zone.name);
	} catch (err) {
		// Only a wire error whose code is a name-parse failure (the `isNameParseFailure` allowlist) gets mapped, with
		// the original as cause. Everything else propagates (fail closed, digby#59 part 3): a ZoneError escaping the
		// seam is this package's own wiring refusal (e.g. WIRE_NOT_READY), a TypeError is a broken wire leaf — never
		// a name-parse failure.
		if (!isNameParseFailure(err)) throw err;
		refuse(ZoneErrorCode.BAD_ZONE, `zone name "${zone.name}" does not parse as an absolute name`, { zone: zone.name, field: "name", cause: err });
	}
	if (!ZONE_KINDS.includes(zone.kind)) refuse(ZoneErrorCode.BAD_ZONE, `zone kind ${JSON.stringify(zone.kind)} is not one of ${ZONE_KINDS.join(", ")}`, { zone: zone.name, field: "kind" });
	if (zone.views !== undefined && zone.views !== null) {
		if (!Array.isArray(zone.views)) refuse(ZoneErrorCode.BAD_ZONE, "zone.views must be an array of view names", { zone: zone.name, field: "views" });
		const seen = new Set();
		for (const v of zone.views) {
			if (typeof v !== "string" || v.length === 0) refuse(ZoneErrorCode.BAD_ZONE, "every view name must be a non-empty string", { zone: zone.name, field: "views" });
			if (seen.has(v)) refuse(ZoneErrorCode.BAD_ZONE, `duplicate view "${v}"`, { zone: zone.name, field: "views" });
			seen.add(v);
		}
	}
	if (zone.defaultTtl !== undefined && zone.defaultTtl !== null && !isTtl(zone.defaultTtl)) {
		refuse(ZoneErrorCode.BAD_ZONE, `zone.defaultTtl ${JSON.stringify(zone.defaultTtl)} is not a non-negative integer`, { zone: zone.name, field: "defaultTtl" });
	}
	if (zone.serialPolicy !== undefined && zone.serialPolicy !== null && !SERIAL_POLICIES.includes(zone.serialPolicy)) {
		refuse(ZoneErrorCode.BAD_SERIAL_POLICY, `serialPolicy ${JSON.stringify(zone.serialPolicy)} is not one of ${SERIAL_POLICIES.join(", ")}`, { zone: zone.name, field: "serialPolicy" });
	}
	// The zone value's structured extras (the r2 review's S3 — the codec never checked them): whatever their presence
	// (a pre-transfer secondary carries none), their SHAPE is ruled whatever `disabled` says.
	checkSoaShape(zone.soa, zone.name);
	checkForwardShape(zone.forward, zone.name);
	checkSecondaryShape(zone.secondary, zone.name);
	if (zone.dnssec !== undefined && zone.dnssec !== null && typeof zone.dnssec !== "boolean") {
		refuse(ZoneErrorCode.BAD_ZONE, `zone.dnssec ${JSON.stringify(zone.dnssec)} is not a boolean`, { zone: zone.name, field: "dnssec" });
	}
	// THE RULES BY KIND (the Q4 decision, PLAN §6.4): the required block is checked for EVERY zone, enabled or
	// disabled — the r2 round's "shape only when present" deviation ends here — and a forward or stub zone carries
	// no `soa` at all (their snapshot has none to carry; the r2 review's P5a shape is the primary's).
	if (zone.kind === "secondary" || zone.kind === "stub") {
		if (!zone.secondary || typeof zone.secondary !== "object" || !Array.isArray(zone.secondary.primaries) || zone.secondary.primaries.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, `a ${zone.kind} zone needs a secondary.primaries block (a non-empty array)`, { zone: zone.name, field: "secondary" });
		}
	}
	if (zone.kind === "forward") {
		if (!zone.forward || typeof zone.forward !== "object" || !Array.isArray(zone.forward.to) || zone.forward.to.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, "a forward zone needs a forward.to block (a non-empty array)", { zone: zone.name, field: "forward" });
		}
	}
	if ((zone.kind === "forward" || zone.kind === "stub") && zone.soa !== undefined && zone.soa !== null) {
		refuse(ZoneErrorCode.BAD_ZONE, `a ${zone.kind} zone carries no soa — its snapshot has none`, { zone: zone.name, field: "soa" });
	}
	// THE BLOCKS A KIND USES (the r4 review's nit): a zone carries only the block(s) its kind uses — a `secondary`
	// block on a primary or forward zone, a `forward` block on anything but a forward zone, is leftover shape from
	// another kind, refused on the field it names. A kind change drops the old block in the same write: the merged
	// value is what is ruled here, so the write itself must carry the drop (the block field set to null).
	if (zone.secondary !== undefined && zone.secondary !== null && zone.kind !== "secondary" && zone.kind !== "stub") {
		refuse(ZoneErrorCode.BAD_ZONE, `a ${zone.kind} zone carries no secondary block — drop it with the kind change`, { zone: zone.name, field: "secondary" });
	}
	if (zone.forward !== undefined && zone.forward !== null && zone.kind !== "forward") {
		refuse(ZoneErrorCode.BAD_ZONE, `a ${zone.kind} zone carries no forward block — drop it with the kind change`, { zone: zone.name, field: "forward" });
	}
	// `dnssec` (a boolean for now — the ref shape waits for digby-ext-dnssec): a forward or stub zone carries NO
	// dnssec — its snapshot is the forwarding shape and signs nothing. A kind change to one drops it in the same
	// write, the field set to null, the same drop the blocks' rule above wants; a primary or a secondary carries it
	// as before.
	if (zone.dnssec !== undefined && zone.dnssec !== null && (zone.kind === "forward" || zone.kind === "stub")) {
		refuse(ZoneErrorCode.BAD_ZONE, `a ${zone.kind} zone carries no dnssec — its snapshot has none to sign`, { zone: zone.name, field: "dnssec" });
	}
	// `forward.views` narrows the covered views (the Q4 decision): it names views the zone itself lists — so a
	// viewless zone accepts only an EMPTY one (the r4 review's nit), and the rule runs whatever `disabled` says (the
	// shapes are ruled in both states; the enabling write is not the first refusal).
	if (zone.kind === "forward" && Array.isArray(zone.forward?.views) && zone.forward.views.length > 0) {
		const listed = Array.isArray(zone.views) && zone.views.length > 0 ? zone.views : [];
		for (const v of zone.forward.views) {
			if (!listed.includes(v)) {
				refuse(ZoneErrorCode.BAD_VIEW, `zone.forward.views names "${v}", which the zone does not list${listed.length === 0 ? " (the zone has no views)" : ` (its views: ${listed.join(", ")})`}`, { zone: zone.name, view: v });
			}
		}
	}
}

/**
 * Is `value` an IP literal (IPv4 or IPv6), optionally with a port — `1.2.3.4:5353` or `[::1]:5353`, the port 1-65535?
 * A hostname is refused: a forwarder address is what the wire dials, and a name here would be resolved by whoever
 * reads the snapshot (the Q4 decision's addresses rule).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isForwarderAddress(value) {
	if (typeof value !== "string" || value.length === 0) return false;
	// An IPv6 ZONE ID (`fe80::1%eth0`) is not a dialable literal here — the interface is a property of the dialing
	// host, not of the forwarder (the r4 review's nit).
	if (value.includes("%")) return false;
	let host = value;
	let port = null;
	if (value.startsWith("[")) {
		const close = value.indexOf("]");
		if (close === -1) return false;
		host = value.slice(1, close);
		// The brackets are the IPv6 literal's spelling — a bracketed IPv4 (`[1.2.3.4]:53`) is refused (the r4 review's nit).
		if (isIP(host) !== 6) return false;
		const rest = value.slice(close + 1);
		if (rest !== "" && !rest.startsWith(":")) return false;
		port = rest === "" ? null : rest.slice(1);
	} else {
		const colon = value.lastIndexOf(":");
		// One colon and it splits host:port; several and it is a bare IPv6 (a bare v6 never carries a port unbracketed).
		if (colon !== -1 && (value.indexOf(":") === colon || isIP(value.slice(0, colon)) === 4)) {
			host = value.slice(0, colon);
			port = value.slice(colon + 1);
		}
	}
	if (isIP(host) === 0) return false;
	if (port === null) return true;
	if (!/^\d+$/.test(port)) return false;
	const n = Number(port);
	return n >= 1 && n <= 65535;
}

/**
 * The SOA's shape, when one is present: the five timers and the serial are non-negative integers, `mname`/`rname` are
 * absolute names. A missing or null SOA is not a shape error — the completeness rule (an ENABLED zone carries one)
 * owns that refusal.
 * @param {unknown} soa
 * @param {string} zoneName - for the message and the context
 */
function checkSoaShape(soa, zoneName) {
	if (soa === undefined || soa === null) return;
	if (typeof soa !== "object" || Array.isArray(soa)) {
		refuse(ZoneErrorCode.BAD_ZONE, `zone soa ${JSON.stringify(soa)} is not an object`, { zone: zoneName, field: "soa" });
	}
	for (const key of ["mname", "rname"]) {
		const value = soa[key];
		if (typeof value !== "string" || value.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, `the soa's ${key} must be an absolute name`, { zone: zoneName, field: "soa" });
		}
		try {
			parseName(value);
		} catch (err) {
			// Fail closed on the wire's own class (digby#59 part 3, the r2 review's N3): a wire failure is mapped
			// to the refusal the name error is; anything else propagates — a wire bug is never a caller's BAD_ZONE.
			if (!isWireError(err)) throw err;
			refuse(ZoneErrorCode.BAD_ZONE, `the soa's ${key} "${value}" does not parse as an absolute name`, { zone: zoneName, field: "soa", cause: err });
		}
	}
	for (const key of ["serial", "refresh", "retry", "expire", "minimum"]) {
		const value = soa[key];
		// `serial` is optional (the server fills it in — it is overwritten when the SOA is served or exported, so a
		// create carries none); every one of the five, when present, is a 32-bit unsigned integer — the space the
		// DNS protocol carries, the r2 review's nit for the timers and the serial alike.
		if (value === undefined || value === null) {
			if (key === "serial") continue;
			refuse(ZoneErrorCode.BAD_ZONE, `the soa's ${key} ${JSON.stringify(value)} is not a non-negative integer`, { zone: zoneName, field: "soa" });
		}
		if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
			refuse(ZoneErrorCode.BAD_ZONE, `the soa's ${key} ${JSON.stringify(value)} is not a 32-bit unsigned integer`, { zone: zoneName, field: "soa" });
		}
	}
}

/**
 * The `forward` block's shape, when one is present: an object whose `to` is a non-empty array of forwarder addresses —
 * IP literals, optionally with a port (the Q4 decision's addresses rule; a hostname is refused, `isForwarderAddress`)
 * — and an optional `views[]` of non-empty strings.
 * @param {unknown} forward
 * @param {string} zoneName
 */
function checkForwardShape(forward, zoneName) {
	if (forward === undefined || forward === null) return;
	if (typeof forward !== "object" || Array.isArray(forward)) {
		refuse(ZoneErrorCode.BAD_ZONE, `zone forward ${JSON.stringify(forward)} is not an object`, { zone: zoneName, field: "forward" });
	}
	if (!Array.isArray(forward.to) || forward.to.length === 0) {
		refuse(ZoneErrorCode.BAD_ZONE, "zone.forward.to must be a non-empty array of forwarder addresses", { zone: zoneName, field: "forward" });
	}
	for (const item of forward.to) {
		if (typeof item !== "string" || item.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, `every forwarder in zone.forward.to must be a non-empty string, got ${JSON.stringify(item)}`, { zone: zoneName, field: "forward" });
		}
		if (!isForwarderAddress(item)) {
			refuse(ZoneErrorCode.BAD_ZONE, `every forwarder in zone.forward.to must be an IP literal (IPv4 or IPv6, optionally with a port), got ${JSON.stringify(item)}`, { zone: zoneName, field: "forward" });
		}
	}
	if (forward.views !== undefined && forward.views !== null) {
		if (!Array.isArray(forward.views)) refuse(ZoneErrorCode.BAD_ZONE, "zone.forward.views must be an array of view names", { zone: zoneName, field: "forward" });
		for (const v of forward.views) {
			if (typeof v !== "string" || v.length === 0) refuse(ZoneErrorCode.BAD_ZONE, "every name in zone.forward.views must be a non-empty string", { zone: zoneName, field: "forward" });
		}
	}
}

/**
 * The `secondary` block's shape, when one is present: an object whose `primaries` is a non-empty array of primary
 * addresses — IP literals, optionally with a port (the Q4 decision's addresses rule).
 * @param {unknown} secondary
 * @param {string} zoneName
 */
function checkSecondaryShape(secondary, zoneName) {
	if (secondary === undefined || secondary === null) return;
	if (typeof secondary !== "object" || Array.isArray(secondary)) {
		refuse(ZoneErrorCode.BAD_ZONE, `zone secondary ${JSON.stringify(secondary)} is not an object`, { zone: zoneName, field: "secondary" });
	}
	if (!Array.isArray(secondary.primaries) || secondary.primaries.length === 0) {
		refuse(ZoneErrorCode.BAD_ZONE, "zone.secondary.primaries must be a non-empty array of primary addresses", { zone: zoneName, field: "secondary" });
	}
	for (const item of secondary.primaries) {
		if (typeof item !== "string" || item.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, `every primary in zone.secondary.primaries must be a non-empty string, got ${JSON.stringify(item)}`, { zone: zoneName, field: "secondary" });
		}
		if (!isForwarderAddress(item)) {
			refuse(ZoneErrorCode.BAD_ZONE, `every primary in zone.secondary.primaries must be an IP literal (IPv4 or IPv6, optionally with a port), got ${JSON.stringify(item)}`, { zone: zoneName, field: "secondary" });
		}
	}
}

/**
 * Validate one rrset against its zone: owner inside the zone, wildcard placement, ttl, view tag, source, records.
 * @param {object} zone
 * @param {Uint8Array[]} zoneLabels
 * @param {string} zoneKey
 * @param {boolean} hasViews
 * @param {string[]} viewNames
 * @param {object} rr
 * @param {number} index
 */
function validateRrset(zone, zoneLabels, zoneKey, hasViews, viewNames, rr, index) {
	const ctx = { zone: zone.name, view: rr?.view ?? null };
	if (!rr || typeof rr !== "object") refuse(ZoneErrorCode.BAD_RECORD, `rrset #${index} is not an object`, ctx);
	if (typeof rr.name !== "string" || rr.name.length === 0) refuse(ZoneErrorCode.BAD_OWNER, `rrset #${index} has no name`, ctx);
	const labels = parseOwner(rr.name, ctx);
	ctx.owner = rr.name;
	ctx.type = rr.type;
	if (!insideZone(labels, zoneLabels)) refuse(ZoneErrorCode.BAD_OWNER, `"${rr.name}" is not inside zone "${zone.name}"`, ctx);
	if (rr.zone !== undefined && rr.zone !== null) {
		try {
			if (foldKey(rr.zone) !== zoneKey) {
				refuse(ZoneErrorCode.BAD_OWNER, `rrset for "${rr.name}" claims zone ${JSON.stringify(rr.zone)}, not "${zone.name}"`, ctx);
			}
		} catch (err) {
			// Fail closed on the wire's own class (digby#59 part 3, the r2 review's N3): a wire failure is mapped to
			// the caller-shape refusal it is; anything else propagates — a wire bug is never a caller's BAD_OWNER
			// (errors.mjs's contract).
			if (!isWireError(err)) throw err;
			refuse(ZoneErrorCode.BAD_OWNER, `rrset for "${rr.name}" claims zone ${JSON.stringify(rr.zone)}, which does not parse as an absolute name`, { ...ctx, cause: err });
		}
	}
	checkWildcard(labels, rr.name, ctx);
	if (!Number.isInteger(rr.type) || rr.type < 0 || rr.type > 0xffff) {
		refuse(ZoneErrorCode.BAD_RECORD, `rrset for "${rr.name}" has type ${JSON.stringify(rr.type)}, which is not a type number (0-65535)`, ctx);
	}
	if (rr.view !== undefined && rr.view !== null) {
		if (!hasViews) refuse(ZoneErrorCode.BAD_VIEW, `rrset for "${rr.name}" is tagged view "${rr.view}" but the zone has no views`, ctx);
		if (!viewNames.includes(rr.view)) refuse(ZoneErrorCode.BAD_VIEW, `rrset for "${rr.name}" is tagged view "${rr.view}", which the zone does not list`, ctx);
	}
	if (!isTtl(rr.ttl)) refuse(ZoneErrorCode.BAD_TTL, `rrset for "${rr.name}" (${rr.type}) has ttl ${JSON.stringify(rr.ttl)}`, ctx);
	if (!Array.isArray(rr.records) || rr.records.length === 0) refuse(ZoneErrorCode.BAD_RECORD, `rrset for "${rr.name}" (${rr.type}) carries no records`, ctx);
	const source = rr.source ?? "manual";
	if (!SOURCES.includes(source)) refuse(ZoneErrorCode.BAD_SOURCE, `rrset for "${rr.name}" (${rr.type}) has source ${JSON.stringify(source)}`, ctx);
}

/**
 * Parse an owner name into labels, mapping a codec parse failure to {@link ZoneErrorCode.BAD_OWNER}.
 * @param {string} name
 * @param {{ zone: string, view: string|null }} ctx
 * @returns {Uint8Array[]}
 */
function parseOwner(name, ctx) {
	try {
		return parseName(name);
	} catch (err) {
		// Fail closed on the wire's own class (digby#59 part 3, the r2 review's N3): a wire failure is mapped to the
		// refusal the name error is; anything else propagates — a wire bug is never a caller's BAD_OWNER.
		if (!isWireError(err)) throw err;
		return refuse(ZoneErrorCode.BAD_OWNER, `"${name}" does not parse as an absolute name`, { ...ctx, cause: err });
	}
}

/** @param {unknown} ttl @returns {boolean} */
function isTtl(ttl) {
	return ttl === undefined || ttl === null || (typeof ttl === "number" && Number.isInteger(ttl) && ttl >= 0);
}

/**
 * The wildcard rule: a `*` may appear only as the sole character of the owner's FIRST label (a normal `*.example.` style
 * wildcard one or more labels below the apex); a `*` in any other label, or inside a label (`ab*d`), is refused. The apex
 * itself can never carry the `*` (it is a different name), so no separate apex check is needed. Escapes do NOT exempt a
 * star: the parser decodes presentation escapes before labels reach this check, so `\*` and `\052` arrive as the byte
 * 0x2a like any other star — inside a label it is refused, and as the sole character of the first label it IS the wildcard.
 * @param {Uint8Array[]} labels
 * @param {string} name - for the message only
 * @param {{ zone: string, view: string|null }} ctx
 */
function checkWildcard(labels, name, ctx) {
	for (let i = 0; i < labels.length; i++) {
		let stars = 0;
		for (const byte of labels[i]) if (byte === 0x2a) stars++;
		if (stars === 0) continue;
		if (i === 0 && labels[i].length === 1) continue;
		refuse(ZoneErrorCode.BAD_WILDCARD, `"${name}" places a \`*\` outside the owner's first label`, ctx);
	}
}

/**
 * Is `labels` the zone itself or strictly inside it? Case-insensitive per label (the DNS way).
 * @param {Uint8Array[]} labels
 * @param {Uint8Array[]} zoneLabels
 * @returns {boolean}
 */
function insideZone(labels, zoneLabels) {
	if (labels.length < zoneLabels.length) return false;
	for (let i = 0; i < zoneLabels.length; i++) {
		if (!labelEquals(labels[labels.length - zoneLabels.length + i], zoneLabels[i])) return false;
	}
	return true;
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} ASCII case-insensitive label equality */
function labelEquals(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i], y = b[i];
		if (x !== y && fold(x) !== fold(y)) return false;
	}
	return true;
}

/** @param {number} c @returns {number} */
function fold(c) {
	return c >= 0x41 && c <= 0x5a ? c + 0x20 : c;
}

// ---------------------------------------------------------------------------
// Per-view compilation
// ---------------------------------------------------------------------------

/**
 * Compile one view: expand the null-view rrsets into it, apply the override precedence, merge, check the CNAME rules,
 * mark delegations, glue and empty non-terminals.
 * @param {object} zone
 * @param {string} zoneKey
 * @param {string} view
 * @param {object[]} rrsetList
 * @param {object} soa - the synthesized apex SOA (shared frozen object, placed on the apex node of every view)
 * @param {{ requireApexNs?: boolean }} [opts] - `requireApexNs: false` relaxes the one COMPLETENESS rule (a disabled
 *   zone's content check runs everything else; the r2 review's M4)
 * @returns {{ nodes: object }}
 */
function compileView(zone, zoneKey, view, rrsetList, soa, { requireApexNs = true } = {}) {
	// 1. Group every rrset visible in this view (its own tag, or null = all views) by name+type.
	const groups = new Map();
	for (const rr of rrsetList) {
		if (rr.type === TYPE.SOA) continue; // the SOA lives on the zone value; an rrset cannot override it
		if (rr.view !== view && rr.view !== null && rr.view !== undefined) continue;
		const gk = foldKey(rr.name) + "\u0000" + rr.type;
		let group = groups.get(gk);
		if (!group) groups.set(gk, (group = { name: foldKey(rr.name), type: rr.type, entries: [] }));
		group.entries.push(rr);
	}

	// 2. Override precedence: within one group, a manual entry drops the sourced entries carrying the SAME view tag (the
	//    tag exactly — null included). So a manual rrset tagged view V overrides a sourced rrset tagged view V for the
	//    same name+type; a manual record tagged view A does NOT override a sourced record tagged view B, nor a sourced
	//    record tagged null (that one serves every view, and the manual one was scoped to A alone). On a viewless zone
	//    every tag is null, so a manual record overrides the sourced record it shares the name+type with.
	for (const group of groups.values()) {
		const tags = new Set(group.entries.map((e) => e.view ?? null));
		for (const tag of tags) {
			const hasManual = group.entries.some((e) => (e.source ?? "manual") === "manual" && (e.view ?? null) === tag);
			if (hasManual) group.entries = group.entries.filter((e) => (e.source ?? "manual") === "manual" || (e.view ?? null) !== tag);
		}
	}

	// 3. Merge the surviving entries of each group into one snapshot rrset.
	const nodes = { [zoneKey]: { ent: false, delegation: false, glue: false, rrsets: { [TYPE.SOA]: soa } } };
	for (const group of groups.values()) {
		let node = nodes[group.name];
		if (!node) nodes[group.name] = node = { ent: false, delegation: false, glue: false, rrsets: {} };
		const manual = group.entries.filter((e) => (e.source ?? "manual") === "manual");
		const records = group.entries.flatMap((e) => e.records);
		const withTtl = group.entries.find((e) => typeof e.ttl === "number");
		node.rrsets[group.type] = {
			ttl: withTtl ? withTtl.ttl : ttlOf(zone),
			records,
			source: manual.length > 0 ? "manual" : group.entries[0].source ?? "manual",
			comment: group.entries.map((e) => e.comment ?? null).find((c) => c !== null) ?? null
		};
	}

	// 4. CNAME rules, per view, on the merged data.
	for (const [key, node] of Object.entries(nodes)) {
		const cname = node.rrsets[TYPE.CNAME];
		if (!cname) continue;
		if (key === zoneKey) refuse(ZoneErrorCode.CNAME_AT_APEX, "a CNAME at the zone apex", { zone: zone.name, view, type: TYPE.CNAME, owner: key });
		if (cname.records.length > 1) refuse(ZoneErrorCode.CNAME_MULTIPLE, `"${key}" carries ${cname.records.length} CNAME records in view "${view}"`, { zone: zone.name, view, type: TYPE.CNAME, owner: key });
		if (Object.keys(node.rrsets).length > 1) refuse(ZoneErrorCode.CNAME_COEXISTENCE, `"${key}" has a CNAME beside other data in view "${view}"`, { zone: zone.name, view, type: TYPE.CNAME, owner: key });
	}

	// 5. Zone cuts: a non-apex name with an NS rrset. Its A/AAAA are glue; everything strictly below a cut is glue-only.
	const cutKeys = [];
	for (const [key, node] of Object.entries(nodes)) {
		if (key !== zoneKey && node.rrsets[TYPE.NS]) {
			node.delegation = true;
			cutKeys.push(key);
		}
	}
	for (const [key, node] of Object.entries(nodes)) {
		if (cutKeys.some((cut) => key !== cut && below(key, cut))) node.glue = true;
		if (!node.delegation) continue;
		for (const type of glueTypes()) if (node.rrsets[type]) node.rrsets[type].glue = true;
	}

	// 6. The apex needs its NS (the SOA is already in place from the zone value) — the one completeness rule a
	//    DISABLED zone's content check relaxes.
	if (requireApexNs && !nodes[zoneKey].rrsets[TYPE.NS]) {
		refuse(ZoneErrorCode.APEX_NS_REQUIRED, `zone "${zone.name}" has no NS rrset at its apex`, { zone: zone.name, view, type: TYPE.NS });
	}

	// 7. Empty non-terminals: a name with no records of its own but with descendants that have them EXISTS (the server
	//    answers empty NOERROR there). Added for every ancestor of a record-owning name, up to but excluding the apex —
	//    and never at or below a zone cut, where the child zone owns the name space.
	const recordKeys = Object.keys(nodes).filter((k) => k !== zoneKey && Object.keys(nodes[k].rrsets).length > 0);
	for (const key of recordKeys) {
		for (let parent = parentOf(key); parent && parent !== zoneKey; parent = parentOf(parent)) {
			if (nodes[parent]) continue;
			if (cutKeys.some((cut) => parent === cut || below(parent, cut))) continue;
			nodes[parent] = { ent: true, delegation: false, glue: false, rrsets: {} };
		}
	}

	return { nodes: deepFreeze(nodes) };
}

/**
 * The snapshot's node key for a name: the codec's canonical form (escape-normalized, absolute) with ASCII case folded.
 * For ordinary names that is simply the lowercase absolute name — `formatName` only ever emits `\DDD`-style escapes, so
 * lowercasing the whole string folds exactly the letters. Also the record model's key form (the derived unique `key` of
 * an rrset, the snapshot-state's per-zone key, the case-insensitive zone lookups), so one spelling answers everywhere.
 * @param {string} name
 * @returns {string}
 */
export function foldKey(name) {
	return formatName(parseName(name)).toLowerCase();
}

/**
 * Is `key` strictly below `cut`? Both are dotted absolute keys in the codec's canonical folded form, so the test is a
 * LABEL-SEQUENCE suffix match — only the unescaped dots separate labels, because `\.` inside a label is label content
 * (`a\.b.example.` is NOT below the cut `b.example.`, though the raw string ends with ".b.example."). A root cut `.`
 * matches everything, which is correct — everything is below the root.
 * @param {string} key
 * @param {string} cut
 * @returns {boolean}
 */
export function below(key, cut) {
	if (cut === ".") return key !== ".";
	const cutLabels = splitLabels(cut);
	const keyLabels = splitLabels(key);
	if (keyLabels.length <= cutLabels.length) return false;
	return cutLabels.every((label, i) => keyLabels[keyLabels.length - cutLabels.length + i] === label);
}

/**
 * Split a canonical dotted key into its labels. The trailing dot TERMINATES the last label — an absolute name's labels
 * never end in an empty string, and the root key's single label is the empty string. Only unescaped dots separate
 * labels; a `\X` escape (a literal dot in a label among them) is label content.
 * @param {string} key
 * @returns {string[]}
 */
export function splitLabels(key) {
	const labels = [];
	let label = "";
	for (let i = 0; i < key.length; i++) {
		const ch = key[i];
		if (ch === "\\") {
			label += ch + (key[i + 1] ?? "");
			i++;
		} else if (ch === ".") {
			labels.push(label);
			label = "";
		} else label += ch;
	}
	return labels;
}

/**
 * The parent of a dotted key (drop the first label). The root returns "". Label boundaries are the unescaped dots —
 * escaped dots (`\.`) are label content, not separators.
 * @param {string} key
 * @returns {string}
 */
function parentOf(key) {
	const labels = splitLabels(key);
	if (labels.length <= 1) return "";
	return labels.slice(1).join(".") + "."; // re-terminate: the absolute form keeps its trailing dot
}

// ---------------------------------------------------------------------------
// Serial
// ---------------------------------------------------------------------------

/**
 * The new serial. The zone has one serial (its SOA's); it bumps only when some view's CONTENT changed — content being the
 * set of (name, type, ttl, records) tuples, comments excluded. Unchanged content keeps the previous serial exactly.
 * @param {object} zone
 * @param {object} views - the freshly compiled views
 * @param {object|null} previous
 * @param {Date} now
 * @returns {number}
 */
function nextSerial(zone, views, previous, now) {
	const prev = previous && typeof previous.serial === "number" ? previous.serial : null;
	if (!contentChanged(views, previous) && prev !== null) return prev;

	const policy = zone.serialPolicy ?? "date";
	// +1 in the 32-bit space: at the top of the range the increment wraps to 0 — the RFC 1982 rollover, not a regression.
	if (policy === "increment") return wrapSerial((prev ?? 0) + 1);

	// date: YYYYMMDDNN (RFC 1912). Same calendar day as the previous serial -> NN+1; NN saturating at 99 rolls to the
	// next day at 01. Anything else starts the day at 01. Monotonic guard last: a candidate at or below the previous
	// serial (a clock stepped back, or an increment-era serial larger than today's date form) becomes prev + 1. The
	// serial is a 32-bit space (RFC 1982), so every path wraps through wrapSerial — a serial past 2^32-1 rolls to 0 and
	// is never emitted past the space.
	const day = now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
	let candidate;
	if (prev !== null && Math.floor(prev / 100) === day) {
		candidate = prev % 100 >= 99 ? dayAfter(now) * 100 + 1 : prev + 1;
	} else {
		candidate = day * 100 + 1;
	}
	if (prev !== null && candidate <= prev) candidate = prev + 1;
	return wrapSerial(candidate);
}

/**
 * Wrap a candidate serial into the 32-bit space the DNS protocol carries (RFC 1982 serial arithmetic): a serial past
 * 2^32-1 rolls to 0. The single place the wrap applies — the increment path and the date path's day and monotonic
 * guard all produce plain candidates, and this closes each of them into [0, 2^32-1].
 * @param {number} candidate
 * @returns {number} the serial, in [0, 2^32-1]
 */
function wrapSerial(candidate) {
	return ((candidate % 0x100000000) + 0x100000000) % 0x100000000;
}

/**
 * The calendar day after `now`, as YYYYMMDD.
 * @param {Date} now
 * @returns {number}
 */
function dayAfter(now) {
	const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
	return t.getUTCFullYear() * 10000 + (t.getUTCMonth() + 1) * 100 + t.getUTCDate();
}

/**
 * Did any view's content change against the previous snapshot? A view added or removed counts as a change.
 *
 * When the previous state carries the zone's whole-content fingerprint (`previous.fingerprint` — a full snapshot of
 * this compiler, or the `{ serial, fingerprint }` stub the persisted compile pass builds from the zone record), it IS
 * the comparison: one string against the fresh compile's (the r2 review's M5 — a restart rebuilds no views, so the
 * per-view compare would call everything changed; the persisted fingerprint is what survives the boot). Without one,
 * the comparison is the per-view fingerprint walk over the previous snapshot's views.
 * @param {object} views
 * @param {object|null} previous
 * @returns {boolean}
 */
function contentChanged(views, previous) {
	if (typeof previous?.fingerprint === "string") return previous.fingerprint !== zoneFingerprint(views);
	const prevViews = previous && typeof previous === "object" ? previous.views ?? {} : {};
	const now = Object.keys(views);
	const before = Object.keys(prevViews);
	if (now.length !== before.length || now.some((v) => !(v in prevViews))) return true;
	for (const v of now) {
		if (viewFingerprint(views[v].nodes) !== viewFingerprint(prevViews[v]?.nodes ?? {})) return true;
	}
	return false;
}

/**
 * The whole zone's content fingerprint: the sha-256 DIGEST (64 hex characters) of the canonical content string — every
 * view's fingerprint, in view order. The digest is what the persisted compile pass stores on the zone record beside the
 * serial, and the next compile (a restart among them) compares against — an unchanged zone keeps its serial across
 * boots (the r3 review's M6: the whole text used to ride the zone record, history growing by the zone's size per
 * change; the digest is a fixed 64 characters whatever the zone holds).
 * @param {object} views - the freshly compiled views (`{ [view]: { nodes } }`, or a kind-aware view entry — a
 *   forwarding/stub snapshot's `{ forward: { to } }` / `{ stub: { primaries } }`)
 * @returns {string} 64 lowercase hex characters
 */
export function zoneFingerprint(views) {
	const canonical = Object.keys(views)
		.sort()
		.map((v) => `${v}\u0000${views[v].nodes ? viewFingerprint(views[v].nodes) : canon(views[v])}`)
		.join("\u0001");
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * The content fingerprint of one compiled view: every non-ENT node, every type, as `name|type|ttl|records`, names and
 * types sorted. Comments and the derived markers (delegation/glue/ENT) are excluded — the markers derive from the
 * records. The SOA's own `serial` field is excluded too: the server fills it in when the SOA is served or exported
 * (docs/snapshot.md), so a value the compile never serves must not bump the zone's serial (the r2 review's R6a/R6b nit).
 * @param {object} nodes
 * @returns {string}
 */
function viewFingerprint(nodes) {
	const lines = [];
	for (const key of Object.keys(nodes).sort()) {
		const node = nodes[key];
		if (node.ent && Object.keys(node.rrsets).length === 0) continue;
		for (const type of Object.keys(node.rrsets).sort()) {
			const rrset = node.rrsets[type];
			const records = Number(type) === TYPE.SOA ? rrset.records.map(soaWithoutSerial) : rrset.records;
			lines.push(`${key}|${type}|${rrset.ttl}|${canon(records)}`);
		}
	}
	return lines.join("\n");
}

/**
 * An SOA rdata value without its `serial` field — the fingerprint's view of the apex SOA (the serial the server fills
 * in must not move the fingerprint, the r2 review's R6a/R6b nit). A non-object rides through unchanged.
 * @param {unknown} data
 * @returns {unknown}
 */
function soaWithoutSerial(data) {
	if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
	const { serial, ...rest } = data;
	return rest;
}

/**
 * A canonical string for a parsed rdata value (or any JSON-ish value), with object keys sorted so equal values compare
 * equal regardless of property order. Uint8Array values (the codec uses them for TXT character-strings and the like)
 * serialize as their byte sequence.
 * @param {unknown} v
 * @returns {string}
 */
function canon(v) {
	if (v === null) return "n";
	if (typeof v === "number") return `${Number.isInteger(v) ? "i" : "f"}${v}`;
	if (typeof v === "boolean") return v ? "b1" : "b0";
	if (typeof v === "string") return `s${JSON.stringify(v)}`;
	if (v instanceof Uint8Array) return `u${Array.from(v).join(",")}`;
	if (Array.isArray(v)) return `a[${v.map(canon).join("|")}]`;
	if (typeof v === "object") {
		const keys = Object.keys(v).sort();
		return `o{${keys.map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
	}
	return `?${String(v)}`;
}

// ---------------------------------------------------------------------------
// Disabled zones and freezing
// ---------------------------------------------------------------------------

/**
 * A disabled zone compiles to a snapshot marked `disabled: true` with NO content (`views: {}`): the server consumes it
 * through `self.server.snapshot.set` and serves nothing from it. The zone value itself is still validated, the per-rrset
 * rules and the per-view content rules (CNAME exclusivity on the merged data) still run — only the completeness rules
 * (the apex SOA and NS) wait for the zone to be enabled (the r2 review's M4). The serial stands still at the previous
 * one, or at the policy's base for a first compile; the content fingerprint of a disabled zone is the empty content's
 * (the digest of the empty canonical string), so enabling the zone with content is a change and disabling an enabled
 * one is one too.
 * @param {object} zone
 * @param {object|null} previous
 * @param {Date} now
 * @returns {object}
 */
function disabledSnapshot(zone, previous, now) {
	// A forward or stub zone owns NO serial (the Q4 decision — the r4 review's should-fix 1): its disabled snapshot
	// carries none either, whatever the record's stored serial says, so the pass writes its fingerprint only and the
	// snapshot keeps the forwarding shape's surface (no serial, no soa, no defaultTtl).
	if (zone.kind === "forward" || zone.kind === "stub") {
		return deepFreeze({
			zone: zone.name,
			kind: zone.kind,
			disabled: true,
			views: {},
			fingerprint: zoneFingerprint({})
		});
	}
	const prev = previous && typeof previous.serial === "number" ? previous.serial : null;
	const serial = prev ?? baseSerial(zone.serialPolicy ?? "date", now);
	return deepFreeze({
		zone: zone.name,
		kind: zone.kind,
		disabled: true,
		serial,
		defaultTtl: ttlOf(zone),
		soa: null,
		views: {},
		fingerprint: zoneFingerprint({})
	});
}

/**
 * The base serial of a policy with no previous snapshot: `date` starts the day at 01, `increment` at 1.
 * @param {string} policy
 * @param {Date} now
 * @returns {number}
 */
function baseSerial(policy, now) {
	if (policy === "increment") return 1;
	const day = now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
	return day * 100 + 1;
}

/**
 * Freeze a value deeply (plain objects and arrays). An ArrayBuffer view (a Uint8Array rdata value, most often) is
 * SKIPPED, not frozen: `Object.freeze` on a typed array with elements throws ("Cannot freeze array buffer views with
 * elements"), so freezing one would refuse every zone carrying TXT, DS, SSHFP or generic `\#` rdata. The bytes stay
 * unfrozen and read-only by convention — noted in docs/snapshot.md.
 * @template T
 * @param {T} v
 * @returns {T}
 */
export function deepFreeze(v) {
	if (v !== null && typeof v === "object" && !ArrayBuffer.isView(v)) {
		for (const k of Object.keys(v)) deepFreeze(v[k]);
		Object.freeze(v);
	}
	return v;
}
