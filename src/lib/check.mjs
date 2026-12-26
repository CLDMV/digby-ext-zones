/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/check.mjs
 *	@Date: 2026-11-30T08:48:38-08:00 (1796057318)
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
 * @fileoverview The zone check (digby#14): one zone value and its rrset values, examined without a host and without
 * writing anything. The compiler (`src/lib/compiler.mjs`) stays the one source of truth — the check never restates a
 * rule, it only RUNS the compiler and reports what it refused, per owner group, because the compiler stops at its
 * first refusal and a zone is more than its first problem:
 *
 *   - the zone value is validated once up front (the compiler's own `validateZone`); a failure reports that one error
 *     and stops — a malformed zone value is all the report can honestly say;
 *   - the apex owner group is compiled with the completeness rules (`preview: false` — the apex NS is required, an
 *     enabled primary carries its SOA), and every other owner group in the compiler's preview, over
 *     `{ ...zone, disabled: false }` — a disabled zone checks as if enabled. Each group reports its FIRST refusal;
 *     the docs say so;
 *   - the warnings are computed only when there are no errors, from a successful full compile:
 *
 *       W1 `DANGLING_TARGET` — an in-zone CNAME/MX/NS/SRV target with no usable data in that view. Targets at or
 *            below a delegation cut are skipped (the child zone owns the name space), a wildcard that could match the
 *            target (RFC 4592's source of synthesis — `*` over the target's first label) absorbs the warning, and the
 *            null target `.` is ignored. An MX, NS or SRV target needs A/AAAA at the name; a CNAME target needs any
 *            data at all.
 *       W2 `TARGET_IS_ALIAS` — an MX, NS or SRV target that is a CNAME owner in that view (RFC 2181 §10.3). The alias
 *            is the diagnosis: where W2 fires, W1 stays out of the way.
 *       W3 `MISSING_GLUE` — an NS target inside its own delegation's bailiwick with no A/AAAA there, named at the
 *            cut. An apex NS target without an address is W1, not W3.
 *       W4 `OVERRIDE_ACTIVE` — a manual rrset overriding a sourced one, computed from the rrset list (the compiled
 *            snapshot has already dropped the overridden entry). Informational.
 *
 * `forward` and `stub` zones carry no record content (the Q4 decision): the check is only that the zone value
 * validates. Pure over values — the check leaf (`src/api/zones/check.mjs`) hands it the stored rows (their records
 * the strings the store holds; the parse happens here, per group), and the import's pre-check (`src/lib/import.mjs`)
 * the would-be merged state.
 */

import { TYPE, typeToString } from "./codec.mjs";
import { ZoneError, ZoneErrorCode } from "./errors.mjs";
import { IMPLICIT_VIEW, forwardVisibility, below, compileZone, foldKey, refuseDamagedZone, refuseUnreadRecord, splitLabels, storedKey, validateZone } from "./compiler.mjs";
import { safeText } from "./aside-state.mjs";
import { parsePrivateRanges } from "./private.mjs";
import { parseStoredRrset, previewZone } from "./records.mjs";

/**
 * Check one zone: errors for every refusal the compiler raises (the first per owner group), warnings for the four
 * soft findings when there are none. The result is a value, never a throw — a data problem is the report, not a fault.
 *
 * The rows arrive as stored rows (their records the canonical presentation strings the store holds, digby#61) or as
 * parsed values (the import pre-check's merge); each group's compile converts them first, inside its `collect`, so a
 * stored record that does not parse is COLLECTED as that group's error — reported, never thrown.
 * @param {object} zone - the zone value (see `zoneValueOf`)
 * @param {object[]} [rrsets] - the zone's rrset values or stored rows
 * @param {{ privateRanges?: string[], damaged?: object|null, unread?: Array<[object, unknown]> }} [options] - `damaged`: the
 *   stored zone record when its name is damaged; `unread`: the records in the zone by their `owner` alone, each with the
 *   `zone` it is stored with (CLDMV/digby#120). The pass refuses both, so the check reports both; - the raw `privateRanges` setting (the leaf reads it through its
 *   own-settings read): the range warnings are the check's to report beside the zone's own, and the visibility
 *   report derives from the same table
 * @returns {{ zone: string|undefined, ok: boolean, errors: Array<{ code: string, owner?: string, type?: number, view?: string|null, message: string }>, warnings: Array<{ code: string, owner?: string, type?: number, view?: string|null, message: string }>, visibility?: { setting: string, effective: string, reason: string, detail: string|null } }}
 */
export function checkZone(zone, rrsets, options = {}) {
	const result = { zone: zone?.name, ok: true, errors: [], warnings: [] };
	// The zone value first (R9): a failure there is the one error the report carries.
	const value = collect(result, () => validateZone(zone));
	if (!value.ok) {
		result.ok = false;
		return result;
	}
	// What the pass refuses although the content is fine (CLDMV/digby#120).
	if (options.damaged && !collect(result, () => refuseDamagedZone(zone.name, options.damaged)).ok) result.ok = false;
	for (const [rr, value] of options.unread ?? []) if (!collect(result, () => refuseUnreadRecord(zone.name, rr, value)).ok) result.ok = false;
	// A record whose name can't be read is listed, in any kind of zone, and is in no group below (CLDMV/digby#151).
	for (const rrset of Array.isArray(rrsets) ? rrsets : []) {
		if (storedKey(rrset?.name) !== null) continue;
		result.errors.push(entryOf(unreadNameError(zone.name, rrset)));
		result.ok = false;
	}
	// THE PRIVATE-RANGE WARNINGS (§15.2, "pass, check"): the same parse the pass logs — an entry that does not parse
	// is BAD_PRIVATE_RANGE, an empty table NO_PRIVATE_RANGES — reported beside the zone's own findings. They ride
	// after the zone value's own verdict (a malformed zone reports that one error and stops), and the table is what
	// the visibility report below derives from too.
	const parsed = parsePrivateRanges(options.privateRanges ?? []);
	for (const warning of parsed.warnings) {
		result.warnings.push({ code: warning.code, ...(warning.index !== undefined ? { index: warning.index } : {}), reason: warning.reason, message: warning.message });
	}
	// A forward or stub zone carries no record content (the Q4 decision) — the zone value validating is the whole
	// check; its visibility derives from where it sends queries (§10.5). ZR-2 (the M6 amendment): the zone's view
	// list is required, and an EMPTY one means the zone forwards for nobody — warned so the operator sees it (the
	// write allows `[]` on purpose; the compile serves it the same way).
	if (zone.kind === "forward" || zone.kind === "stub") {
		const list = zone.kind === "forward" ? zone.forward?.views : zone.secondary?.views;
		if (Array.isArray(list) && list.length === 0) {
			result.warnings.push({ code: "FORWARD_NO_VIEWS", zone: zone.name, message: `zone "${zone.name}" carries an empty view list — it forwards for nobody (M6)` });
		}
		return { ...result, visibility: forwardVisibility(zone, parsed.table) };
	}

	const zoneKey = foldKey(zone.name);
	const checked = { ...zone, disabled: false }; // a disabled zone checks as if enabled (R9)
	const groups = new Map();
	for (const rrset of Array.isArray(rrsets) ? rrsets : []) {
		const key = storedKey(rrset?.name);
		if (key === null) continue;
		let group = groups.get(key);
		if (!group) groups.set(key, (group = []));
		group.push(rrset);
	}
	// The apex group with the completeness rules; every other group in preview. The FIRST refusal per group is the
	// report (R9) — the compiler stops at its first, and one honest refusal per owner is what the operator fixes by.
	// Each group's rows are converted to values first (parseGroup, inside the collect): a stored record that does not
	// parse is that group's error, collected — never thrown (digby#61).
	const apex = collect(result, () => compileZone(checked, parseGroup(groups.get(zoneKey) ?? []), null, {}));
	if (!apex.ok) result.ok = false; // the apex group's refusal is one of the report, not the end of it
	for (const [key, group] of groups) {
		if (key === zoneKey) continue;
		const other = collect(result, () => compileZone(checked, parseGroup(group), null, { preview: true }));
		if (!other.ok) result.ok = false; // one refusal per group, every group heard (R9)
	}
	// The warnings wait for the errors (R9) — and so does the full compile: with a refusal already collected, the
	// compile would only repeat the first group's (it stops there), so the report is already complete.
	if (result.errors.length === 0) {
			// The table rides the full compile: the visibility report derives from the same parse the warnings above came from.
		const full = collect(result, () => compileZone(checked, parseGroup(Array.isArray(rrsets) ? rrsets : []), null, { privateTable: parsed.table }));
		if (!full.ok) {
			result.ok = false;
			return result;
		}
		targetWarnings(result, zoneKey, full.value.variants);
		overrideWarnings(result, checked, rrsets);
		// THE VISIBILITY REPORT (§10.5 — "check and the zone list chip use the same report"): the full compile
		// derived it from the same table the warnings above came from.
		if (full.value.visibility) result.visibility = full.value.visibility;
	}
	return result;
}

/**
 * The refusal of a record whose stored name can't be read (CLDMV/digby#151): `check` lists it and a view removal that
 * would have to write it says the same. It names the zone and the record, and the name only shortened and made safe.
 * @param {string} zoneName
 * @param {object} rr
 * @param {string} [held] - the name of the record that would be written to the place it still holds
 * @returns {ZoneError}
 */
export function unreadNameError(zoneName, rr, held) {
	const name = safeText(rr?.name);
	const place = held === undefined ? "" : `; it still holds the place of "${held}": delete it, or save that record again under its name`;
	return new ZoneError(ZoneErrorCode.BAD_ZONE, `the name of record ${safeText(rr?.id ?? "with no id")} in zone "${zoneName}" can't be read: "${name}"${place}`, {
		zone: zoneName,
		owner: name,
		type: rr?.type,
		view: rr?.view ?? null,
		field: "name"
	});
}

/**
 * What the record preview would refuse in these rows, as a value: the refusal, or null when they are fine. Only a refusal of the
 * content answers; anything else is thrown: a fault that is not a `ZoneError`, and `WIRE_NOT_READY`, which is this package's own
 * wiring and says nothing about the rows. The record rules use it to ask whether a name was refused before a record left it
 * (CLDMV/digby#77).
 * @param {object} zoneValue - the zone value (see `zoneValueOf`)
 * @param {object[]} rrsets - the rows to preview
 * @param {Map<string, unknown>} [unread] - the damaged ones among them, by `id` (CLDMV/digby#120)
 * @returns {ZoneError|null}
 */
export function previewRefusal(zoneValue, rrsets, unread) {
	const found = collect({ errors: [] }, () => compileZone(zoneValue, rrsets, null, { preview: true, unread }));
	return found.ok ? null : found.refusal;
}

/**
 * The preview that sets refused records aside, as a value (CLDMV/digby#77): what it gives, or the refusal of the zone
 * itself (a bad zone value, records in a forward or stub zone). Anything else is thrown, as with {@link previewRefusal}.
 * The save checks take it (`judge` of `records.mjs`); that module can't import this one, so their callers hand it in.
 * @param {object} zoneValue - the zone value (see `zoneValueOf`)
 * @param {object[]} rrsets - the rows to preview
 * @param {{ parse?: (row: object) => boolean, complete?: boolean, unread?: Map<string, unknown> }} [options]
 * @returns {{ ok: true, value: object }|{ ok: false, refusal: ZoneError }}
 */
export function previewAside(zoneValue, rrsets, options = {}) {
	return collect({ errors: [] }, () => previewZone(zoneValue, rrsets, { ...options, aside: true }));
}

/**
 * One group's rows as the compile takes them: the stored presentation strings parsed, parsed values passing through
 * (`parseStoredRrset` takes both forms, digby#61). Always called inside a `collect`, so a record that does not parse
 * joins the report's errors instead of escaping the check.
 * @param {object[]} group - the owner group's rows
 * @returns {object[]}
 */
function parseGroup(group) {
	return group.map((rrset) => parseStoredRrset(rrset));
}

/**
 * Run one compile for the check and collect its refusal into the result's errors — the check's whole job is to report
 * the zone's problems, so the catch that receives one must not rethrow it. Anything that is not a `ZoneError` (a wire
 * failure, a TypeError from a broken seam) is a fault and propagates, and so does `WIRE_NOT_READY`, which says nothing about
 * the zone (CLDMV/digby#97).
 * @param {{ errors: unknown[] }} result - the check result whose errors the refusal joins
 * @param {() => unknown} run - the compile (or validate) call
 * @returns {{ ok: boolean, value?: unknown, refusal?: ZoneError }} the compile's value, or `ok: false` and the refusal after it was collected
 */
function collect(result, run) {
	try {
		return { ok: true, value: run() };
	// catch-exempt: the check's result — compiler refusals collected into errors; collecting them reports the zone's problems, never swallowed silently
	} catch (err) {
		if (!(err instanceof ZoneError) || err.code === ZoneErrorCode.WIRE_NOT_READY) throw err;
		result.errors.push(entryOf(err));
		return { ok: false, refusal: err };
	}
}

/**
 * The check's error entry: the code, where it came from (the folded owner, the numeric type, the view) and the
 * compiler's message.
 * @param {ZoneError} err
 * @returns {{ code: string, owner?: string, type?: number, view?: string|null, message: string }}
 */
export function entryOf(err) {
	const entry = { code: err.code, message: err.message };
	if (typeof err.owner === "string" && err.owner) entry.owner = err.owner;
	if (typeof err.type === "number") entry.type = err.type;
	if (err.view !== undefined && err.view !== null) entry.view = err.view;
	return entry;
}

/** The name an rrset of `type` points at, or null for a type without one (the check's four target types). */
function targetOf(type, data) {
	if (!data || typeof data !== "object") return null;
	if (type === TYPE.CNAME || type === TYPE.NS || type === TYPE.SRV) return typeof data.target === "string" ? data.target : null;
	if (type === 15) return typeof data.exchange === "string" ? data.exchange : null; // MX
	return null;
}

/**
 * The view's target warnings (W1–W3), read off a successful compile: every served record that names an in-zone target
 * is checked against that view's own node map.
 * @param {{ errors: unknown[], warnings: unknown[] }} result
 * @param {string} zoneKey - the zone's folded key
 * @param {object} variants - the compiled variants (`{ [variant]: { nodes } }`)
 * @returns {void}
 */
function targetWarnings(result, zoneKey, variants) {
	for (const [view, compiled] of Object.entries(variants ?? {})) {
		const nodes = compiled?.nodes ?? {};
		const cuts = Object.keys(nodes).filter((key) => nodes[key]?.delegation === true);
		for (const [key, node] of Object.entries(nodes)) {
			for (const [typeText, rrset] of Object.entries(node.rrsets ?? {})) {
				const type = Number(typeText);
				if (type === TYPE.SOA) continue;
				for (const data of rrset?.records ?? []) {
					const target = targetOf(type, data);
					if (target === null || target === ".") continue; // the null target is ignored (R9)
					const targetKey = foldKey(target);
					if (targetKey !== zoneKey && !below(targetKey, zoneKey)) continue; // out of zone: not the check's business
					// W2 first — the alias is the specific diagnosis, and where it fires W1 stays out of the way.
					if (type !== TYPE.CNAME && nodes[targetKey]?.rrsets?.[TYPE.CNAME]) {
						result.warnings.push({
							code: "TARGET_IS_ALIAS",
							owner: key,
							type,
							view,
							message: `${typeToString(type)} target "${target}" is a CNAME owner in view "${view}" (RFC 2181 10.3)`
						});
						continue;
					}
					// W1 skips targets at or below a delegation cut — the child zone owns the name space there. W3 is the
					// skip's other face: an NS target below its OWN cut is glue the parent should carry (R9).
					const belowCut = cuts.some((cut) => targetKey === cut || below(targetKey, cut));
					if (!belowCut) {
						if (!usableData(nodes, targetKey, type)) {
							result.warnings.push({
								code: "DANGLING_TARGET",
								owner: key,
								type,
								view,
								message: `${typeToString(type)} target "${target}" has no ${type === TYPE.CNAME ? "data" : "A or AAAA"} in view "${view}"`
							});
						}
					} else if (type === TYPE.NS && node.delegation === true && (targetKey === key || below(targetKey, key)) && !hasAddress(nodes, targetKey)) {
						result.warnings.push({
							code: "MISSING_GLUE",
							owner: key,
							type,
							view,
							message: `the delegation at "${key}" names "${target}", which has no A or AAAA in view "${view}"`
						});
					}
				}
			}
		}
	}
}

/**
 * The override warnings (W4), computed from the rrset list (R9) — the compiled snapshot has already dropped the
 * overridden entries, so the list is where an active override is still visible. One warning per (owner, type, view
 * tag) that carries both a manual and a sourced entry with the same tag, exactly the pair the compiler's override
 * precedence collapses.
 * @param {{ warnings: unknown[] }} result
 * @param {object} zone - the zone value as it checks (disabled already stripped)
 * @param {object[]} [rrsets]
 * @returns {void}
 */
function overrideWarnings(result, zone, rrsets) {
	// The variants are the all one plus one per distinct tag the rrsets carry (CLDMV/digby#64) — no zone lists any
	// view any more, so the list comes from the rrsets, never from the zone value.
	const tags = [...new Set((Array.isArray(rrsets) ? rrsets : []).map((rrset) => rrset?.view).filter((v) => typeof v === "string"))].sort();
	const variantNames = [IMPLICIT_VIEW, ...tags];
	for (const view of variantNames) {
		const groups = new Map();
		for (const rrset of Array.isArray(rrsets) ? rrsets : []) {
			const tag = rrset?.view ?? null;
			if (tag !== view && tag !== null) continue; // the entries visible in this view (its own tag, or null)
			const key = `${foldKey(rrset.name)}\u0000${rrset.type}`;
			let group = groups.get(key);
			if (!group) groups.set(key, (group = []));
			group.push(rrset);
		}
		for (const group of groups.values()) {
			for (const tag of new Set(group.map((e) => e.view ?? null))) {
				const manual = group.filter((e) => (e.source ?? "manual") === "manual" && (e.view ?? null) === tag);
				const sourced = group.filter((e) => (e.source ?? "manual") !== "manual" && (e.view ?? null) === tag);
				if (manual.length === 0 || sourced.length === 0) continue;
				const sources = [...new Set(sourced.map((e) => e.source ?? "manual"))].join("/");
				result.warnings.push({
					code: "OVERRIDE_ACTIVE",
					owner: foldKey(group[0].name),
					type: group[0].type,
					view: tag,
					message: `a manual rrset overrides the ${sources} rrset at "${foldKey(group[0].name)}" (${typeToString(group[0].type)})${tag === null ? "" : ` in view "${tag}"`}`
				});
			}
		}
	}
}

/**
 * Does the view hold data the target can resolve to? An MX, NS or SRV target needs an A or AAAA at the name; a CNAME
 * target needs any data at all (an empty non-terminal carries none). A wildcard that could match the target — `*` over
 * the target's first label, RFC 4592's source of synthesis — covers it.
 * @param {object} nodes - the view's node map
 * @param {string} targetKey - the target's folded key
 * @param {number} type - the pointing record's type
 * @returns {boolean}
 */
function usableData(nodes, targetKey, type) {
	if (hasAddress(nodes, targetKey)) return true;
	if (type !== TYPE.CNAME) return wildcardCovers(nodes, targetKey);
	const node = nodes[targetKey];
	if (node && Object.keys(node.rrsets ?? {}).length > 0) return true;
	return wildcardCovers(nodes, targetKey);
}

/** Does the view hold an A or AAAA at the name? */
function hasAddress(nodes, key) {
	const node = nodes[key];
	return Boolean(node?.rrsets?.[TYPE.A] || node?.rrsets?.[TYPE.AAAA]);
}

/**
 * Could a wildcard match the target? The source of synthesis for `targetKey` is `*` over its first label
 * (RFC 4592 §4.1.3): `a.b.example.` is covered by `*.b.example.`, never by `*.example.`. The wildcard must carry data
 * — an empty non-terminal at the wildcard's name synthesizes nothing.
 * @param {object} nodes
 * @param {string} targetKey
 * @returns {boolean}
 */
function wildcardCovers(nodes, targetKey) {
	const labels = splitLabels(targetKey); // label-aware: an escaped dot inside a label is label content
	const wildcard = `*.${labels.slice(1).join(".")}.`;
	const node = nodes[wildcard];
	return Boolean(node && Object.keys(node.rrsets ?? {}).length > 0);
}
