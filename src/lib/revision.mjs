/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/revision.mjs
 *	@Date: 2026-12-25T13:04:29-08:00 (1798232669)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T13:04:29-08:00 (1798232669)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The one place that answers "may this write go ahead" for a write that says which version of a record it
 * is based on (CLDMV/digby#125): `revision`, the `rowVersion` the caller got with the record. Pure, no `self`: the
 * record leaves read, these functions compare.
 *
 * An entry is what it was only at the same number. A zone's number also rises when the compile writes its serial and
 * fingerprint, so an older number still stands when everything a person can have changed is as it was then.
 */

import { answer } from "@cldmv/rummage/answer";
import { canon } from "./compiler.mjs";
import { COMPILE_FIELDS } from "./records.mjs";

/** The most versions of a zone's history read to judge an older `revision`; further back it does not stand. */
const HISTORY_MAX = 500;

/** The store's own columns of a row: never part of what a person changed. */
const COLUMNS = Object.freeze(["id", "rowVersion", "deletedAt"]);

/**
 * What is in a record, as one text: everything a person can have changed. Without the store's columns, the `$` marks
 * rummage puts on a page's row, a field that is `undefined`, and — for a zone — the fields only the compile writes.
 * The order of keys does not matter.
 * @param {"zone"|"rrset"} type
 * @param {object} row - a flattened record row
 * @returns {string}
 */
export function contentOf(type, row) {
	const content = {};
	for (const [key, value] of Object.entries(row)) {
		if (value === undefined || key.startsWith("$") || COLUMNS.includes(key)) continue;
		if (type === "zone" && COMPILE_FIELDS.includes(key)) continue;
		content[key] = value;
	}
	return canon(content);
}

/**
 * The `revision` a caller gave.
 * @param {unknown} value
 * @param {{ least: number }} range - the lowest number the write accepts
 * @returns {number|null} null when none was given (only `undefined` means that)
 * @throws an `invalid-request` answer (field `revision`) for anything else that is not a whole number from `least`
 */
export function given(value, { least }) {
	if (value === undefined) return null;
	if (!Number.isInteger(value) || value < least) {
		throw answer("invalid-request", `revision is a whole number from ${least}: the rowVersion of the record as you read it`, { field: "revision" });
	}
	return value;
}

/**
 * Refuse a name the call doesn't know: a misspelled `revision` would otherwise write without comparing, and nobody
 * would be told.
 * @param {unknown} options - what the caller gave
 * @param {string[]} known - the names the call knows
 * @returns {void}
 * @throws an `invalid-request` answer, field the unknown name (`revision` when it is no object at all)
 */
export function requireKnown(options, known) {
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw answer("invalid-request", `expected an object with ${known.join(", ")}, got ${String(options)}`, { field: "revision" });
	}
	for (const name of Object.keys(options)) {
		if (!known.includes(name)) throw answer("invalid-request", `"${name}" is not known here, only ${known.join(", ")}`, { field: name });
	}
}

/**
 * How many versions of the record's history {@link stands} needs to tell.
 * @param {"zone"|"rrset"} type
 * @param {object} current - the record as it is now
 * @param {number} revision
 * @returns {number} 0 when the numbers are enough
 */
export function reach(type, current, revision) {
	if (type !== "zone" || revision >= current.rowVersion) return 0;
	const needed = current.rowVersion - revision + 1;
	return needed > HISTORY_MAX ? 0 : needed;
}

/**
 * Is the record still what it was at `revision`. A version that is not in `versions` does not stand.
 * @param {"zone"|"rrset"} type
 * @param {object} current - the record as it is now
 * @param {number} revision
 * @param {Array<{ rowVersion: number|null, record: object }>} [versions] - the history {@link reach} asked for
 * @returns {boolean}
 */
export function stands(type, current, revision, versions = []) {
	if (revision === current.rowVersion) return true;
	if (type !== "zone" || revision > current.rowVersion) return false;
	const was = versions.find((version) => version.rowVersion === revision);
	return was !== undefined && contentOf(type, was.record) === contentOf(type, current);
}

/**
 * The answer a write gets when its record is not the one the caller read.
 * @param {object|null} current - the record as it is now; null when it is no longer there
 * @returns {Error} a `conflict` answer (field `revision`) with `current`
 */
export function changed(current) {
	const err = answer("conflict", "This record has changed since you read it. Nothing was saved.", { field: "revision" });
	return Object.assign(err, { current });
}

/**
 * Refuse with {@link changed} unless the record still {@link stands} at `revision`.
 * @param {"zone"|"rrset"} type
 * @param {object} current - the record as it is now
 * @param {number} revision
 * @param {(type: string, id: string, filter: { limit: number }) => Promise<object[]>} history - reads the record's
 *   history, newest first; called only when the numbers are not enough
 * @returns {Promise<void>}
 */
export async function requireUnchanged(type, current, revision, history) {
	const limit = reach(type, current, revision);
	const versions = limit === 0 ? [] : await history(type, current.id, { limit });
	if (!stands(type, current, revision, versions)) throw changed(current);
}
