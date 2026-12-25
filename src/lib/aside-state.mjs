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

import { foldKey } from "./compiler.mjs";
import { typeToString } from "./codec.mjs";

/** folded zone name → `{ id, name, checked, disabled, held, rows }` */
const zones = new Map();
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
			])
	]);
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
 * devices outside, and the rows of all zones, each with its `zone` and whether that zone is switched off or held.
 * @returns {{ ready: boolean, failing: boolean, unchecked: string[], held: string[], rows: object[] }}
 */
export function asideAll() {
	const list = [...zones].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, zone]) => zone);
	return {
		ready,
		failing,
		unchecked: list.filter((zone) => !zone.checked).map((zone) => zone.name),
		held: list.filter((zone) => zone.held).map((zone) => zone.name),
		rows: list.flatMap((zone) => zone.rows.map((row) => ({ ...row, zone: zone.name, disabled: zone.disabled, held: zone.held })))
	};
}

/**
 * The kept rows, each with its `zone`, sorted by zone and `id`.
 * @param {string} [name] - one zone, in any spelling; without it all zones. A zone that isn't kept has none.
 * @returns {object[]}
 */
export function asideRows(name) {
	const keys = name === undefined ? [...zones.keys()].sort() : typeof name === "string" && name ? [foldKey(name)] : [];
	return keys.flatMap((key) => (zones.get(key)?.rows ?? []).map((row) => ({ ...row, zone: zones.get(key).name })));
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
