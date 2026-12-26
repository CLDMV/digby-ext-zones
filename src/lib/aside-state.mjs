/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/aside-state.mjs
 *	@Date: 2026-12-23T21:57:51-08:00 (1798091871)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T21:57:51-08:00 (1798091871)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview What the persisted compile pass knows about set-aside records (CLDMV/digby#77): per stored zone its
 * `id`, whether the last pass could check it, whether it is switched off, and its rows; for all zones whether a full
 * pass has run (`ready`), whether the regular pass is failing, and a `version` that goes up when something a page shows
 * changes. Shared lib state, emptied together with the snapshots. It holds only what is committed: the pass collects a
 * record and writes it here when its saves are (src/lib/compile-run.mjs).
 */

import { foldKey, zoneKeyOfRow, storedKey } from "./compiler.mjs";
import { typeToString } from "./codec.mjs";
import { ZoneErrorCode } from "./errors.mjs";

/** folded zone name → `{ id, name, checked, disabled, held, rows }` */
const zones = new Map();
/**
 * What is in no zone because a name can't be read (CLDMV/digby#120): stored zones, and records by their `zone`; and the
 * damaged records of a zone that isn't stored (`stray`, with that zone in `under`), which no pass deletes. Each is
 * `{ id, what, stored, owner, type, view, source }`; `stored` is the value that can't be read, as it is stored. A zone has a
 * `state`: `kept` (it stands under its key), `spare` (another stored zone has its key) or `out` (no readable key either).
 */
let lost = { zones: [], records: [] };
let ready = false;
let failing = false;
let version = 0;

/** The most rows a log line names. */
const LOGGED = 10;
/** The most code points of one stored value in a log line or an export comment. */
const SHOWN = 300;

/**
 * Can JSON write this value? A bigint and a cycle can't be written.
 * @param {unknown} value
 * @param {Set<object>} [above]
 * @returns {boolean}
 */
function writable(value, above = new Set()) {
	if (typeof value === "bigint") return false;
	if (value === null || typeof value !== "object") return true;
	if (above.has(value)) return false;
	above.add(value);
	const all = Object.values(value).every((inner) => writable(inner, above));
	above.delete(value);
	return all;
}

/**
 * A stored value made safe to show. A string stays, anything else is written as JSON (`""` when JSON can't write it);
 * it is cut at `limit` code points, and then `\` becomes `\\` and everything outside printable ASCII `\u{…}`. A value
 * that was cut ends in "... (cut)". So a value can't turn the text around, start a line, or pass for an escaped one, and
 * no escape is cut in half.
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string}
 */
export function safeText(value, limit = SHOWN) {
	const text = typeof value === "string" ? value : writable(value) ? (JSON.stringify(value) ?? "") : "";
	const points = Array.from(text);
	const cut = points.length > limit;
	const kept = cut ? points.slice(0, limit).join("") : text;
	const safe = kept.replaceAll("\\", "\\\\").replace(/[^\x20-\x7e]/gu, (character) => `\\u{${character.codePointAt(0).toString(16)}}`);
	return cut ? `${safe}... (cut)` : safe;
}

/**
 * A stored type, for a reader: its mnemonic when it is a type number, else the value itself, made safe.
 * @param {unknown} type
 * @param {number} [limit] - as in {@link safeText}
 * @returns {string}
 */
export function typeName(type, limit = SHOWN) {
	return Number.isInteger(type) && type >= 0 && type <= 0xffff ? typeToString(type) : safeText(type, limit);
}

/** What a page shows of the whole state. */
function shown() {
	const list = [...zones].sort(([a], [b]) => (a < b ? -1 : 1));
	return JSON.stringify([
		ready,
		failing,
		list.filter(([, zone]) => !zone.checked).map(([key]) => key),
		list
			.filter(([, zone]) => zone.rows.length > 0)
			.map(([key, zone]) => [
				key,
				zone.held,
				zone.disabled,
				zone.rows.map((row) => [row.id, row.owner, row.type, row.view, row.source, row.code, row.message, row.where])
			]),
		lostEntries().map((entry) => [entry.id, entry.what, safeText(entry.stored), entry.state, entry.disabled, entry.differs, entry.owner, entry.type, entry.view, entry.source])
	]);
}

/** The other zones that stored names say, against their keys: each of those names has a mark too. */
export function namesElsewhere() {
	return lost.zones.filter((entry) => entry.differs).map((entry) => storedKey(entry.stored));
}

/** Does a stored zone with neither a readable name nor key keep the pass from deleting left-overs? As the last saved pass found. */
export function sweepStopped() {
	return lost.zones.some((entry) => entry.state === "out");
}

/** The zones that aren't stored and that listed records belong to. */
export function strayZones() {
	return new Set(lost.records.filter((entry) => entry.what === "stray").map((entry) => entry.under));
}

/** Everything that is in no zone, sorted by `id`. */
function lostEntries() {
	return [...lost.zones, ...lost.records].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
}

/** A stored zone or record whose name, or whose zone, can't be read. */
function lostEntry(what, row, stored, state = null, zone = null) {
	const record = what !== "zone";
	return {
		id: row.id,
		what,
		state,
		// The name a kept zone stands under, or the zone that isn't stored.
		under: state === "kept" ? zoneKeyOfRow(row) : zone,
		// A zone's name can be readable and still say another zone than its key.
		differs: !record && storedKey(stored) !== null,
		disabled: !record && row.disabled === true,
		stored,
		owner: record ? row.name : null,
		type: record ? row.type : null,
		view: record ? (row.view ?? null) : null,
		source: record ? (row.source ?? null) : null
	};
}

/** An entry in the shape of a set-aside row, without its `zone`. */
function lostRow({ id, what, state, under, differs, disabled, owner, type, view, source }) {
	const zone = what === "zone";
	return {
		id,
		lost: what,
		...(state === null ? {} : { state, under, differs }),
		disabled,
		held: false,
		owner,
		type,
		view,
		source,
		code: ZoneErrorCode.BAD_ZONE,
		field: zone ? "name" : "zone",
		message: zone ? (differs ? "the zone's name says another zone than its key" : "the zone's name can't be read as a name") : what === "stray" ? `the zone "${under}" it belongs to isn't stored` : "the zone this record names can't be read as a name",
		where: []
	};
}

/**
 * Take over what a pass found outside every zone. All stored zones are read by every pass; the records only by a pass that
 * reads them all, so a pass by zone only drops those it has seen in a zone again.
 * @returns {string[]} the lines to log
 */
function writeLost({ zones: zoneRows, records, strays, seen }) {
	const before = new Set(lostEntries().map((entry) => entry.id));
	const blind = sweepStopped();
	lost = {
		zones: zoneRows.map(({ row, state }) => lostEntry("zone", row, row.name, state)),
		records: [
			...(records === null ? lost.records.filter((entry) => !seen.has(entry.id)) : records.map((row) => lostEntry("record", row, row.zone))),
			...strays.map(({ row, zone }) => lostEntry("stray", row, row.zone, null, zone))
		]
	};
	const added = lostEntries().filter((entry) => !before.has(entry.id));
	const lines = added.slice(0, LOGGED).map((entry) => {
		const value = `"${safeText(entry.stored)}"`;
		const wrong = entry.differs ? "says another zone than its key" : "can't be read";
		if (entry.what === "stray") return `record "${safeText(entry.owner)}" ${typeName(entry.type)} is left out: the zone "${entry.under}" it belongs to isn't stored`;
		if (entry.what === "record") return `record "${safeText(entry.owner)}" ${typeName(entry.type)} is set aside: its zone ${value} can't be read`;
		if (entry.state === "kept") return `the stored name ${value} of zone "${entry.under}" ${wrong}: the zone isn't compiled until it is repaired`;
		if (entry.state === "spare") return `a stored zone is left out: its name ${value} ${wrong}, and another stored zone has its key`;
		return `a stored zone is left out: its name ${value} can't be read`;
	});
	if (added.length > LOGGED) lines.push(`and ${added.length - LOGGED} more are left out because a name can't be read`);
	if (!blind && lost.zones.some((entry) => entry.state === "out"))
		lines.push("no left-over record of a removed zone is deleted while a stored zone's name can't be read");
	return lines;
}

/** Change the state by `change`, and count a version when a page would show something else. */
function counted(change) {
	const before = shown();
	change();
	if (shown() !== before) version++;
}

/** Which records are set aside, as far as the log is concerned. */
function signature(rows) {
	return JSON.stringify(rows.map((row) => [row.id, row.code]));
}

/** The log line for a zone whose list of set-aside records changed. */
function line(name, rows) {
	const zone = `zone "${safeText(name)}"`;
	if (rows.length === 0) return `${zone}: no record is set aside any more`;
	const named = rows.slice(0, LOGGED).map((row) => `"${safeText(row.owner)}" ${typeName(row.type)}, ${safeText(row.message)}`);
	const more = rows.length - named.length;
	return `${zone}: ${rows.length} record${rows.length === 1 ? " is" : "s are"} set aside: ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

/**
 * Write what one pass found. What is compared (the version, a changed list) is compared here, when it is written.
 * @param {object} record
 * @param {Array<{ name: string, id: string, disabled: boolean, held: boolean, rows: object[]|null }>} record.zones - the
 *   zones the pass had a turn for; `held` when devices outside get an error for the whole zone because of a set-aside
 *   record; `rows` null when it could not check the zone, whose rows and `held` from before then stay
 * @param {{ only: Set<string>|null, stored: Set<string> }} record.gone - folded names: the zones the pass covered
 *   (null: all) and those still stored; a covered one that isn't stored goes
 * @param {boolean} record.ready - a full pass
 * @param {boolean} record.served - a regular pass, which ends `failing`
 * @param {{ zones: object[], records: object[]|null, strays: object[], seen: Set<string> }} [record.lost] - the stored zones whose name can't
 *   be read; the records whose zone can't be, null when the pass read by zone, and then the ids of the records it
 *   read; and the damaged ones it read of zones that aren't stored
 * @param {(message: string) => void} log
 * @returns {void}
 */
export function writeAside(record, log) {
	const lines = [];
	counted(() => {
		for (const { name, id, disabled, held, rows } of record.zones) {
			const key = foldKey(name);
			let kept = zones.get(key);
			// Another id under the same name is another zone.
			if (!kept || kept.id !== id) kept = { id, name, checked: false, disabled, held: false, rows: [] };
			if (rows && signature(rows) !== signature(kept.rows)) lines.push(line(name, rows));
			// A switched-off zone is held for nobody.
			const still = rows ? held : kept.held && !disabled;
			zones.set(key, Object.freeze({ id, name, checked: rows !== null, disabled, held: still, rows: rows ?? kept.rows }));
		}
		const { only, stored } = record.gone;
		for (const key of zones.keys()) if ((!only || only.has(key)) && !stored.has(key)) zones.delete(key);
		if (record.ready) ready = true;
		if (record.served) failing = false;
		if (record.lost) lines.push(...writeLost(record.lost));
	});
	for (const message of lines) log(message);
}

/**
 * The regular pass was rejected or rolled back.
 * @returns {void}
 */
export function setFailing() {
	counted(() => {
		failing = true;
	});
}

/**
 * Forget everything, with the snapshots.
 * @returns {void}
 */
export function clearAside() {
	counted(() => {
		zones.clear();
		lost = { zones: [], records: [] };
		ready = false;
		failing = false;
	});
}

/**
 * @returns {{ ready: boolean, failing: boolean, version: number, unchecked: string[] }} `unchecked` holds folded names
 */
export function asideStatus() {
	return { ready, failing, version, unchecked: [...zones].filter(([, zone]) => !zone.checked).map(([key]) => key) };
}

/**
 * All that a page shows, as stored: the flags, the names of the zones that couldn't be checked and of those held for
 * devices outside, and the rows of all zones, each with its `zone` and whether that zone is switched off or held. After
 * them comes what is in no zone, with `lost` (`zone`, `record` or `stray`) and the unreadable stored value as its `zone`.
 * @returns {{ ready: boolean, failing: boolean, unchecked: string[], held: string[], rows: object[] }}
 */
export function asideAll() {
	const list = [...zones].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, zone]) => zone);
	return {
		ready,
		failing,
		unchecked: list.filter((zone) => !zone.checked).map((zone) => zone.name),
		held: list.filter((zone) => zone.held).map((zone) => zone.name),
		rows: [
			...list.flatMap((zone) => zone.rows.map((row) => ({ ...row, zone: zone.name, disabled: zone.disabled, held: zone.held }))),
			...lostEntries().map((entry) => ({ ...lostRow(entry), zone: entry.stored }))
		]
	};
}

/**
 * The kept rows, each with its `zone`, sorted by zone and `id`. Without `name`, what is in no zone follows, with
 * `zone: null`, `lost` and `stored`, the value that can't be read, made safe to show.
 * @param {string} [name] - one zone, in any spelling; without it all zones. A zone that isn't kept has none.
 * @returns {object[]}
 */
export function asideRows(name) {
	const keys = name === undefined ? [...zones.keys()].sort() : typeof name === "string" && name ? [foldKey(name)] : [];
	const rows = keys.flatMap((key) => (zones.get(key)?.rows ?? []).map((row) => ({ ...row, zone: zones.get(key).name })));
	if (name !== undefined) return rows;
	return [...rows, ...lostEntries().map((entry) => ({ ...lostRow(entry), zone: null, stored: safeText(entry.stored) }))];
}

/**
 * How many records of this zone are set aside. 0 for a zone made again under its name since the last pass.
 * @param {string} name
 * @param {string} id
 * @returns {number}
 */
export function asideCount(name, id) {
	const kept = zones.get(foldKey(name));
	return kept && kept.id === id ? kept.rows.length : 0;
}
