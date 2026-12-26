/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/import.mjs
 *	@Date: 2026-11-30T08:48:44-08:00 (1796057324)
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
 * @fileoverview The persisting master-file import (digby#14): a master file's text into the validated zone/rrset
 * store, in ONE action — every write inside the leaf call joins the caller's action and commits all or none when the
 * host's atomic actions run with transactions on (the digby app does; docs/zones.md states what happens without them).
 *
 * The shape, from the design and its REVISION 2:
 *
 *   - the reader parses (its `lines` option keeps each rrset's first line, so a refusal names its place); the rrsets
 *     are MERGED by folded (name, type) before anything else (R3) — records concatenate in file order, the first TTL
 *     wins, and a differing TTL inside one merged rrset warns `TTL_MERGED`;
 *   - a merged file carrying more than {@link IMPORT_RRSET_CAP} rrsets refuses `IMPORT_TOO_LARGE` (R2) — the cap lifts
 *     with digby#58's indexed lookups, and no deadline override or chunked commit substitutes for it;
 *   - `mode: "create"` refuses `ZONE_EXISTS` on a stored zone; `mode: "replace"` refuses `ZONE_NOT_FOUND` without one;
 *     the `name` option must fold to the file's origin (`IMPORT_NAME_MISMATCH` otherwise);
 *   - the diff (replace only, R6) matches the file's rrsets against the stored rows by the derived unique key —
 *     removes first (a stored manual view-null rrset absent from the file), then updates (an update names only `ttl`,
 *     `records` and `comment`, and carries `ifRevision` and `base`, the row as read), then creates (`UUID.TB()` ids, as
 *     record.set does). Both sides are the canonical presentation strings the store holds (digby#61), so the compare
 *     is the sorted strings' plain equality. A stored SOURCED view-null rrset the file equals is skipped and counted `sourced` in the plan —
 *     never a manual override (R5);
 *   - the soa is stored exactly as parsed, serial included (R4); a replace compares it WITHOUT its serial; the
 *     file's serial is reported as `fileSerial` and never written to the zone record (that serial is server-written);
 *   - THE PRE-CHECK (R1): the final merged state — the zone value with the diff applied, every surviving stored row,
 *     the creates — is checked by the lib check (`src/lib/check.mjs`) BEFORE any write. Any error refuses
 *     `IMPORT_REFUSED` with the first error's owner, type, line and rule, nothing written. The validate leaves stay
 *     as the backstop, and every apply's result is asserted landed (`applied`/`rebased`/`tombstoned`/`noop`), an
 *     answer from the store wrapped `IMPORT_REFUSED` with the item's owner and type;
 *   - `dryRun: true` runs the parse, the diff and the pre-check and writes nothing — the plan and the check come back
 *     to the operator instead.
 *
 * Pure over injected deps (`zoneOf`, `rrsetsOf`, `apply`) — the leaf wires them to `self.host.records.*`; the unit
 * suite runs it against a fake store.
 */

import { UUID } from "@cldmv/rummage/uuid";
import { isAnswer } from "@cldmv/rummage/answer";
import { formatRdata, isNameParseFailure, typeToString } from "./codec.mjs";
import { foldKey, storedKey } from "./compiler.mjs";
import { safeText, typeName } from "./aside-state.mjs";
import { checkZone, entryOf, previewAside, unreadNameError } from "./check.mjs";
import { parseZoneFile } from "./reader.mjs";
import { findings, normalizeValue, rrsetKeyOf, rrsetValueOf, unreadHolders, zoneValueOf } from "./records.mjs";
import { ZoneError, ZoneErrorCode, refuse } from "./errors.mjs";

/** The rrset cap an import's merged file may carry until digby#58's indexed lookups lift it (R2). */
export const IMPORT_RRSET_CAP = 500;

/** One batch apply carries at most this many writes — rummage's own BATCH_MAX (src/ext-host/records.mjs:106). */
export const IMPORT_BATCH_MAX = 200;

/** The apply statuses that mean a write LANDED (R1) — anything else is an `IMPORT_REFUSED`. */
const LANDED = new Set(["applied", "rebased", "tombstoned", "noop"]);

/**
 * Import one master file. See the module doc for the shape.
 * @param {string} text - the master file
 * @param {{ name?: string, mode?: "create"|"replace", dryRun?: boolean }} [options] - shape-validated by the
 *   leaf; the lib assumes what the design names (the `views` option is gone, CLDMV/digby#64 — every zone exists in
 *   every view, and an import never writes a view list)
 * @param {{ zoneOf: (name: string) => Promise<object|null>, rrsetsOf: (name: string) => Promise<object[]>, apply: (mutation: object) => Promise<object>, privateRanges?: () => Promise<unknown> }} deps -
 *   the store accessors, wired to `self.host.records.*` by the leaf, and the reader of the `privateRanges` setting
 * @returns {Promise<{ zone: string, mode: string, dryRun: boolean, fileSerial: number|null, plan: { zone: "create"|"update"|"noop", create: number, update: number, remove: number, unchanged: number, sourced: number }, warnings: Array<{ code: string, owner?: string, type?: number, line?: number, message: string }>, check?: object }>}
 *   the import's result; `check` rides only a dryRun
 * @throws {import("./errors.mjs").ZoneError} the reader's BAD_PRESENTATION, the import refusals (the codes
 *   errors.mjs names), or whatever a store fault raises — the leaf converts the ZoneErrors to answers
 */
export async function importZoneFile(text, options = {}, deps) {
	const mode = options.mode ?? "create";
	const dryRun = options.dryRun === true;
	const parsed = parseZoneFile(text, { lines: true });
	const zoneName = parsed.zone.name;
	const zoneKey = foldKey(zoneName);
	const fileSerial = Number.isInteger(parsed.zone.soa?.serial) ? parsed.zone.soa.serial : null;

	// The name option must fold to the file's origin. A name the codec refuses cannot fold to anything — the mismatch.
	if (typeof options.name === "string" && options.name.length > 0) {
		let given = null;
		try {
			given = foldKey(options.name);
		} catch (err) {
			// Only a name-parse failure is an unreadable option name — the mismatch it is. Anything else propagates.
			if (!isNameParseFailure(err)) throw err;
			given = null;
		}
		if (given !== zoneKey) {
			refuse(ZoneErrorCode.IMPORT_NAME_MISMATCH, `the import's name is "${options.name}", but the file's zone is "${zoneName}"`, { zone: zoneName, field: "name" });
		}
	}

	// The merge first (R3), then the cap (R2) — the cap is about the merged file, before anything is read or written.
	const { merged, warnings, lineOf } = mergeRrsets(parsed.rrsets, parsed.lines ?? []);
	if (merged.length > IMPORT_RRSET_CAP) {
		refuse(
			ZoneErrorCode.IMPORT_TOO_LARGE,
			`the file carries ${merged.length} rrsets; the import cap is ${IMPORT_RRSET_CAP} until digby#58 lifts it`,
			{ zone: zoneName, field: "text" }
		);
	}
	// THE STORED FORM (digby#61): the store holds each rrset's records as canonical presentation strings, so the
	// reader's parsed values become them here — through the same normalize the validate leaf applies (normalizeValue,
	// never a second formatter), so the diff's compare and the writes work on exactly the strings the store carries.
	// The zone value's soa stays parsed: it is a value with names and numbers, no bytes. Below the cap (R2) — a file
	// past the cap is refused before any per-record work.
	for (const rrset of merged) {
		// A master file writes a DNAME (39) in the generic form only, and normalizeValue takes no parsed DNAME but
		// { data }: the reader's value goes back to that text first, or an exported DNAME could not be imported again.
		if (rrset.type === 39) rrset.records = rrset.records.map((value) => formatRdata(rrset.type, value));
		rrset.records = rrset.records.map((value) => normalizeValue(rrset.type, value, { zone: zoneName, owner: rrset.name }));
	}

	const current = await deps.zoneOf(zoneName);
	if (mode === "create" && current) {
		refuse(ZoneErrorCode.ZONE_EXISTS, `zone "${zoneName}" is already stored — the replace mode updates it`, { zone: zoneName, field: "name" });
	}
	if (mode === "replace" && !current) {
		refuse(ZoneErrorCode.ZONE_NOT_FOUND, `no zone "${zoneName}" is stored`, { zone: zoneName, field: "name" });
	}

	const zoneValue = { name: zoneName, kind: "primary", soa: parsed.zone.soa, defaultTtl: parsed.zone.defaultTtl };
	const storedRows = mode === "replace" ? await deps.rrsetsOf(zoneName) : [];
	const diff =
		mode === "replace"
			? diffReplace(current, storedRows, merged, zoneValue)
			: { plan: { zone: "create", create: merged.length, update: 0, remove: 0, unchanged: 0, sourced: 0 }, removes: [], updates: [], creates: merged, zoneFields: {} };

	// THE PRE-CHECK (R1): the final merged state, checked before any write. A dryRun stops here — the plan and the
	// check are the answer, and nothing was written.
	const state = finalState(mode, current, diff, storedRows, zoneValue, zoneName);
	// The records that are in the zone by their `owner` alone: set aside now, though their values are fine (CLDMV/digby#120).
	const unread = deps.unreadOf?.() ?? new Map();
	const { check, earlier } = preCheck(current, storedRows, state, unread, await deps.privateRanges?.());
	warnings.push(...asideWarnings(earlier, diff, state, unread));
	if (check.errors.length > 0 && !dryRun) {
		throw importRefused(check, zoneName, lineOf);
	}
	if (dryRun) {
		return { zone: zoneName, mode, dryRun: true, fileSerial, plan: diff.plan, warnings, check };
	}

	// The writes: the zone record first (create or update — a noop replace writes none), then the rrsets in batches of
	// at most IMPORT_BATCH_MAX, removes before updates before creates (R6). One action joins them all.
	if (mode === "create") {
		await write(deps, { recordType: "zone", op: "create", id: UUID.TB().toString(), fields: { name: zoneName, kind: "primary", soa: zoneValue.soa, defaultTtl: zoneValue.defaultTtl } }, { owner: zoneName });
	} else if (diff.plan.zone === "update") {
		await write(deps, { recordType: "zone", op: "update", id: current.id, fields: diff.zoneFields, ifRevision: current.rowVersion, base: { ...(deps.storedOf?.() ?? current) } }, { owner: zoneName });
	}
	const items = [
		...diff.removes.map((row) => ({ op: "delete", id: row.id, owner: row.name, type: row.type })),
		...diff.updates.map(({ row, rrset }) => ({ op: "update", id: row.id, fields: { ttl: rrset.ttl, records: rrset.records, comment: rrset.comment ?? null }, ifRevision: row.rowVersion, base: { ...(deps.storedRow?.(row.id) ?? row) }, owner: rrset.name, type: rrset.type })),
		...diff.creates.map((rrset) => ({ op: "create", id: UUID.TB().toString(), fields: { zone: zoneName, name: rrset.name, type: rrset.type, view: null, ttl: rrset.ttl, records: rrset.records, comment: rrset.comment ?? null, source: "manual" }, owner: rrset.name, type: rrset.type }))
	];
	for (let at = 0; at < items.length; at += IMPORT_BATCH_MAX) {
		const chunk = items.slice(at, at + IMPORT_BATCH_MAX);
		const res = await deps.apply({ recordType: "rrset", op: "batch", items: chunk.map(({ owner, type, ...item }) => item) });
		assertBatch(res, chunk);
	}
	return { zone: zoneName, mode, dryRun: false, fileSerial, plan: diff.plan, warnings };
}

/**
 * The pre-check of the state the import would leave. The zone's own faults come from `checkZone`; so do the warnings
 * and the visibility. The records are judged as a save is (CLDMV/digby#77, `findings`): a record the file has that
 * would be set aside or closed refuses the import, and so does one that is newly set aside. A record that was set
 * aside before and that the file doesn't touch refuses nothing. `checkZone` reports one refusal per name, so a bad
 * record at the apex can hide a fault of the zone there: the compile looks for those too.
 * @param {object|null} current - the stored zone record (replace only)
 * @param {object[]} storedRows - the zone's stored rrset rows (replace only)
 * @param {{ zoneValue: object, rrsets: object[], written: object[] }} state - see {@link finalState}
 * @param {Map<string, unknown>} unread - the stored rows that are damaged, by `id`
 * @param {unknown} privateRanges - the raw setting, for the check's warnings and visibility
 * @returns {{ check: object, earlier: object|null }} the check, and what the compile of the state before found
 */
function preCheck(current, storedRows, state, unread, privateRanges) {
	const found = findings({ ...state.zoneValue, disabled: false }, storedRows, state.rrsets, {
		written: state.written,
		was: current ? zoneValueOf(current) : state.zoneValue,
		parse: () => true,
		complete: true,
		unread,
		lookOf: previewAside
	});
	// A row with no name in the zone is the compile's to judge, not `checkZone`'s.
	const outside = new Set(found.after?.outside ?? []);
	const check = checkZone(
		state.zoneValue,
		state.rrsets.filter((row) => !outside.has(row)),
		{ privateRanges }
	);
	// An error of `checkZone` without an owner is the zone's; the others are records, judged above.
	const errors = check.errors.filter((error) => error.owner === undefined);
	if (found.fault && !errors.some((error) => error.code === found.fault.code)) errors.push(entryOf(found.fault));
	const place = new Map(state.rrsets.map((row, i) => [row, i]));
	for (const { row, error } of [...found.refused].sort((a, b) => place.get(a.row) - place.get(b.row))) {
		errors.push({ ...entryOf(error), owner: outside.has(row) ? row.name : foldKey(row.name), type: row.type });
	}
	// A record the file brings can't be written to a place that a record with an unreadable name still holds (CLDMV/digby#151).
	const holderOf = unreadHolders(storedRows);
	for (const row of state.written) {
		const holder = row.id === undefined ? holderOf(row) : null;
		if (holder) errors.push({ ...entryOf(unreadNameError(state.zoneValue.name, holder, row.name)), owner: foldKey(row.name), type: row.type });
	}
	return { check: { ...check, ok: errors.length === 0, errors }, earlier: current ? found.before() : null };
}

/**
 * The warnings about records that are set aside (CLDMV/digby#77): one for each that stays set aside and that the file
 * doesn't touch, and one for each record the replace removes that is set aside, or closed by one.
 * @param {object|null} earlier - what the compile of the stored state found, null where there is none
 * @param {{ removes: object[] }} diff
 * @param {{ written: object[] }} state
 * @param {Map<string, unknown>} unread - a damaged record the file has stays damaged: the import never writes its `zone`
 * @returns {Array<{ code: string, owner: string, type: number, view: string|null, source: string, message: string }>}
 */
function asideWarnings(earlier, diff, state, unread) {
	const warnings = [];
	const removed = new Set(diff.removes.map((row) => row.id));
	const stated = new Set(state.written.map((row) => row.id).filter((id) => id !== undefined));
	const warn = (code, row, message) =>
		warnings.push({ code, owner: row.name, type: row.type, view: row.view ?? null, source: row.source ?? "manual", message });
	const named = (row) => `"${safeText(row.name)}" ${typeName(row.type)}`;
	for (const entry of earlier?.aside ?? []) {
		const { row } = entry;
		if (removed.has(row.id)) {
			warn(ZoneErrorCode.REMOVES_SET_ASIDE, row, `the import removes ${named(row)}, which is set aside (${entry.code})`);
		} else if (unread.has(row.id)) {
			warn(ZoneErrorCode.SET_ASIDE, row, `${named(row)} is set aside (${entry.code}) and stays so: the import never writes a record's zone`);
		} else if (!stated.has(row.id)) {
			warn(ZoneErrorCode.SET_ASIDE, row, `${named(row)} is set aside (${entry.code}) and the file doesn't change it`);
		}
		for (const { row: closed } of entry.beside ?? []) {
			if (!removed.has(closed.id)) continue;
			warn(
				ZoneErrorCode.REMOVES_SET_ASIDE,
				closed,
				`the import removes ${named(closed)}, which is not served because ${named(row)} is set aside (${entry.code})`
			);
		}
	}
	return warnings;
}

/**
 * Merge the reader's rrsets by folded (name, type) — the reader groups consecutive records only, so non-adjacent
 * records with the same name and type arrive as separate rrsets that would collide on the derived key (the design
 * review's M3). Records concatenate in file order; the first TTL and the first comment win; a differing TTL warns
 * `TTL_MERGED` (R3).
 * @param {object[]} rrsets - the reader's rrset values
 * @param {number[]} lines - the reader's parallel first-line array ({@link IMPORT_RRSET_CAP} refusals name the place)
 * @returns {{ merged: object[], warnings: Array<{ code: string, owner?: string, type?: number, line?: number, message: string }>, lineOf: (owner: string|undefined, type: number|undefined) => number|undefined }}
 */
function mergeRrsets(rrsets, lines) {
	const byKey = new Map();
	const merged = [];
	const warnings = [];
	for (let i = 0; i < rrsets.length; i++) {
		const rrset = rrsets[i];
		const key = `${foldKey(rrset.name)}\u0000${rrset.type}`;
		const first = byKey.get(key);
		if (first === undefined) {
			byKey.set(key, rrset);
			merged.push(rrset);
			continue;
		}
		first.records.push(...rrset.records);
		if ((rrset.ttl ?? null) !== (first.ttl ?? null)) {
			warnings.push({
				code: "TTL_MERGED",
				owner: foldKey(rrset.name),
				type: rrset.type,
				line: lines[merged.indexOf(first)],
				message: `the records of "${rrset.name}" ${typeToString(rrset.type)} carry different TTLs (master file line ${lines[merged.indexOf(first)]}); the first one wins`
			});
		}
	}
	// The line a refusal names: the merged rrset's first line, by its folded owner and type.
	const lineByKey = new Map();
	for (let i = 0; i < merged.length; i++) lineByKey.set(`${foldKey(merged[i].name)}\u0000${merged[i].type}`, lines[i]);
	return { merged, warnings, lineOf: (owner, type) => (owner === undefined || type === undefined ? undefined : lineByKey.get(`${owner}\u0000${type}`)) };
}

/**
 * The replace diff (R6): the file's merged rrsets against the zone's stored rows, matched by the derived unique key.
 * Removes (a stored manual view-null row absent from the file), then updates (ttl/records/comment differ — an update
 * names only those three), then creates. A stored SOURCED view-null rrset the file equals is skipped and counted
 * `sourced` — never a manual override (R5). View-tagged and sourced rows are never removed or updated.
 * @param {object} current - the stored zone record
 * @param {object[]} storedRows - the zone's stored rrset rows
 * @param {object[]} merged - the file's merged rrsets
 * @param {object} zoneValue - the parsed zone value (the soa as parsed, serial included)
 * @returns {{ plan: object, removes: object[], updates: Array<{ row: object, rrset: object }>, creates: object[], zoneFields: object, stated: Set<string> }}
 *   `stated` are the ids of the stored rows the file has: changed, unchanged, and those it repeats from another source
 */
function diffReplace(current, storedRows, merged, zoneValue) {
	const plan = { zone: "noop", create: 0, update: 0, remove: 0, unchanged: 0, sourced: 0 };
	const removes = [];
	const updates = [];
	const creates = [];
	const byKey = new Map();
	for (const row of storedRows) {
		const key = keyOfRow(row);
		if (key !== null) byKey.set(key, row);
	}
	const touched = new Set();
	const stated = new Set();
	for (const rrset of merged) {
		const key = rrsetKeyOf({ zone: rrset.zone, name: rrset.name, type: rrset.type, view: null, source: "manual" });
		touched.add(key);
		const row = byKey.get(key);
		if (row === undefined) {
			// R5: a file rrset equal (canonically) to a stored SOURCED view-null rrset with the same owner and type is
			// skipped — the file restates what the owning module wrote, and a manual override must not appear.
			const sourced = storedRows.find(
				(other) =>
					(other.source ?? "manual") !== "manual" &&
					(other.view ?? null) === null &&
					keyOfRow(other) !== null &&
					foldKey(other.name) === foldKey(rrset.name) &&
					other.type === rrset.type &&
					rowEqual(other, rrset)
			);
			if (sourced !== undefined) {
				plan.sourced++;
				stated.add(sourced.id);
				continue;
			}
			creates.push(rrset);
			plan.create++;
			continue;
		}
		stated.add(row.id);
		if (rowEqual(row, rrset)) {
			plan.unchanged++;
			continue;
		}
		updates.push({ row, rrset });
		plan.update++;
	}
	for (const row of storedRows) {
		if ((row.source ?? "manual") !== "manual" || (row.view ?? null) !== null) continue; // never touched (the design)
		const key = keyOfRow(row);
		if (key === null || touched.has(key)) continue;
		removes.push(row);
		plan.remove++;
	}
	// The zone fields: the soa compares WITHOUT its serial (R4) and the defaultTtl plainly. The kind, the disabled
	// flag and everything else are never touched — and `views` is gone (CLDMV/digby#64): there is no view list to
	// write, on the zone value or in the import options.
	const zoneFields = {};
	if (!soaEqual(current.soa, zoneValue.soa)) zoneFields.soa = zoneValue.soa;
	if ((current.defaultTtl ?? null) !== (zoneValue.defaultTtl ?? null)) zoneFields.defaultTtl = zoneValue.defaultTtl;
	plan.zone = Object.keys(zoneFields).length > 0 ? "update" : "noop";
	return { plan, removes, updates, creates, zoneFields, stated };
}

/**
 * The final merged state the pre-check runs over (R1): the zone value with the diff's zone fields applied, every
 * surviving stored row as a value with its update applied, and the creates. A stored row keeps its `id` (by it the row
 * is the same one before and after); a new one has none. `written` are the rows the file has.
 * @param {string} mode - "create" or "replace"
 * @param {object|null} current - the stored zone record (replace only)
 * @param {{ removes: object[], updates: Array<{ row: object, rrset: object }>, creates: object[], zoneFields: object }} diff
 * @param {object[]} storedRows - the zone's stored rrset rows (replace only)
 * @param {object} zoneValue - the parsed zone value (create)
 * @param {string} zoneName - the zone's name as the file states it
 * @returns {{ zoneValue: object, rrsets: object[], written: object[] }}
 */
function finalState(mode, current, diff, storedRows, zoneValue, zoneName) {
	if (mode !== "replace") {
		const rrsets = diff.creates.map((rrset) => ({ ...rrset, zone: zoneName }));
		return { zoneValue, rrsets, written: rrsets };
	}
	const updatedById = new Map(diff.updates.map(({ row, rrset }) => [row.id, rrset]));
	const removedIds = new Set(diff.removes.map((row) => row.id));
	const rrsets = [];
	const written = [];
	for (const row of storedRows) {
		if (removedIds.has(row.id)) continue;
		const update = updatedById.get(row.id);
		const value = { ...rrsetValueOf(row), id: row.id, ...(update ? { ttl: update.ttl, records: update.records, comment: update.comment ?? null } : {}) };
		rrsets.push(value);
		if (diff.stated.has(row.id)) written.push(value);
	}
	for (const rrset of diff.creates) {
		const value = { zone: zoneName, name: rrset.name, type: rrset.type, view: null, ttl: rrset.ttl, records: rrset.records, comment: rrset.comment ?? null, source: "manual" };
		rrsets.push(value);
		written.push(value);
	}
	return { zoneValue: { ...zoneValueOf(current), ...diff.zoneFields }, rrsets, written };
}

/**
 * The derived unique key of a stored row, or null when the row's names do not parse — such a row matches nothing and
 * is never touched by the diff.
 * @param {object} row
 * @returns {string|null}
 */
function keyOfRow(row) {
	return storedKey(row?.zone) === null || storedKey(row?.name) === null ? null : rrsetKeyOf(row);
}

/**
 * Does the stored row equal the file's rrset? The ttl and the comment plainly; the records as the canonical
 * presentation strings both sides now are (digby#61 — the stored form, and the merged file's, converted through the
 * same normalize) — the sorted strings' plain equality (R6).
 * @param {object} row - the stored row
 * @param {object} rrset - the file's merged rrset
 * @returns {boolean}
 */
function rowEqual(row, rrset) {
	if ((row.ttl ?? null) !== (rrset.ttl ?? null)) return false;
	if ((row.comment ?? null) !== (rrset.comment ?? null)) return false;
	const a = sortedRecords(row.records);
	const b = sortedRecords(rrset.records);
	return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** One rrset's records as a sorted copy — both sides are already canonical strings (digby#61). */
function sortedRecords(records) {
	return (Array.isArray(records) ? records : []).slice().sort();
}

/**
 * Does the stored soa equal the parsed one, WITHOUT the serial (R4)? The names compare folded, the timers plainly.
 * @param {object|null} a - the stored soa
 * @param {object|null} b - the parsed soa
 * @returns {boolean}
 */
function soaEqual(a, b) {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (foldKey(a.mname) !== foldKey(b.mname) || foldKey(a.rname) !== foldKey(b.rname)) return false;
	for (const key of ["refresh", "retry", "expire", "minimum"]) if (a[key] !== b[key]) return false;
	return true;
}

/**
 * One write, gated (R1): an answer from the store is the write's "no" — wrapped `IMPORT_REFUSED` with the item's
 * owner and type; a store fault is not an answer and propagates. The result must land.
 * @param {{ apply: (mutation: object) => Promise<object> }} deps
 * @param {object} mutation - the record mutation
 * @param {{ owner: string, type?: number }} item - the item the refusal names
 * @returns {Promise<void>}
 */
async function write(deps, mutation, item) {
	let res;
	try {
		res = await deps.apply(mutation);
	} catch (err) {
		if (!isAnswer(err)) throw err;
		throw refusedWrite(item, err);
	}
	if (!res || !LANDED.has(res.status)) throw refusedWrite(item, null, res);
}

/**
 * Assert a batch's result item for item (R1): the batch status must be `applied` with one result per item, and every
 * item's status must have landed. Anything else refuses with THAT item's owner and type.
 * @param {object|null} res - the batch's apply outcome (`{ status, results }`)
 * @param {Array<{ owner: string, type?: number }>} chunk - the batch's items, in order
 * @returns {void}
 */
function assertBatch(res, chunk) {
	if (!res || res.status !== "applied" || !Array.isArray(res.results) || res.results.length !== chunk.length) {
		throw refusedWrite(chunk[0], null, res);
	}
	for (let i = 0; i < chunk.length; i++) {
		if (!LANDED.has(res.results[i]?.status)) throw refusedWrite(chunk[i], null, res.results[i]);
	}
}

/**
 * The `IMPORT_REFUSED` a write earns: the item's owner and type in the context (the answer's fields, via toIoAnswer),
 * the store's own refusal underneath as `cause` when there was one.
 * @param {{ owner: string, type?: number }} item
 * @param {unknown} [cause] - the answer the store threw
 * @param {object} [res] - the apply outcome that did not land
 * @returns {ZoneError}
 */
function refusedWrite(item, cause, res) {
	const named = `${item.owner}${item.type === undefined ? "" : ` ${typeToString(item.type)}`}`;
	const message = cause
		? `the write for "${named}" was refused: ${cause.message}`
		: `the write for "${named}" did not land (status ${JSON.stringify(res?.status ?? null)})`;
	return new ZoneError(ZoneErrorCode.IMPORT_REFUSED, message, { owner: item.owner, ...(item.type === undefined ? {} : { type: item.type }), cause });
}

/**
 * The `IMPORT_REFUSED` the pre-check earns (R1): the first check error's owner, type and line in the message and the
 * context (the answer's fields carry the rule — the error's own code — beside them), and the count of the errors in
 * the message.
 * @param {{ errors: Array<{ code: string, owner?: string, type?: number, message: string }> }} check - the check result
 * @param {string} zoneName - the zone's name
 * @param {(owner: string|undefined, type: number|undefined) => number|undefined} lineOf - the merged rrsets' first lines
 * @returns {ZoneError}
 */
function importRefused(check, zoneName, lineOf) {
	const first = check.errors[0];
	// A zone-level refusal (the apex NS, a malformed zone value) names no rrset — its owner is the zone apex, so the
	// answer's fields still name where the refusal came from (the review's note 3).
	const owner = first.owner === undefined ? zoneName : first.owner;
	const line = lineOf(owner, first.type);
	const where = [
		`"${owner}"`,
		first.type === undefined ? null : typeToString(first.type),
		line === undefined ? null : `master file line ${line}`
	]
		.filter(Boolean)
		.join(" ");
	const problems = `${check.errors.length} problem${check.errors.length === 1 ? "" : "s"}`;
	return new ZoneError(
		ZoneErrorCode.IMPORT_REFUSED,
		`the import carries ${problems}; the first is ${first.code} at ${where}: ${first.message}`,
		{
			zone: zoneName,
			owner,
			...(first.type === undefined ? {} : { type: first.type }),
			...(line === undefined ? {} : { line }),
			rule: first.code
		}
	);
}
