/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/compiler.mjs
 *	@Date: 2026-11-22T09:47:45-08:00 (1795369665)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:48-08:00 (1797808188)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The zone compiler: zone + rrset values (the shapes of CLDMV/digby#14, already parsed by the reader) into an
 * immutable per-variant snapshot shaped for authoritative lookup — every zone exists in every view (CLDMV/digby#64): the
 * `all` variant from the view-null rrsets, plus one variant per distinct tag, each built with the override of §10.3 (the
 * most specific match wins). Pure: no I/O, no rummage calls, no filesystem — values in,
 * frozen value out, one {@link ZoneError} refusal per invalid input.
 *
 * The exact snapshot shape, the refusal rules, the override precedence and the serial policies are documented in
 * `docs/snapshot.md`; that document and this file are meant to be read together.
 */

import { createHash } from "node:crypto";
import { TYPE, formatName, isNameParseFailure, isWireError, parseName, typeToString } from "./codec.mjs";
import { ZoneError, ZoneErrorCode, refuse } from "./errors.mjs";
import { ipFamily } from "./ip.mjs";
import { parseStoredRrset } from "./records.mjs";
import { addressRecords, isPrivate, mayOpen, opensZone, parsePrivateRanges, recordBytes } from "./private.mjs";

/** The rrset source values (#14). `manual` outranks the others inside one view. */
export const SOURCES = Object.freeze(["manual", "machines", "transfer", "acme"]);

/** The zone kinds (#14). */
export const ZONE_KINDS = Object.freeze(["primary", "secondary", "forward", "stub"]);

/** Is a zone of this kind answered from its own records, not one that sends questions on? */
export function answersItself(kind) {
	return kind === "primary" || kind === "secondary";
}

/** The serial policies. */
export const SERIAL_POLICIES = Object.freeze(["date", "increment"]);

/**
 * The key of the ALL variant — built from the view-null rrsets, so a zone always has it (CLDMV/digby#64: every
 * zone exists in every view; the server serves `variants[V] ?? variants.all`). `all` is a KEY, never a tag: an
 * rrset tagged `all` is refused (ZR-1), and so is a view-list entry named `all` (ZR-2: a forward zone's
 * `forward.views` and a stub zone's `secondary.views` are REQUIRED arrays — the M6 amendment).
 */
export const IMPLICIT_VIEW = "all";

/**
 * The view-name grammar (CLDMV/digby#64 ZR-1/ZR-2), duplicated from digby-ext-views' `src/lib/names.mjs`
 * (`VIEW_NAME`): zones cannot import another extension's lib, and the tag and `forward.views` grammars must
 * match what views' record rules accept, so the regex is copied here with its source named. 1-32 characters, a
 * lowercase letter first, no trailing hyphen; `all` fails the reserved rule views' rules add (VR-3), and here it
 * is refused as a tag because it is the all-variants key.
 */
const VIEW_NAME = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** Is `name` a view name per the grammar views' names.mjs defines? */
function isViewName(name) {
	return typeof name === "string" && VIEW_NAME.test(name);
}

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
 * Compile one zone into its frozen, per-variant snapshot.
 *
 * @param {object} zone - the zone value (#14): `name`, `kind`, `soa`, `serialPolicy`, `defaultTtl`, `disabled`, ...
 *   (`zone.views` is gone, CLDMV/digby#64 — a stored row that still carries it is ignored: `zoneValueOf` drops the
 *   field and this compiler never reads it)
 * @param {object[]} rrsets - the rrset values belonging to this zone (#14); the records may be parsed values or the
 *   canonical presentation strings the store holds — on the SERVED path (never a preview, never a disabled zone) they
 *   are converted to values (digby#61, `parseStoredRrset`)
 * @param {object|null} [previous] - the previous snapshot for this zone, or null on first compile
 * @param {{ now?: Date|number, preview?: boolean, aside?: boolean, parse?: (row: object) => boolean, complete?: boolean }} [options] - `now` pins the clock for the `date` serial policy
 *   (tests); default the real clock. `preview: true` (the r4 review's M8) relaxes ONLY the completeness checks — a
 *   missing apex SOA compiles against the stand-in SOA, the apex NS is required in NO variant, and a secondary whose
 *   transfer has not brought its SOA is not refused — so a WRITE can be validated against a zone that is still being
 *   built, while every content, kind and shape rule still runs in every variant. The served compile (the pass) never
 *   passes it. `aside: true` (digby#77) sets a refused record aside instead of refusing the zone: its name is marked,
 *   and the snapshot lists it under `aside`. Faults of the zone itself are thrown all the same. With both `preview` and
 *   `aside` (the save checks) nothing is served: see {@link previewSetAside}. `parse` and `complete` belong to that
 *   mode: the rows whose values are tried too, and whether the completeness rules of the zone are looked at.
 * @returns {object} the frozen snapshot (shape in docs/snapshot.md); a preview returns the compiled variants for discard
 * @throws {import("./errors.mjs").ZoneError} on any refused input (codes in {@link ZoneErrorCode})
 */
export function compileZone(zone, rrsets, previous, options = {}) {
	const now = options.now instanceof Date ? options.now : typeof options.now === "number" ? new Date(options.now) : new Date();
	const preview = options.preview === true;
	const saving = preview && options.aside === true;
	validateZone(zone);

	const zoneLabels = parseOwner(zone.name, { zone: zone.name });
	const zoneKey = foldKey(zone.name);

	const rrsetList = Array.isArray(rrsets) ? rrsets : [];
	// A forward or stub zone carries NO rrsets (the Q4 decision): its content is the forwarding shape, and any record
	// in it is refused KIND_HAS_NO_DATA — a stray rrset there is shadow data the snapshot would never serve.
	if ((zone.kind === "forward" || zone.kind === "stub") && rrsetList.length > 0) {
		refuse(ZoneErrorCode.KIND_HAS_NO_DATA, `a ${zone.kind} zone carries no rrsets — "${rrsetList[0]?.name ?? "?"}" does not belong in one`, { zone: zone.name, field: "kind" });
	}
	// Every per-rrset rule runs WHATEVER `disabled` says (the r2 review's M4): a disabled zone is never served, but it
	// is still ruled — an rrset with an owner outside the zone, a bad wildcard, a malformed view tag or a negative ttl
	// is refused in a disabled zone exactly as in an enabled one. (Secondary and forward zones start disabled under the
	// plan; their records were otherwise building up unchecked.)
	//
	// With `aside` (only the persisted pass gives it, digby#77) a refused row doesn't stop the zone: it is set aside
	// and the rest compiles. `left` are the rows that keep their place; `outside` are the ones whose name can't be read
	// or isn't in the zone, so there is no name here to close.
	const aside = options.aside === true ? { bad: new Map(), clash: new Map(), where: new Map(), beside: new Map() } : null;
	const judge = aside
		? tryRow
		: (check) => {
				check();
				return null;
			};
	const left = [];
	const outside = [];
	for (let i = 0; i < rrsetList.length; i++) {
		const rr = rrsetList[i];
		// A row with no name is named by its id there, not its place: the list may not depend on the order of the rows.
		const refusal = judge(() => {
			// A record of this zone only by its `owner` (CLDMV/digby#120): its name is closed like that of any refused record.
			if (options.unread?.has(rr?.id)) refuseUnreadRecord(zone.name, rr, options.unread.get(rr.id));
			validateRrset(zone, zoneLabels, zoneKey, rr, aside ? String(rr?.id ?? "?") : i);
		});
		if (refusal) aside.bad.set(rr, refusal);
		if (refusal && (!rr || typeof rr !== "object" || refusal.code === ZoneErrorCode.BAD_OWNER)) outside.push(rr);
		else left.push(rr);
	}

	// ZR-5 (CLDMV/digby#64): a content-bearing zone with any apex NS must have a view-null apex NS rrset. The `all`
	// variant is always built and is what every view without its own data sees — if tags alone carried the apex NS,
	// those views would stop serving the zone. A tagged apex NS may override the view-null one in its variant (the
	// override), but is never the only apex NS. Refused at write time through the preview (which otherwise relaxes
	// ONLY the apex NS completeness — this rule is about the variants' shape, not a missing record) and at compile,
	// enabled or disabled. A forward or stub zone carries no rrsets at all (KIND_HAS_NO_DATA above), so the rule is
	// the content-bearing kinds'.
	// A save check gets the fault back beside the list (digby#77), so a zone that has it can still be repaired.
	let fault = null;
	if (answersItself(zone.kind)) {
		const apexNs = left.filter((rr) => rr.type === TYPE.NS && foldKey(rr.name) === zoneKey);
		if (apexNs.length > 0 && !apexNs.some((rr) => tagOf(aside, rr) === null)) {
			const tagged = [
				ZoneErrorCode.APEX_NS_TAGGED_ONLY,
				`zone "${zone.name}" carries apex NS rrsets tagged to views only (${apexNs.map((rr) => JSON.stringify(rr.view)).join(", ")}) — a view-null apex NS rrset is required, because the all variant is what every view without its own data serves`,
				{ zone: zone.name, field: "name" }
			];
			if (!saving) refuse(...tagged);
			fault = new ZoneError(...tagged);
		}
	}

	// THE VARIANTS (CLDMV/digby#64, record-level views): every zone exists in every view. The compiler builds the
	// `all` variant from the view-null rrsets — the one variant every view without its own data sees — plus one
	// variant per distinct tag its rrsets carry, each built with the override of §10.3 (the most specific match
	// wins). The tags are exactly what the rrsets carry: a tag no live view has compiles (views' `check` reports it
	// DANGLING_ZONE_VIEW — zones cannot see views' records), and the server serves `variants[V] ?? variants.all`.
	// A set-aside row's tag still makes its variant, or the server would answer that view from `all` (case 3).
	const tags = [...new Set(left.flatMap((rr) => (aside ? Object.values(tagsOf(rr.view)) : [rr.view])).filter((v) => typeof v === "string"))].sort();
	const variantNames = [IMPLICIT_VIEW, ...tags];

	// THE STORED-FORM PARSE (digby#61): on the SERVED path only. The store holds each rrset's records as canonical
	// presentation strings (the record fields live in a JSON column, where bytes would silently round-trip as
	// `{"0":…}` objects), and the per-variant compile below works on parsed values — so the rows are converted here,
	// after the per-rrset validation and before the per-variant compile. The PREVIEW and the DISABLED-ZONE compile stay
	// CONTENT-BLIND: they judge shape and merged structure (the CNAME counts, the view tags, the kind rules), never
	// record content, so they compile the rows as stored and parse nothing — a zone-shape write costs no parse of
	// the zone, and the content rules a preview runs do not read rdata. A stored row whose records do not parse
	// (only data written outside the validate leaf can put one there) refuses BAD_RECORD here: with `aside` that row
	// is set aside, without it the zone is refused; `check` reports it, and deleting the row is allowed.
	// A row already set aside stays as stored: the object is the key it is remembered by.
	const served =
		preview || zone.disabled
			? left
			: left.map((rr) => {
					if (aside?.bad.has(rr)) return rr;
					let parsed = rr;
					const refusal = judge(() => (parsed = parseStoredRrset(rr)));
					if (refusal) aside.bad.set(rr, refusal);
					return parsed;
				});

	if (saving) return previewSetAside({ zone, zoneKey, variantNames, left, outside, aside, fault, options });

	if (zone.disabled) {
		// The per-variant content rules (the CNAME exclusivity per variant, on the merged data) run for a disabled zone
		// too; only the COMPLETENESS rules — the apex SOA and the apex NS — wait for the zone to be enabled, because a
		// zone is built record by record and a disabled one may be half-built. The compiled variants are thrown away:
		// the disabled snapshot carries no content — but the VISIBILITY derivation reads them first (§10.5): it is a
		// property of the zone's content, whatever disabled says, and the summary parses the stored strings itself.
		const standInSoa = { ttl: ttlOf(zone), records: [zone.soa ?? null], source: "manual", comment: null };
		const blind = {};
		for (const view of variantNames) blind[view] = compileView(zone, zoneKey, view, left, standInSoa, { requireApexNs: false, aside });
		const visibility = disabledVisibility(zone, blind, outside, resolveTable(options), aside !== null);
		const list = aside ? asideList(aside) : [];
		return disabledSnapshot(zone, previous, now, { privateAddresses: zone.privateAddresses ?? "local", visibility, aside: list });
	}

	// A FORWARD or STUB zone compiles to its FORWARDING SHAPE (the Q4 decision, reshaped by CLDMV/digby#64, its view
	// list made required by the M6 amendment): no serial (the zone owns none), no soa, no defaultTtl — ONE entry,
	// `{ forward: { to } }` / `{ stub: { primaries } }`, with `views` the zone's view list (a forward zone's
	// `forward.views`, a stub's `secondary.views`): the string `"*"` when the stored list is `["*"]` — every
	// recursion-on view — otherwise the names array, `[]` (forward for nobody) staying `[]`. validateZone above
	// already enforced ZR-2 (the list is required and entry-checked), so the read here is safe. The M6 fingerprint is
	// taken over the canonical shape, so a forwarder or filter change moves the fingerprint without a bump. The server
	// applies the recursion check from the classify result; the snapshot only carries the list.
	if (zone.kind === "forward" || zone.kind === "stub") {
		const viewList = zone.kind === "forward" ? zone.forward.views : zone.secondary.views;
		const shape = {
			...(zone.kind === "forward" ? { forward: { to: [...zone.forward.to] } } : { stub: { primaries: [...zone.secondary.primaries] } }),
			views: viewList.length === 1 && viewList[0] === "*" ? "*" : [...viewList]
		};
		return deepFreeze({ zone: formatName(parseName(zone.name)), kind: zone.kind, disabled: false, fingerprint: zoneFingerprint(shape), visibility: forwardVisibility(zone, resolveTable(options)), ...shape });
	}

	// An ENABLED secondary that has not been transferred (no SOA yet) is not served: the compile reports
	// NOT_TRANSFERRED and the pass leaves the zone's last good snapshot standing. Enabling it is not a write refusal
	// (the record rules admit it); the transfer brings the SOA, and from then on the zone compiles like a primary.
	// A PREVIEW never refuses it (the r4 review's M8): the write runs every per-variant content rule against the
	// stand-in SOA instead, so a coexistence hiding behind the transfer gate is refused at the write that creates it.
	if (!preview) {
		const missing = missingSoa(zone);
		if (missing) refuse(...missing);
	}

	// The synthesized apex SOA, one frozen object shared by every variant (the zone value owns the SOA; an rrset never carries
	// one — SOA-typed rrsets on input are ignored). A preview of a zone whose SOA has not landed yet carries the
	// stand-in (a null record) — the completeness refusal is relaxed, the apex node is not: CNAME_AT_APEX still fires.
	const soa = { ttl: ttlOf(zone), records: [zone.soa ?? null], source: "manual", comment: null };

	// A PREVIEW runs every per-variant content rule with the apex NS required in NO variant (the r4 review's M8): the
	// snapshot itself is discarded — the verdict is the refusals — so the early return skips the serial bookkeeping.
	if (preview) {
		const previewVariants = {};
		for (const view of variantNames) previewVariants[view] = compileView(zone, zoneKey, view, left, soa, { requireApexNs: false, aside });
		return { variants: previewVariants };
	}

	// `compiled` carries beside its nodes the rows of the closed groups and the sources of merged records, for the
	// privacy decision only; they are not part of the snapshot.
	const compiled = {};
	const variants = {};
	for (const view of variantNames) {
		compiled[view] = compileView(zone, zoneKey, view, served, soa, { aside });
		variants[view] = { nodes: compiled[view].nodes };
	}

	// THE PRIVATE TABLE, THE SUMMARY, THE VISIBILITY AND THE STRIPPED COPIES (CLDMV/digby#64 §10.4–§10.5): the
	// summary walks the variants AFTER the override — what every variant actually serves — and the visibility and
	// the stripped copies are derived from it. The serial and the fingerprint cover `variants` only (§10.10): the
	// stripped copies and a privateRanges change alter what non-LAN clients receive WITHOUT a serial bump.
	const table = resolveTable(options);
	const { addresses, unknown, unread } = countAddresses(compiled, outside);
	const visibility = deriveVisibility(zone, addresses, table, unknown);
	const stripped = stripVariants(zone, compiled, addresses, table, unread);
	const list = aside ? asideList(aside) : [];

	const serial = nextSerial(zone, variants, previous, now);

	return deepFreeze({
		zone: formatName(parseName(zone.name)),
		kind: zone.kind,
		disabled: false,
		serial,
		defaultTtl: ttlOf(zone),
		soa,
		variants,
		stripped,
		privateAddresses: zone.privateAddresses ?? "local",
		visibility,
		...(visibility.reason === "AUTO_UNKNOWN" ? { held: "outside" } : {}),
		...(list.length > 0 ? { aside: list } : {}),
		// The content fingerprint this compile computed (see zoneFingerprint): the persisted compile pass writes it
		// beside the serial, and the next compile — a restart among them — compares against it, so an unchanged zone
		// keeps its serial across boots (the r2 review's M5).
		fingerprint: zoneFingerprint(variants)
	});
}

/**
 * What the serving compile refuses a zone for before its variants are built: a secondary whose transfer hasn't come, or no SOA.
 * @param {object} zone
 * @returns {[string, string, object]|null} the arguments of the refusal
 */
function missingSoa(zone) {
	const soa = Boolean(zone.soa && typeof zone.soa === "object");
	if (soa) return null;
	if (zone.kind === "secondary") {
		return [ZoneErrorCode.NOT_TRANSFERRED, `zone "${zone.name}" is a secondary whose transfer has not brought its soa yet — nothing is served until then`, { zone: zone.name }];
	}
	return [ZoneErrorCode.APEX_SOA_REQUIRED, `zone "${zone.name}" carries no soa rdata`, { zone: zone.name }];
}

/** Is a variant without an apex NS? One that is stored but set aside is not missing. */
function lacksApexNs(nodes, zoneKey) {
	return !nodes[zoneKey].rrsets[TYPE.NS] && !nodes[zoneKey].aside?.types.includes(TYPE.NS);
}

/** The arguments of the refusal for it. */
function apexNsRequired(zone, view) {
	return [ZoneErrorCode.APEX_NS_REQUIRED, `zone "${zone.name}" has no NS rrset at its apex`, { zone: zone.name, view, type: TYPE.NS }];
}

/**
 * The CNAME rules for one name in one variant: what is wrong with the CNAME there, or null. `rank` orders the rules.
 * @param {string} zoneKey
 * @param {string} name - the folded owner
 * @param {string} view - the variant's key
 * @param {number} count - how many CNAME records the name carries
 * @param {boolean} others - whether it has other data too
 * @returns {{ rank: number, code: string, message: string }|null}
 */
function cnameClash(zoneKey, name, view, count, others) {
	if (name === zoneKey) return { rank: 0, code: ZoneErrorCode.CNAME_AT_APEX, message: "a CNAME at the zone apex" };
	if (count > 1) return { rank: 1, code: ZoneErrorCode.CNAME_MULTIPLE, message: `"${name}" carries ${count} CNAME records in view "${view}"` };
	if (others) return { rank: 2, code: ZoneErrorCode.CNAME_COEXISTENCE, message: `"${name}" has a CNAME beside other data in view "${view}"` };
	return null;
}

/**
 * The preview that sets refused records aside (digby#77), for the save checks: nothing is served and no zone fault of
 * the rows is thrown. A bad zone value and records in a forward or stub zone are still thrown, before this.
 * @param {object} args - what `compileZone` has worked out so far
 * @returns {{ variants: object, aside: object[], outside: object[], fault: ZoneError|null, visibility?: object }}
 *   `variants` holds per variant the marked `nodes`, the `closed` groups and `standing`, the rows that have a place
 *   there; an `aside` entry (and each row in its `beside`) carries the `row` it was given, and an entry its `error`;
 *   `outside` are the rows with no name in the zone; `visibility` only for a disabled zone
 */
function previewSetAside({ zone, zoneKey, variantNames, left, outside, aside, fault, options }) {
	const forwards = zone.kind === "forward" || zone.kind === "stub";
	if (typeof options.parse === "function") {
		for (const row of left) {
			if (aside.bad.has(row) || !options.parse(row)) continue;
			const refusal = tryRow(() => parseStoredRrset(row));
			if (refusal) aside.bad.set(row, refusal);
		}
	}
	const variants = {};
	const soa = { ttl: ttlOf(zone), records: [zone.soa ?? null], source: "manual", comment: null };
	if (!forwards) {
		for (const view of variantNames) variants[view] = compileView(zone, zoneKey, view, left, soa, { requireApexNs: false, aside, standing: true });
	}
	let found = fault;
	// A forward or stub zone has neither an SOA nor an NS of its own.
	if (found === null && options.complete === true && !forwards) {
		const view = variantNames.find((name) => lacksApexNs(variants[name].nodes, zoneKey));
		const missing = missingSoa(zone) ?? (view === undefined ? null : apexNsRequired(zone, view));
		if (missing) found = new ZoneError(...missing);
	}
	const result = { variants, aside: asideList(aside, zone.name), outside, fault: found };
	if (zone.disabled) result.visibility = disabledVisibility(zone, variants, outside, resolveTable(options), true);
	return result;
}

/**
 * Which way a zone goes when nobody can say whether it is private: a disabled zone stays unseen outside, since it has
 * no `held` and "all" would tell that it exists (digby#77).
 * @param {object} zone
 * @returns {"all"|"private"}
 */
export function unknownEffective(zone) {
	return zone.disabled ? "private" : "all";
}

/**
 * The visibility of a disabled zone, from its content-blind variants.
 * @param {boolean} counts - whether what can't be said is counted: without `aside` a disabled zone derives as it always did
 */
function disabledVisibility(zone, variants, outside, table, counts) {
	if (zone.kind === "forward" || zone.kind === "stub") return forwardVisibility(zone, table);
	const { addresses, unknown } = countAddresses(variants, outside);
	const visibility = deriveVisibility(zone, addresses, table, counts && unknown);
	return visibility.reason === "AUTO_UNKNOWN" ? { ...visibility, effective: unknownEffective(zone) } : visibility;
}

/**
 * Run one row's check and give back its refusal, or null. A refusal is a ZoneError about the row. Everything else is
 * thrown on: a row is never set aside because something is broken or not ready.
 * @param {() => void} check
 * @returns {import("./errors.mjs").ZoneError|null}
 */
function tryRow(check) {
	try {
		check();
		return null;
		// catch-exempt: a refused record is set aside — it stays stored and is listed with its reason, and its name answers an error; any other failure, WIRE_NOT_READY included, is a fault and propagates
	} catch (err) {
		if (!(err instanceof ZoneError) || err.code === ZoneErrorCode.WIRE_NOT_READY) throw err;
		return err;
	}
}

/**
 * Where a stored view tag counts. A view name counts in its own variant. A tag that isn't one (`Lan`) counts in its
 * own variant and also shadows the lowercase view (`lower`). A tag that can't be a variant counts as untagged.
 * @param {unknown} view
 * @returns {{ tag: string|null, lower: string|null }}
 */
function tagsOf(view) {
	const none = { tag: null, lower: null };
	if (typeof view !== "string") return none;
	const lower = view.toLowerCase();
	if (lower === "" || lower === IMPLICIT_VIEW || lower === "__proto__") return none;
	return { tag: view, lower: lower !== view && isViewName(lower) ? lower : null };
}

/** The tag a row is grouped under. Without `aside` the rows are validated, so the stored tag is it. */
function tagOf(aside, rr) {
	return aside ? tagsOf(rr.view).tag : (rr.view ?? null);
}

/** Is `type` a type number? A row whose type is not one is grouped as "?". */
function isType(type) {
	return Number.isInteger(type) && type >= 0 && type <= 0xffff;
}

/**
 * Judge one variant's groups for `aside`: take out what closes nothing, set the CNAME clashes aside, and remove every
 * group with a set-aside row from `groups`.
 * @param {{ bad: Map, clash: Map, where: Map, beside: Map }} aside
 * @param {string} zoneKey
 * @param {string} view - the variant's key
 * @param {Map<string, { name: string, type: number|string, entries: object[] }>} groups - mutated
 * @returns {Array<{ owner: string, type: number|string, rows: object[] }>} the closed groups
 */
function closeGroups(aside, zoneKey, view, groups) {
	// A row that only shadows this view (`Lan` in `lan`)
	const shadow = (e) => view !== IMPLICIT_VIEW && tagsOf(e.view).lower === view;
	const isBad = (e) => aside.bad.has(e);

	// It closes nothing where a good record of its type, or a good CNAME, is tagged with this view.
	const good = (e) => !shadow(e) && !isBad(e) && tagOf(aside, e) === view;
	for (const [key, group] of groups) {
		if (!group.entries.some(shadow)) continue;
		const cname = groups.get(`${group.name}\u0000${TYPE.CNAME}`);
		if (!group.entries.some(good) && !cname?.entries.some(good)) continue;
		group.entries = group.entries.filter((e) => !shadow(e));
		if (group.entries.length === 0) groups.delete(key);
	}

	// The CNAME rules, on what is there, closed types included. A shadow takes no part.
	const owners = new Map();
	for (const group of groups.values()) {
		if (group.entries.every(shadow)) continue;
		let types = owners.get(group.name);
		if (!types) owners.set(group.name, (types = new Map()));
		types.set(group.type, group.entries.filter((e) => !shadow(e)));
	}
	const clashed = new Set();
	for (const [name, types] of owners) {
		const cnames = types.get(TYPE.CNAME);
		if (!cnames) continue;
		const count = cnames.reduce((n, e) => n + (e.records?.length || 1), 0);
		const found = cnameClash(zoneKey, name, view, count, types.size > 1);
		if (!found) continue;
		for (const e of cnames) {
			clashed.add(e);
			const held = aside.clash.get(e);
			if (!held || found.rank < held.rank) aside.clash.set(e, { ...found, view, owner: name });
		}
	}

	const closed = [];
	for (const [key, group] of groups) {
		const closers = group.entries.filter((e) => isBad(e) || clashed.has(e));
		if (closers.length === 0) continue;
		groups.delete(key);
		closed.push({ owner: group.name, type: group.type, rows: group.entries });
		for (const e of closers) {
			if (!aside.where.has(e)) aside.where.set(e, new Set());
			aside.where.get(e).add(view);
		}
		for (const e of group.entries) {
			if (closers.includes(e)) continue;
			if (!aside.beside.has(e)) aside.beside.set(e, { views: new Set(), closers: new Set() });
			aside.beside.get(e).views.add(view);
			for (const closer of closers) aside.beside.get(e).closers.add(closer);
		}
	}
	return closed;
}

/** The order of two rows in the list: by `id`. */
function byId(a, b) {
	const x = String(a?.id ?? "");
	const y = String(b?.id ?? "");
	return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * The snapshot's list: one entry per set-aside row, sorted by `id`, stored values as they are (copied, so freezing
 * the snapshot doesn't freeze the caller's rows). A good row that isn't served because of one stands in `beside`,
 * once, under the entry with the smallest `id` among those that close it.
 * @param {{ bad: Map, clash: Map, where: Map, beside: Map }} aside
 * @param {string} [given] - the zone's name, for a save check: each entry then also carries the rows as given and the
 *   entry its `ZoneError`. A snapshot never has them.
 * @returns {object[]}
 */
function asideList(aside, given) {
	const stored = (row) =>
		structuredClone({ id: row?.id ?? null, owner: row?.name ?? null, type: row?.type ?? null, view: row?.view ?? null, source: row?.source ?? null });
	/** The error of one set-aside row: its own, or the one a CNAME rule gives. */
	const errorOf = (row) => {
		if (aside.bad.has(row)) return aside.bad.get(row);
		const clash = aside.clash.get(row);
		return new ZoneError(clash.code, clash.message, { zone: given, view: clash.view, type: TYPE.CNAME, owner: clash.owner });
	};
	const asGiven = (row) => (given === undefined ? {} : { row });
	const entries = new Map();
	for (const row of [...new Set([...aside.bad.keys(), ...aside.clash.keys()])].sort(byId)) {
		const fault = aside.bad.get(row) ?? aside.clash.get(row);
		const own = given === undefined ? {} : { row, error: errorOf(row) };
		entries.set(row, { ...stored(row), code: fault.code, message: fault.message, field: fault.field ?? null, where: [...(aside.where.get(row) ?? [])], ...own });
	}
	for (const [row, { views, closers }] of [...aside.beside].sort(([a], [b]) => byId(a, b))) {
		// Set aside in another view: it has an entry of its own.
		if (entries.has(row)) continue;
		const entry = entries.get([...closers].sort(byId)[0]);
		(entry.beside ??= []).push({ ...stored(row), where: [...views], ...asGiven(row) });
	}
	return [...entries.values()];
}

/**
 * Every address that counts for the zone's privacy: what the variants serve, the closed groups, and the rows outside
 * the zone. `unread` says that an address or a type among the last two can't be read, and `unknown` that this leaves
 * nobody able to say whether the zone is private: the value may be one that makes it visible, or it is all there is. A
 * device's never makes a zone visible, so beside another address it leaves nothing open (CLDMV/digby#103).
 * @param {object} variants - compiled variants, with their `closed` groups
 * @param {object[]} outside - the rows with no name in this zone
 * @returns {{ addresses: object[], unknown: boolean, unread: boolean }}
 */
function countAddresses(variants, outside) {
	let unread = false;
	let unknown = false;
	const onUnreadable = (source) => {
		unread = true;
		if (mayOpen(source)) unknown = true;
	};
	const rows = outside.length > 0 ? { nodes: {}, closed: outside.map((row) => ({ owner: String(row?.name), type: row?.type, rows: [row], outside: true })) } : null;
	const addresses = addressRecords(rows ? [...Object.values(variants), rows] : variants, onUnreadable);
	if (addresses.length === 0) unknown = unread;
	return { addresses, unknown, unread };
}

/**
 * The private matcher's table for one compile: the pass hands the parsed table whose warnings it logged;
 * everything else (the published `compile` leaf, the tests) hands the raw `privateRanges` strings and the compile
 * parses them itself — the warnings a direct caller does not see are the pass's to report (§10.8).
 * @param {{ privateRanges?: string[], privateTable?: Array<object> }} options
 * @returns {Array<{ family: 4|6, network: Uint8Array, mask: Uint8Array, length: number }>}
 */
function resolveTable(options) {
	return options.privateTable ?? parsePrivateRanges(options.privateRanges ?? []).table;
}

/**
 * The §10.5 visibility derivation for a content-bearing zone: the locked settings win, then `auto` reads the
 * address summary — `AUTO_PROTECTION_OFF` when protection is off, `AUTO_NO_ADDRESSES` when the zone holds no
 * address records, `AUTO_HAS_PUBLIC` when an address that {@link opensZone} is served (the detail names the first one's
 * owner and type), `AUTO_ALL_PRIVATE` when none is (the detail the count, and that some belong to devices when not all
 * are private). Targets are never followed.
 * @param {object} zone
 * @param {Array<{ owner: string, type: number, source: string, address: string, bytes: Uint8Array }>} addresses - the summary
 * @param {Array<object>} table - the parsed private table
 * @returns {{ setting: string, effective: "all"|"private", reason: string, detail: string|null }}
 */
export function deriveVisibility(zone, addresses, table, unknown = false) {
	const setting = zone.privateAddresses ?? "local";
	const locked = zone.visibility ?? "auto";
	if (locked === "private") return { setting, effective: "private", reason: "LOCKED_PRIVATE", detail: null };
	if (locked === "all") return { setting, effective: "all", reason: "LOCKED_ALL", detail: null };
	if (setting === "everyone") return { setting, effective: "all", reason: "AUTO_PROTECTION_OFF", detail: null };
	const firstPublic = addresses.find((a) => !a.outside && opensZone(table, a));
	// No address makes the zone visible, and somebody can't say: an address that can't be read, or one that would make it
	// visible that only a row outside the zone holds (digby#77, cases 14 and 22).
	if (!firstPublic && (unknown || addresses.some((a) => a.outside && opensZone(table, a)))) {
		return { setting, effective: "all", reason: "AUTO_UNKNOWN", detail: null };
	}
	if (addresses.length === 0) return { setting, effective: "all", reason: "AUTO_NO_ADDRESSES", detail: null };
	if (firstPublic) {
		// A hint address names the record that carries it — SVCB/HTTPS — not the hint's own family (the Z2 r1 review's nit).
		const carrier = firstPublic.carrier ?? firstPublic.type;
		return { setting, effective: "all", reason: "AUTO_HAS_PUBLIC", detail: `first public address at "${firstPublic.owner}" (${typeToString(carrier)})` };
	}
	const belong = addresses.every((a) => isPrivate(table, a.bytes)) ? "are private" : "are private or belong to devices";
	return { setting, effective: "private", reason: "AUTO_ALL_PRIVATE", detail: `all ${addresses.length} address records ${belong}` };
}

/**
 * The §10.5 visibility derivation for a forward or stub zone: `auto` reads where the zone sends queries —
 * `forward.to` / `secondary.primaries` — with `host:port` and `[v6]:port` split before the match. All private
 * makes the zone private, any public makes it visible; the locked settings and the protection switch as above.
 * @param {object} zone
 * @param {Array<object>} table - the parsed private table
 * @returns {{ setting: string, effective: "all"|"private", reason: string, detail: string|null }}
 */
export function forwardVisibility(zone, table) {
	const setting = zone.privateAddresses ?? "local";
	const locked = zone.visibility ?? "auto";
	if (locked === "private") return { setting, effective: "private", reason: "LOCKED_PRIVATE", detail: null };
	if (locked === "all") return { setting, effective: "all", reason: "LOCKED_ALL", detail: null };
	if (setting === "everyone") return { setting, effective: "all", reason: "AUTO_PROTECTION_OFF", detail: null };
	const targets = zone.kind === "forward" ? zone.forward?.to ?? [] : zone.secondary?.primaries ?? [];
	const bytes = targets
		.map((target) => ({ target, host: forwarderHost(target) }))
		.filter((t) => t.host !== null)
		.map((t) => ({ ...t, bytes: recordBytes(t.host.includes(":") ? TYPE.AAAA : TYPE.A, t.host) }))
		.filter((t) => t.bytes !== null);
	if (bytes.length === 0) return { setting, effective: "all", reason: "AUTO_NO_ADDRESSES", detail: null };
	const firstPublic = bytes.find((t) => !isPrivate(table, t.bytes));
	if (firstPublic) {
		return { setting, effective: "all", reason: "AUTO_HAS_PUBLIC", detail: `first public address "${firstPublic.target}"` };
	}
	return { setting, effective: "private", reason: "AUTO_ALL_PRIVATE", detail: `all ${bytes.length} target addresses are private` };
}

/**
 * The host of a forwarder target, with `host:port` and `[v6]:port` split before the match (§10.5). A bare IPv6
 * literal carries several colons and no port; a bare IPv4 none.
 * @param {unknown} target
 * @returns {string|null}
 */
function forwarderHost(target) {
	if (typeof target !== "string" || target.length === 0) return null;
	if (target.startsWith("[")) {
		const close = target.indexOf("]");
		return close === -1 ? null : target.slice(1, close);
	}
	const colon = target.lastIndexOf(":");
	if (colon !== -1 && target.indexOf(":") === colon) return target.slice(0, colon); // one colon: host:port
	return target;
}

/**
 * The §10.6 visibility derivation a read leaf runs over a zone value and its rrsets — the editor's flip warning
 * (CLDMV/digby#64 §10.6): the variants, completeness relaxed, then the §10.5 derivation. A forward or stub zone
 * derives from where it sends queries (a draft never changes the targets, so the answer is the zone's own); a
 * disabled zone's derivation runs over its content-blind variants, exactly as the disabled compile does. A draft
 * that breaks a content rule refuses with the compiler's own refusal — the same one the record preview raises at
 * save; the leaf's caller converts it to an answer.
 * @param {object} zoneValue - the zone value (see `zoneValueOf`)
 * @param {object[]} rrsets - the zone's rrset rows (stored strings or parsed values)
 * @param {string[]} [privateRanges] - the raw `privateRanges` setting
 * @returns {{ setting: string, effective: "all"|"private", reason: string, detail: string|null }}
 */
export function visibilityOf(zoneValue, rrsets, privateRanges) {
	return visibilityDetail(zoneValue, rrsets, privateRanges).visibility;
}

/**
 * {@link visibilityOf} with the address summary it was derived from, for the privacy switch (CLDMV/digby#13, section 4.7):
 * the addresses every variant serves after the override, each with its owner. A forward or stub zone and a disabled zone
 * derive without one, so their list is empty.
 *
 * A record that is set aside counts (digby#77): the addresses are those of every row left after the override, and the
 * reason is `AUTO_UNKNOWN` where nobody can say. A fault of the zone is thrown. `strict` refuses a refused record
 * instead, as before digby#77: the privacy switch asks so for the name that is being written.
 * @param {object} zoneValue - the zone value (see `zoneValueOf`)
 * @param {object[]} rrsets - the zone's rrset rows (stored strings or parsed values)
 * @param {string[]} [privateRanges] - the raw `privateRanges` setting
 * @param {{ strict?: boolean }} [how]
 * @returns {{ visibility: { setting: string, effective: "all"|"private", reason: string, detail: string|null }, addresses: Array<{ owner: string, type: number, address: string, bytes: Uint8Array, outside?: true }> }}
 */
export function visibilityDetail(zoneValue, rrsets, privateRanges, { strict = false } = {}) {
	const table = parsePrivateRanges(privateRanges ?? []).table;
	if (zoneValue.kind === "forward" || zoneValue.kind === "stub") return { visibility: forwardVisibility(zoneValue, table), addresses: [] };
	const found = compileZone(zoneValue, rrsets ?? [], null, { preview: true, aside: !strict, privateRanges: privateRanges ?? [] });
	if (found.fault) throw found.fault;
	if (zoneValue.disabled === true) return { visibility: found.visibility, addresses: [] };
	if (strict) {
		const addresses = addressRecords(found.variants);
		return { visibility: deriveVisibility(zoneValue, addresses, table), addresses };
	}
	const { addresses, unknown } = countAddresses(found.variants, found.outside);
	return { visibility: deriveVisibility(zoneValue, addresses, table, unknown), addresses };
}

/**
 * The stripped copies (§10.4): when protection is on (`privateAddresses: "local"`) and the zone holds at least one
 * private address, every variant gets a copy with the private A/AAAA records removed — only the private records
 * inside a mixed rrset — SVCB/HTTPS hints rewritten (private addresses out of the hints, an emptied hint gone), an
 * owner left with no data dropped (it answers NXDOMAIN unless it has children, then it is an empty non-terminal),
 * and the delegation, glue and empty-non-terminal derivation run again on the stripped content. CNAME, MX, SRV and
 * NS targets are names, never rewritten. No private address, or `"everyone"`: `stripped` is null.
 * @param {object} zone
 * @param {object} variants - the compiled variants
 * @param {Array<{ owner: string, type: number, address: string, bytes: Uint8Array }>} addresses - the summary
 * @param {Array<object>} table - the parsed private table
 * @param {boolean} unread - whether an address can't be read, whatever its source: the copy is made then too
 * @returns {{ [variant]: { nodes: object } } | null}
 */
function stripVariants(zone, variants, addresses, table, unread) {
	if ((zone.privateAddresses ?? "local") !== "local") return null;
	if (!unread && !addresses.some((a) => isPrivate(table, a.bytes))) return null;
	const stripped = {};
	for (const [name, variant] of Object.entries(variants)) stripped[name] = { nodes: stripNodes(variant.nodes, table, zoneKeyOf(zone), variant.closed ?? []) };
	return deepFreeze(stripped);
}

/** The folded key of a zone whose value the compiler already validated — the name parses. */
function zoneKeyOf(zone) {
	return foldKey(zone.name);
}

/**
 * Strip one variant's nodes and re-derive the structure.
 * @param {object} nodes - the variant's compiled nodes (frozen)
 * @param {Array<object>} table
 * @param {string} zoneKey
 * @param {Array<{ owner: string, type: number|string, rows: object[] }>} closed - the variant's closed groups
 * @returns {object}
 */
function stripNodes(nodes, table, zoneKey, closed) {
	const stripped = {};
	// The closed A and AAAA groups with an address that is known and public: only their marks may be seen outside.
	const publicly = new Set();
	const open = (type, record) => {
		const bytes = recordBytes(type, record);
		return bytes !== null && !isPrivate(table, bytes);
	};
	for (const group of closed) {
		if (group.type !== TYPE.A && group.type !== TYPE.AAAA) continue;
		if (group.rows.some((row) => Array.isArray(row.records) && row.records.some((record) => open(group.type, record)))) publicly.add(`${group.owner} ${group.type}`);
	}
	for (const [key, node] of Object.entries(nodes)) {
		const rrsets = {};
		for (const [typeText, rrset] of Object.entries(node.rrsets)) {
			const type = Number(typeText);
			if (type === TYPE.A || type === TYPE.AAAA) {
				const kept = rrset.records.filter((record) => {
					const bytes = recordBytes(type, record);
					return bytes === null || !isPrivate(table, bytes);
				});
				if (kept.length > 0) rrsets[typeText] = { ...rrset, records: kept };
			} else if (type === TYPE.SVCB || type === TYPE.HTTPS) {
				rrsets[typeText] = { ...rrset, records: rrset.records.map((record) => stripHints(record, table)) };
			} else {
				rrsets[typeText] = rrset;
			}
		}
		// An owner left with no data is dropped: it answers NXDOMAIN unless it has children, and the empty
		// non-terminal walk below restores it as an ENT when they do.
		// THE MARK comes along, or the server would answer "no such name" for what is only set aside. A closed address
		// type stays only when it is publicly known to exist, and a type that can't be read leaves nothing.
		let mark = null;
		if (node.aside) {
			const types = node.aside.types.filter((type) => (type !== TYPE.A && type !== TYPE.AAAA) || publicly.has(`${key} ${type}`));
			const rest = key !== zoneKey && types.includes(TYPE.CNAME);
			const { below } = node.aside;
			if (types.length > 0 || rest || below) mark = { types, rest, below };
		}
		if (Object.keys(rrsets).length > 0 || mark) stripped[key] = { ent: false, delegation: false, glue: false, rrsets, ...(mark ? { aside: mark } : {}) };
	}
	markCutsAndGlue(stripped, zoneKey);
	markEmptyNonTerminals(stripped, zoneKey);
	return deepFreeze(stripped);
}

/**
 * Strip the private addresses out of one SVCB/HTTPS record's hints: each `ipv4hint`/`ipv6hint` param keeps only its
 * public addresses, and a hint left empty is removed — the record itself stays (it is an alias with params, not an
 * address holder).
 * @param {object} record - the parsed SVCB/HTTPS rdata value
 * @param {Array<object>} table
 * @returns {object}
 */
function stripHints(record, table) {
	if (!record || typeof record !== "object" || !Array.isArray(record.params)) return record;
	const params = [];
	const droppedHints = new Set();
	for (const param of record.params) {
		if (param?.key !== 4 && param?.key !== 6) {
			params.push(param);
			continue;
		}
		const hintType = param.key === 4 ? TYPE.A : TYPE.AAAA;
		const kept = (Array.isArray(param.value) ? param.value : []).filter((address) => {
			const bytes = recordBytes(hintType, address);
			return bytes === null || !isPrivate(table, bytes);
		});
		if (kept.length > 0) params.push({ ...param, value: kept });
		else droppedHints.add(param.key);
	}
	// A hint the strip emptied must not stay named in `mandatory` (RFC 9460 §7.2: every key mandatory lists must be
	// present): drop the key, and drop `mandatory` entirely when nothing it names survives — the record it leaves
	// behind is one the wire refuses to encode, and the non-LAN answer would fail at serve time (the Z2 r1 review's MF5).
	if (droppedHints.size > 0) {
		const at = params.findIndex((param) => param?.key === 0);
		if (at !== -1) {
			const kept = (Array.isArray(params[at].value) ? params[at].value : []).filter((key) => !droppedHints.has(key));
			if (kept.length > 0) params[at] = { ...params[at], value: kept };
			else params.splice(at, 1);
		}
	}
	return { ...record, params };
}

/** @param {object} zone @returns {number} */
export function ttlOf(zone) {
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
	// ZR-3 and ZR-4 (CLDMV/digby#64): the private-address and visibility settings, validated whatever `disabled`
	// says — a malformed setting is malformed either way. The defaults ("local" and "auto") are the record create's
	// normalization; a stored row without them reads as the defaults (zoneValueOf).
	if (zone.privateAddresses !== undefined && zone.privateAddresses !== null && zone.privateAddresses !== "local" && zone.privateAddresses !== "everyone") {
		refuse(ZoneErrorCode.BAD_ZONE, `zone.privateAddresses ${JSON.stringify(zone.privateAddresses)} is neither "local" nor "everyone"`, { zone: zone.name, field: "privateAddresses" });
	}
	if (zone.visibility !== undefined && zone.visibility !== null && zone.visibility !== "auto" && zone.visibility !== "all" && zone.visibility !== "private") {
		refuse(ZoneErrorCode.BAD_ZONE, `zone.visibility ${JSON.stringify(zone.visibility)} is not one of "auto", "all", "private"`, { zone: zone.name, field: "visibility" });
	}
	// `zone.views` is gone (CLDMV/digby#64): every zone exists in every view, and a stored row that still carries the
	// field is IGNORED — the record model's normalization drops it on the row's next write, and this validator never
	// reads it. `forward.views` is the only per-view list a zone carries, ruled by ZR-2 in checkForwardShape below.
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
		// ZR-2 (the M6 amendment): a STUB zone's view list is REQUIRED — `secondary.views` — and entry-checked like a
		// forward zone's; a plain SECONDARY carries no view list at all (only a stub does), present or not.
		if (zone.kind === "stub") {
			if (!Array.isArray(zone.secondary.views)) {
				refuse(ZoneErrorCode.BAD_VIEW, `a stub zone needs a secondary.views list (an array of view names; ["*"] means every recursion-on view, [] means forward for nobody)`, { zone: zone.name, field: "secondary.views" });
			}
			checkViewList(zone.secondary.views, "secondary.views", zone.name);
		} else if (zone.secondary.views !== undefined && zone.secondary.views !== null) {
			refuse(ZoneErrorCode.BAD_VIEW, `a secondary zone carries no secondary.views — only a stub zone does`, { zone: zone.name, field: "secondary.views" });
		}
	}
	if (zone.kind === "forward") {
		if (!zone.forward || typeof zone.forward !== "object" || !Array.isArray(zone.forward.to) || zone.forward.to.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, "a forward zone needs a forward.to block (a non-empty array)", { zone: zone.name, field: "forward" });
		}
		// ZR-2 (the M6 amendment): the view list is REQUIRED — `forward.views` — entry-checked below.
		if (!Array.isArray(zone.forward.views)) {
			refuse(ZoneErrorCode.BAD_VIEW, `a forward zone needs a forward.views list (an array of view names; ["*"] means every recursion-on view, [] means forward for nobody)`, { zone: zone.name, field: "forward.views" });
		}
		checkViewList(zone.forward.views, "forward.views", zone.name);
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
		if (ipFamily(host) !== 6) return false;
		const rest = value.slice(close + 1);
		if (rest !== "" && !rest.startsWith(":")) return false;
		port = rest === "" ? null : rest.slice(1);
	} else {
		const colon = value.lastIndexOf(":");
		// One colon and it splits host:port; several and it is a bare IPv6 (a bare v6 never carries a port unbracketed).
		if (colon !== -1 && (value.indexOf(":") === colon || ipFamily(value.slice(0, colon)) === 4)) {
			host = value.slice(0, colon);
			port = value.slice(colon + 1);
		}
	}
	if (ipFamily(host) === 0) return false;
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
}

/**
 * ZR-2 (CLDMV/digby#64, the list made REQUIRED by the M6 amendment): a zone's view list — `forward.views` on a
 * forward zone, `secondary.views` on a stub — is an array whose every entry is a view name per the grammar views'
 * names.mjs defines, never `all` (the all-variants key is not a list entry), never a duplicate, and `*` stands
 * ALONE (`["*"]` means every recursion-on view; `["*", "lan"]` is refused). An empty array is allowed (the zone
 * forwards for nobody). Every refusal is `BAD_VIEW` on the list's field.
 * @param {unknown} list
 * @param {string} field - "forward.views" | "secondary.views"
 * @param {string} zoneName
 */
function checkViewList(list, field, zoneName) {
	if (!Array.isArray(list)) {
		refuse(ZoneErrorCode.BAD_VIEW, `zone.${field} must be an array of view names`, { zone: zoneName, field });
	}
	const seen = new Set();
	for (const v of list) {
		if (typeof v !== "string" || v.length === 0) {
			refuse(ZoneErrorCode.BAD_VIEW, `every name in zone.${field} must be a non-empty string`, { zone: zoneName, view: v, field });
		}
		if (v !== "*" && (!isViewName(v) || v === IMPLICIT_VIEW)) {
			refuse(ZoneErrorCode.BAD_VIEW, `zone.${field} names ${JSON.stringify(v)}, which is not a view name (the grammar views' names.mjs defines${v === IMPLICIT_VIEW ? "; \"all\" is the all-variants key" : ""})`, { zone: zoneName, view: v, field });
		}
		if (seen.has(v)) refuse(ZoneErrorCode.BAD_VIEW, `zone.${field} names "${v}" twice`, { zone: zoneName, view: v, field });
		seen.add(v);
	}
	if (seen.has("*") && list.length > 1) {
		refuse(ZoneErrorCode.BAD_VIEW, `zone.${field} names "*" beside other entries — "*" stands alone and means every recursion-on view`, { zone: zoneName, view: "*", field });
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
 * @param {object} rr
 * @param {number|string} index - what a message calls a row that has no name
 */
function validateRrset(zone, zoneLabels, zoneKey, rr, index) {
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
	checkWildcard(labels, zoneLabels, rr.name, ctx);
	if (!Number.isInteger(rr.type) || rr.type < 0 || rr.type > 0xffff) {
		refuse(ZoneErrorCode.BAD_RECORD, `rrset for "${rr.name}" has type ${JSON.stringify(rr.type)}, which is not a type number (0-65535)`, ctx);
	}
	// ZR-1 (CLDMV/digby#64): a tag only has to match the view-name grammar views' names.mjs defines — the
	// tag-must-be-listed rule is gone, because no zone lists any view any more. `all` is refused: it is the
	// all-variants key, never a tag. Uppercase is refused, not folded, exactly as views' own rules refuse it.
	if (rr.view !== undefined && rr.view !== null) {
		if (!isViewName(rr.view)) {
			refuse(ZoneErrorCode.BAD_VIEW, `rrset for "${rr.name}" is tagged view ${JSON.stringify(rr.view)}, which is not a view name (the grammar views' names.mjs defines)`, ctx);
		}
		if (rr.view === IMPLICIT_VIEW) {
			refuse(ZoneErrorCode.BAD_VIEW, `rrset for "${rr.name}" is tagged "all" — the all-variants key is not a tag`, ctx);
		}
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
export function isTtl(ttl) {
	return ttl === undefined || ttl === null || (typeof ttl === "number" && Number.isInteger(ttl) && ttl >= 0);
}

/**
 * The wildcard rule: a `*` may appear only as the sole character of the owner's FIRST label (a normal `*.example.` style
 * wildcard one or more labels below the apex); a `*` in any other label, or inside a label (`ab*d`), is refused. The zone's
 * own labels are checked too, so a zone named `a.*.example.` can hold no records. Escapes do NOT exempt a
 * star: the parser decodes presentation escapes before labels reach this check, so `\*` and `\042` arrive as the byte
 * 0x2a like any other star — inside a label it is refused, and as the sole character of the first label it IS the wildcard.
 *
 * A wildcard cannot delegate (CLDMV/digby#71): an NS rrset whose owner's first label is a lone `*` is refused
 * BAD_WILDCARD, whatever its view tag, ttl or source. RFC 4592 section 4.2 leaves a wildcard delegation undefined, and
 * the engine would answer SERVFAIL for every name the wildcard matches. The refusal names the `type` field. It runs
 * after the placement check, so a `*` in the wrong place is still refused first, with its own message and field.
 * Every other type stays allowed at a wildcard, and so does the apex NS of a zone that is itself named `*.example.com.`
 * (RFC 4592 section 4.1): that is no delegation. The rule lives here because every write path (record save, zone check,
 * file import) reaches it through the compiler's rrset validation.
 * @param {Uint8Array[]} labels
 * @param {Uint8Array[]} zoneLabels - the zone's own name
 * @param {string} name - for the message only
 * @param {{ zone: string, view: string|null, type?: unknown }} ctx - `type` is the rrset's type as given
 */
function checkWildcard(labels, zoneLabels, name, ctx) {
	for (let i = 0; i < labels.length; i++) {
		let stars = 0;
		for (const byte of labels[i]) if (byte === 0x2a) stars++;
		if (stars === 0) continue;
		if (i === 0 && labels[i].length === 1) continue;
		refuse(ZoneErrorCode.BAD_WILDCARD, `"${name}" places a \`*\` outside the owner's first label`, ctx);
	}
	if (ctx.type === TYPE.NS && labels.length > zoneLabels.length && labels[0].length === 1 && labels[0][0] === 0x2a) {
		const tag = ctx.view ? ` (view ${JSON.stringify(ctx.view)})` : "";
		refuse(ZoneErrorCode.BAD_WILDCARD, `the NS records at "${name}"${tag} can't be used: a wildcard cannot delegate — put them on the subdomain's own name instead`, { ...ctx, field: "type" });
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
// Per-variant compilation
// ---------------------------------------------------------------------------

/**
 * Compile one variant: the view-null rrsets expanded into it plus the entries tagged `view` (the `all` variant
 * carries the view-null rrsets only), the override of §10.3 applied (the most specific match wins,
 * CLDMV/digby#64), the manual-over-sourced precedence inside the surviving tag, merge, the CNAME rules per
 * variant, delegations, glue and empty non-terminals marked.
 * @param {object} zone
 * @param {string} zoneKey
 * @param {string} view - the variant's key: `"all"` for the all variant, or a tag (the variant's own tag; the
 *   view-null entries it inherits carry null)
 * @param {object[]} rrsetList
 * @param {object} soa - the synthesized apex SOA (shared frozen object, placed on the apex node of every variant)
 * @param {{ requireApexNs?: boolean, aside?: object|null }} [opts] - `requireApexNs: false` relaxes the one COMPLETENESS
 *   rule (a disabled zone's content check runs everything else; the r2 review's M4); `aside` sets refused rows aside
 *   (digby#77) and then the answer carries `closed` too; `standing` adds the rows that have a place in the variant.
 *   `sources` is there when rows of several sources were merged: the rrset, and the source of each of its records
 * @returns {{ nodes: object, sources?: Map<object, string[]>, closed?: Array<{ owner: string, type: number|string, rows: object[] }>, standing?: Set<object> }}
 */
function compileView(zone, zoneKey, view, rrsetList, soa, { requireApexNs = true, aside = null, standing = false } = {}) {
	// 1. Group the rrsets VISIBLE in this variant, per owner, split into the tagged entries (tagged `view` exactly)
	//    and the view-null ones. The `all` variant is built from the view-null rrsets ONLY — it never carries a
	//    tagged entry, because the server serves `variants[V] ?? variants.all` and a tagged entry belongs to its own
	//    variant alone. Every other variant sees its own tagged entries plus the view-null ones, overridden below.
	const isAll = view === IMPLICIT_VIEW;
	const owners = new Map();
	for (const rr of rrsetList) {
		if (rr.type === TYPE.SOA) continue; // the SOA lives on the zone value; an rrset cannot override it
		const tag = tagOf(aside, rr);
		// A tag such as `Lan` also counts as tagged in `lan`, where it hides what it hid (case 17).
		if (isAll ? tag !== null : tag !== view && tag !== null && !(aside && tagsOf(rr.view).lower === view)) continue;
		const ownerKey = foldKey(rr.name);
		let owner = owners.get(ownerKey);
		if (!owner) owners.set(ownerKey, (owner = { name: ownerKey, tagged: new Map(), untagged: new Map() }));
		const bucket = tag === null ? owner.untagged : owner.tagged;
		const type = !aside || isType(rr.type) ? rr.type : "?";
		let list = bucket.get(type);
		if (!list) bucket.set(type, (list = []));
		list.push(rr);
	}

	// 2. THE OVERRIDE (§10.3, CLDMV/digby#64 — the most specific match wins, CNAME-aware; it replaces the old
	//    tagged-and-null merge): at one owner, let T be the rrsets tagged `view` and U the view-null ones.
	//    (1) A tagged CNAME replaces ALL of U in this variant; (2) otherwise, when T is non-empty and U holds a
	//    CNAME, the untagged CNAME is dropped; (3) otherwise the override is per type — a tagged type replaces only
	//    the untagged rrset of the same type (whatever its source: the tagged record is the more specific match,
	//    the issue's decision), and the other untagged types stay. This is the split-horizon primitive: a tagged A
	//    beside an untagged CNAME serves the A here and the CNAME everywhere else, and both compile.
	const groups = new Map();
	for (const owner of owners.values()) {
		const hasTaggedCname = owner.tagged.has(TYPE.CNAME);
		const hasTagged = owner.tagged.size > 0;
		const tagged = hasTagged ? owner.tagged : new Map();
		const untagged = hasTaggedCname ? new Map() : hasTagged ? new Map([...owner.untagged].filter(([type]) => type !== TYPE.CNAME)) : owner.untagged;
		for (const [type, entries] of tagged) groups.set(`${owner.name}\u0000${type}`, { name: owner.name, type, entries });
		for (const [type, entries] of untagged) if (!tagged.has(type)) groups.set(`${owner.name}\u0000${type}`, { name: owner.name, type, entries });
	}

	// 3. Override precedence, inside the surviving tag (the rule §10.3 keeps): within one group — every entry in it
	//    now carries ONE tag, this variant's own or null — a manual entry drops the sourced entries carrying the
	//    SAME tag. So a manual rrset tagged view V overrides a sourced rrset tagged view V for the same name+type;
	//    a sourced record tagged view B is in B's variant, never in this one, and the override already decided the
	//    tagged-versus-null question per owner above.
	for (const group of groups.values()) {
		const tags = new Set(group.entries.map((e) => tagOf(aside, e)));
		for (const tag of tags) {
			const hasManual = group.entries.some((e) => (e.source ?? "manual") === "manual" && tagOf(aside, e) === tag);
			if (hasManual) group.entries = group.entries.filter((e) => (e.source ?? "manual") === "manual" || tagOf(aside, e) !== tag);
		}
	}

	// A group with a set-aside row is closed: it leaves no rrset, only a mark (digby#77).
	// Without a refused row only a CNAME can clash, so any other variant is left alone.
	const judged = aside && (aside.bad.size > 0 || [...groups.values()].some((group) => group.type === TYPE.CNAME));
	const placed = standing ? new Set([...groups.values()].flatMap((group) => group.entries)) : undefined;
	const closed = judged ? closeGroups(aside, zoneKey, view, groups) : [];

	// 4. Merge the surviving entries of each group into one snapshot rrset.
	const nodes = { [zoneKey]: { ent: false, delegation: false, glue: false, rrsets: { [TYPE.SOA]: soa } } };
	const sources = new Map();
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
		// The rrset names one source. Whose each record is decides whether it may make the zone visible (CLDMV/digby#103).
		const from = group.entries.flatMap((e) => e.records.map(() => e.source ?? "manual"));
		if (new Set(from).size > 1) sources.set(node.rrsets[group.type], from);
	}

	// The marks: what the server answers with an error. A name with only closed groups still exists.
	for (const { owner, type } of closed) {
		let node = nodes[owner];
		if (!node) nodes[owner] = node = { ent: false, delegation: false, glue: false, rrsets: {} };
		const mark = (node.aside ??= { types: [], rest: false, below: false });
		if (type !== "?") mark.types.push(type);
		mark.types.sort((a, b) => a - b);
		if (type === "?" || (type === TYPE.CNAME && owner !== zoneKey)) mark.rest = true;
		if (type === TYPE.NS && owner !== zoneKey) mark.below = true;
	}

	// 5. The CNAME rules, per variant, on the merged data — judged AFTER the override (ZR-6, CLDMV/digby#64),
	//    so a tagged CNAME beside an untagged A compiles: the variant carries one or the other, never both.
	for (const [key, node] of Object.entries(nodes)) {
		const cname = node.rrsets[TYPE.CNAME];
		if (!cname) continue;
		const clash = cnameClash(zoneKey, key, view, cname.records.length, Object.keys(node.rrsets).length > 1);
		if (clash) refuse(clash.code, clash.message, { zone: zone.name, view, type: TYPE.CNAME, owner: key });
	}

	// 6. Zone cuts: a non-apex name with an NS rrset. Its A/AAAA are glue; everything strictly below a cut is glue-only.
	markCutsAndGlue(nodes, zoneKey);

	// 7. The apex needs its NS (the SOA is already in place from the zone value) — the one completeness rule a
	//    DISABLED zone's content check relaxes.
	if (requireApexNs && lacksApexNs(nodes, zoneKey)) refuse(...apexNsRequired(zone, view));

	// 8. Empty non-terminals: a name with no records of its own but with descendants that have them EXISTS (the server
	//    answers empty NOERROR there). Added for every ancestor of a record-owning name, up to but excluding the apex —
	//    and never at or below a zone cut, where the child zone owns the name space.
	markEmptyNonTerminals(nodes, zoneKey);

	const compiled = { nodes: deepFreeze(nodes), ...(sources.size > 0 ? { sources } : {}) };
	return aside ? { ...compiled, closed, ...(placed ? { standing: placed } : {}) } : compiled;
}

/**
 * Zone cuts (compile step 6, shared with the stripped copies' re-derivation, CLDMV/digby#64 §10.4): a non-apex name
 * with an NS rrset is a delegation — its A/AAAA are glue at the cut name, everything strictly below a cut is
 * glue-only territory, and nothing here creates nodes.
 * @param {object} nodes - the compiled nodes (mutated in place)
 * @param {string} zoneKey
 * @returns {void}
 */
function markCutsAndGlue(nodes, zoneKey) {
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
}

/**
 * Empty non-terminals (compile step 8, shared with the stripped copies' re-derivation, CLDMV/digby#64 §10.4): a name
 * with no records of its own but with descendants that have them EXISTS — added for every ancestor of a
 * record-owning name, up to but excluding the apex, and never at or below a zone cut, where the child zone owns the
 * name space.
 * @param {object} nodes - the compiled nodes (mutated in place)
 * @param {string} zoneKey
 * @returns {void}
 */
function markEmptyNonTerminals(nodes, zoneKey) {
	const cutKeys = Object.keys(nodes).filter((k) => k !== zoneKey && nodes[k].delegation === true);
	const recordKeys = Object.keys(nodes).filter((k) => k !== zoneKey && (Object.keys(nodes[k].rrsets).length > 0 || nodes[k].aside));
	for (const key of recordKeys) {
		for (let parent = parentOf(key); parent && parent !== zoneKey; parent = parentOf(parent)) {
			if (nodes[parent]) continue;
			if (cutKeys.some((cut) => parent === cut || below(parent, cut))) continue;
			nodes[parent] = { ent: true, delegation: false, glue: false, rrsets: {} };
		}
	}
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
 * The key of a name as a stored row holds it (a zone record's `name`, an rrset record's `zone` and `name`), or null when
 * it can't be read (CLDMV/digby#120, #151): the one place that answers that. Whatever goes through all stored rows asks
 * here, so one row written past the rules leaves out only itself. A caller's own name goes through {@link foldKey}, which
 * throws.
 * @param {unknown} name
 * @returns {string|null}
 */
export function storedKey(name) {
	try {
		return foldKey(name);
	} catch (err) {
		if (!isNameParseFailure(err)) throw err;
		return null;
	}
}

/**
 * WHICH ZONE A STORED ROW IS (CLDMV/digby#120). Nothing else reads a stored zone record's `name` or `key`, or a stored
 * rrset record's `zone`, to say so: everything goes through {@link readZoneRows}, {@link zoneByKey} and
 * {@link readRecordRows}.
 *
 * A zone record stands under its `key`, which the record write derived from the name, and under the name when there is
 * no readable key. Null when neither can be read.
 * @param {object} row
 * @returns {string|null}
 */
export function zoneKeyOfRow(row) {
	return storedKey(row?.key) ?? storedKey(row?.name);
}

/**
 * The keys of the zones a stored zone record may be: its `key`'s, then its name's when that is another one. Nobody can
 * tell which of two is the wrong one, so a save may put the record right under either (CLDMV/digby#120).
 * @param {object} row
 * @returns {string[]} empty when neither can be read
 */
export function zoneKeysOfRow(row) {
	return [...new Set([storedKey(row?.key), storedKey(row?.name)])].filter((key) => key !== null);
}

/**
 * Refuse a damaged zone record: the pass and `check` say the same about it.
 * @param {string} name - the name it stands under
 * @param {object} stored - the record as it is stored
 * @throws {ZoneError} always
 */
export function refuseDamagedZone(name, stored) {
	const wrong = storedKey(stored.name) === null ? "can't be read" : `says another zone than its key: ${JSON.stringify(stored.name)}`;
	refuse(ZoneErrorCode.BAD_ZONE, `the stored name of zone "${name}" ${wrong}`, { zone: name, field: "name" });
}

/**
 * Refuse a record that is in its zone only by its `owner`: the pass and `check` say the same about it.
 * @param {string} name - the zone's name
 * @param {object} rr
 * @param {unknown} value - the `zone` it is stored with
 * @throws {ZoneError} always
 */
export function refuseUnreadRecord(name, rr, value) {
	const wrong = storedKey(value) === null ? "can't be read" : "isn't the one its owner names";
	refuse(ZoneErrorCode.BAD_ZONE, `the zone "${rr.name}" names ${wrong}: ${JSON.stringify(value)}`, { zone: name, owner: rr.name, type: rr.type, view: rr.view ?? null, field: "zone" });
}

/**
 * Stored zone records as they are to be read. A record whose name can't be read, or says another zone than its key, is
 * `damaged`: it stands in `readable` with the key as its `name`, so it is found and keeps what is its own, and it is never
 * compiled. `key` is handed out folded. A record that isn't damaged wins its key over a damaged one, and among damaged
 * ones the lowest `id` does.
 * @param {object[]} rows
 * @returns {{ readable: object[], stored: Map<string, object>, damaged: Map<string, object>, spare: object[], unreadable: object[] }}
 *   `stored` holds by `id` the record behind each entry of `readable`, which is what a write's `base` is; `damaged` the
 *   damaged ones among them; `spare` the damaged ones whose key another record has; `unreadable` the ones with no key at all
 */
export function readZoneRows(rows) {
	const readable = [];
	const stored = new Map();
	const hurt = [];
	const unreadable = [];
	const taken = new Set();
	for (const row of rows) {
		const key = zoneKeyOfRow(row);
		if (key === null) unreadable.push(row);
		else if (storedKey(row.name) !== key) hurt.push({ row, key });
		else {
			taken.add(key);
			stored.set(row.id, row);
			readable.push(row.key === undefined || row.key === key ? row : { ...row, key });
		}
	}
	const damaged = new Map();
	const spare = [];
	for (const { row, key } of hurt.sort((a, b) => (String(a.row.id) < String(b.row.id) ? -1 : 1))) {
		if (taken.has(key)) spare.push(row);
		else {
			taken.add(key);
			stored.set(row.id, row);
			damaged.set(row.id, row);
			readable.push({ ...row, name: key, key });
		}
	}
	return { readable, stored, damaged, spare, unreadable };
}

/**
 * The one zone among the records a read by `key` gave.
 * @param {object[]} rows
 * @returns {{ zone: object, stored: object, damaged: boolean }|null} `zone` to read, `stored` to write against
 */
export function zoneByKey(rows) {
	const { readable, stored, damaged } = readZoneRows(rows);
	const zone = readable[0];
	return zone ? { zone, stored: stored.get(zone.id), damaged: damaged.has(zone.id) } : null;
}

/** The zone a record's `owner` (`<zone>|<name>`) names, or null. The name may hold a `|`, so it is cut off the end. */
function zoneKeyOfOwner(row) {
	const name = storedKey(row?.name);
	if (name === null || typeof row.owner !== "string" || !row.owner.endsWith(`|${name}`)) return null;
	return storedKey(row.owner.slice(0, -(name.length + 1)));
}

/**
 * The zone a stored rrset record belongs to, or null: the one its `zone` says, unless that can't be read or its `owner`
 * names another one. An `owner` that begins with the `zone`, the usual case, isn't taken apart.
 * @param {object} row
 * @returns {string|null}
 */
export function zoneKeyOfRecord(row) {
	const own = storedKey(row?.zone);
	if (own !== null && (typeof row.owner !== "string" || row.owner.startsWith(`${own}|`))) return own;
	return zoneKeyOfOwner(row) ?? own;
}

/**
 * Is a record surely the zone's it is read for? Not one that is damaged, and not one whose `owner` names something else and
 * can't be used. Only a sure one is deleted as a left-over of a removed zone (CLDMV/digby#120).
 * @param {object} row - as {@link readRecordRows} gives it
 * @param {Map<string, unknown>} damaged - from the same read
 * @returns {boolean}
 */
export function surelyOf(row, damaged) {
	return !damaged.has(row.id) && (typeof row.owner !== "string" || row.owner.startsWith(`${row.zone}|`));
}

/**
 * Stored rrset records as they are to be read: `zone` is the folded key of the zone each belongs to. A record whose
 * `zone` can't be read, or is another one than its `owner` names, is `damaged` and belongs to the zone `owner` names.
 * @param {object[]} rows
 * @returns {{ readable: object[], stored: Map<string, object>, damaged: Map<string, unknown>, unreadable: object[] }}
 *   `stored` as in {@link readZoneRows}; `damaged` holds by `id` the `zone` value as it is stored; `unreadable` the
 *   records that name no zone either way
 */
export function readRecordRows(rows) {
	const readable = [];
	const stored = new Map();
	const damaged = new Map();
	const unreadable = [];
	for (const row of rows) {
		const said = storedKey(row?.zone);
		const key = zoneKeyOfRecord(row);
		if (key === null) {
			unreadable.push(row);
			continue;
		}
		if (said !== key) damaged.set(row.id, row.zone);
		stored.set(row.id, row);
		readable.push(row.zone === key ? row : { ...row, zone: key });
	}
	return { readable, stored, damaged, unreadable };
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
 * The new serial. The zone has one serial (its SOA's); it bumps only when some variant's CONTENT changed — content being the
 * set of (name, type, ttl, records) tuples, comments excluded. Unchanged content keeps the previous serial exactly.
 * @param {object} zone
 * @param {object} variants - the freshly compiled variants
 * @param {object|null} previous
 * @param {Date} now
 * @returns {number}
 */
function nextSerial(zone, variants, previous, now) {
	const prev = previous && typeof previous.serial === "number" ? previous.serial : null;
	if (!contentChanged(variants, previous) && prev !== null) return prev;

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
 * Did any variant's content change against the previous snapshot? A variant added or removed counts as a change.
 *
 * When the previous state carries the zone's whole-content fingerprint (`previous.fingerprint` — a full snapshot of
 * this compiler, or the `{ serial, fingerprint }` stub the persisted compile pass builds from the zone record), it IS
 * the comparison: one string against the fresh compile's (the r2 review's M5 — a restart rebuilds no variants, so the
 * per-variant compare would call everything changed; the persisted fingerprint is what survives the boot). Without one,
 * the comparison is the per-variant fingerprint walk over the previous snapshot's variants.
 * @param {object} variants
 * @param {object|null} previous
 * @returns {boolean}
 */
function contentChanged(variants, previous) {
	if (typeof previous?.fingerprint === "string") return previous.fingerprint !== zoneFingerprint(variants);
	const prevVariants = previous && typeof previous === "object" ? previous.variants ?? {} : {};
	const now = Object.keys(variants);
	const before = Object.keys(prevVariants);
	if (now.length !== before.length || now.some((v) => !(v in prevVariants))) return true;
	for (const v of now) {
		if (viewFingerprint(variants[v].nodes) !== viewFingerprint(prevVariants[v]?.nodes ?? {})) return true;
	}
	return false;
}

/**
 * The whole zone's content fingerprint: the sha-256 DIGEST (64 hex characters) of the canonical content string — every
 * view's fingerprint, in view order. The digest is what the persisted compile pass stores on the zone record beside the
 * serial, and the next compile (a restart among them) compares against — an unchanged zone keeps its serial across
 * boots (the r3 review's M6: the whole text used to ride the zone record, history growing by the zone's size per
 * change; the digest is a fixed 64 characters whatever the zone holds).
 * @param {object} variants - the freshly compiled variants (`{ [variant]: { nodes } }`, or a forwarding/stub
 *   snapshot's `{ forward: { to }, views }` / `{ stub: { primaries }, views }` shape)
 * @returns {string} 64 lowercase hex characters
 */
export function zoneFingerprint(variants) {
	const canonical = Object.keys(variants)
		.sort()
		.map((v) => `${v}\u0000${variants[v] && variants[v].nodes ? viewFingerprint(variants[v].nodes) : canon(variants[v])}`)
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
		// A set-aside record changes the answers, so it changes the content (digby#77).
		if (node.aside) lines.push(`${key}|aside|${canon(node.aside)}`);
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
export function canon(v) {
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
 * A disabled zone compiles to a snapshot marked `disabled: true` with NO content (`variants: {}`): the server consumes it
 * through `self.server.snapshot.zones.set` and serves nothing from it. The zone value itself is still validated, the per-rrset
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
function disabledSnapshot(zone, previous, now, extras = {}) {
	// A forward or stub zone owns NO serial (the Q4 decision — the r4 review's should-fix 1): its disabled snapshot
	// carries none either, whatever the record's stored serial says, so the pass writes its fingerprint only and the
	// snapshot keeps the forwarding shape's surface (no serial, no soa, no defaultTtl) — the §10.7 entry, marked
	// disabled: the forwarding block and the zone's view list ride as configured (the M6 amendment).
	if (zone.kind === "forward" || zone.kind === "stub") {
		const viewList = zone.kind === "forward" ? zone.forward.views : zone.secondary.views;
		const shape = {
			...(zone.kind === "forward" ? { forward: { to: [...zone.forward.to] } } : { stub: { primaries: [...zone.secondary.primaries] } }),
			views: viewList.length === 1 && viewList[0] === "*" ? "*" : [...viewList]
		};
		return deepFreeze({ zone: formatName(parseName(zone.name)), kind: zone.kind, disabled: true, fingerprint: zoneFingerprint(shape), visibility: extras.visibility ?? null, ...shape });
	}
	const prev = previous && typeof previous.serial === "number" ? previous.serial : null;
	const serial = prev ?? baseSerial(zone.serialPolicy ?? "date", now);
	return deepFreeze({
		zone: formatName(parseName(zone.name)),
		kind: zone.kind,
		disabled: true,
		serial,
		defaultTtl: ttlOf(zone),
		soa: null,
		variants: {},
		stripped: null,
		privateAddresses: extras.privateAddresses ?? null,
		visibility: extras.visibility ?? null,
		...(extras.aside?.length > 0 ? { aside: extras.aside } : {}),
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
