/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/state.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:49-08:00 (1797808189)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The compiled snapshots' in-memory state: what the persisted compile pass produces per zone, keyed by
 * the zone's name in the codec's canonical folded form. Lib state is SHARED module state (slothlet composes leaves per
 * instance; `src/lib/` is imported once per process), so the root leaf's `activate()` clears it — a fresh host starts
 * with no snapshots and the first compile builds them from the store. The snapshot is what a consumer (the server's
 * authoritative lookup, later) reads; the durable part of the compile is the zone record's `serial` field, which the
 * compile pass writes back (the plan's §6.4: `serial` is server-written).
 */

import { foldKey, readRecordRows, zoneKeyOfRecord } from "./compiler.mjs";
import { clearAside } from "./aside-state.mjs";

/** zone name (folded) → the frozen compiled snapshot of its last successful compile. */
const snapshots = new Map();
/** zone name (folded) → what the snapshot was compiled under: `{ id, kind, visibility, privateAddresses, views, ranges }`. */
const metas = new Map();
/** zone name (folded) → `{ hidden, disabled }`: stored zones that have no usable snapshot (CLDMV/digby#13, section 4.6). */
const failedMarks = new Map();
/** So many missing records are read one by one; when more are missing, all records are read once instead. */
const SINGLE_READS = 100;
/** A zone record's id → the key it last stood under. */
const stood = new Map();
/** A zone's folded key → the ids of the records the last pass that read it found in it. */
const members = new Map();
/** zone name (folded) → `{ since, code, message, lan }`: zones that serve an older version than the store holds. */
const olderMarks = new Map();
/** The counter the push reads: it goes up with every change to a snapshot or a mark. */
let counter = 0;
/** number → `{ number, zone, everyone, since, committed, settled }`: the holds placed by this activation (section 4.7). */
const holds = new Map();
/** The last hold number given out. It never goes back: a number is new for every attempt, within an activation and beyond. */
let lastHold = 0;
/** The epoch of this activation, and whether a full pass has finished in it. */
let currentEpoch = 0;
let finished = false;

/**
 * Whether two marks say the same thing.
 * @param {object|null|undefined} a
 * @param {object|null|undefined} b
 * @returns {boolean}
 */
function same(a, b) {
	if (a == null || b == null) return a == null && b == null;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * Set or clear one mark in a map. Nothing changes, and the counter stays, when the mark is the same as it was.
 * @param {Map<string, object>} map
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @param {object|null} value - the new mark, or null to clear it
 * @returns {void}
 */
function put(map, name, value) {
	const key = foldKey(name);
	if (value == null) {
		if (map.delete(key)) counter++;
		return;
	}
	if (same(map.get(key), value)) return;
	map.set(key, Object.freeze({ ...value }));
	counter++;
}

/**
 * The last compiled snapshot of a zone, or null when it never compiled on this host.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @returns {object|null}
 */
export function snapshotOf(name) {
	return snapshots.get(foldKey(name)) ?? null;
}

/**
 * What the zone's snapshot was compiled under, or null.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @returns {{ id: string, kind: string, visibility: string, privateAddresses: string, views: string|string[]|null, ranges: string }|null}
 */
export function metaOf(name) {
	return metas.get(foldKey(name)) ?? null;
}

/**
 * Record a zone's freshly compiled snapshot.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @param {object} snapshot - the frozen compiled snapshot
 * @param {object} [meta] - what it was compiled under (see {@link metaOf})
 * @returns {void}
 */
export function setSnapshot(name, snapshot, meta) {
	const key = foldKey(name);
	snapshots.set(key, snapshot);
	if (meta) metas.set(key, Object.freeze({ ...meta }));
	else metas.delete(key);
	counter++;
}

/**
 * The folded keys of every snapshot held — the deleted-zone sweep's inventory (the r2 review's S7): the compile pass
 * drops the snapshot of a zone that is no longer stored.
 * @returns {string[]}
 */
export function snapshotNames() {
	return [...snapshots.keys()];
}

/**
 * Drop one zone's snapshot (its name in any spelling; folded internally) — the compile pass runs it for a zone whose
 * record was tombstoned, so a deleted zone stops holding a snapshot that would never refresh again.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @returns {void}
 */
export function dropSnapshot(name) {
	const key = foldKey(name);
	metas.delete(key);
	if (snapshots.delete(key)) counter++;
}

/**
 * Drop every snapshot and mark, and start a new epoch — the root leaf's `activate()` runs it, so a composed host never
 * sees a previous host's state (lib state carries over between sequential hosts in one process; the test harness
 * documents the limit). A pass that began in an earlier epoch can no longer finish this one.
 * @returns {void}
 */
export function clearSnapshots() {
	snapshots.clear();
	metas.clear();
	failedMarks.clear();
	stood.clear();
	members.clear();
	olderMarks.clear();
	holds.clear();
	// What is known about set-aside records goes with the snapshots it came from.
	clearAside();
	currentEpoch++;
	finished = false;
	counter++;
}

/**
 * How many times a snapshot or a mark has changed. The push compares it with the value of its last accepted push.
 * @returns {number}
 */
export function changes() {
	return counter;
}

/**
 * The stored zones that have no usable snapshot: folded name → `{ hidden, disabled }`.
 * @returns {Map<string, { hidden: boolean, disabled: boolean }>}
 */
export function failures() {
	return new Map(failedMarks);
}

/** Keep the ids of the records a pass found in the zone `key`. */
export function remember(key, ids) {
	members.set(key, ids);
}

/**
 * The stored rrset records of one zone, read as `readRecordRows` does (CLDMV/digby#120). A read by `zone` misses a record
 * whose `zone` can no longer be read, so a record the zone had before and the read doesn't give is read by its id. After
 * thousands of records were deleted that would be a read for each of them inside one action, which has 15 seconds.
 * @param {string} key - the zone's folded name
 * @param {{ find: Function, get?: Function, query?: Function }} records - the keyed reads, and the read of all records
 * @returns {Promise<ReturnType<typeof readRecordRows>>}
 */
export async function recordsOfZone(key, records) {
	const rows = [...((await records.find("rrset", { zone: key })) ?? [])];
	const had = members.get(key);
	if (had && typeof records.get === "function") {
		const found = new Set(rows.map((row) => row.id));
		const ids = had.filter((id) => !found.has(id));
		const all = ids.length > SINGLE_READS && typeof records.query === "function";
		const missing = all ? await records.query("rrset") : await Promise.all(ids.map((id) => records.get("rrset", id)));
		// A read by id may answer with the record the asked one became, which the read by zone can already have given.
		for (const row of missing) {
			if (!row || row.deletedAt != null || found.has(row.id) || zoneKeyOfRecord(row) !== key) continue;
			found.add(row.id);
			rows.push(row);
		}
	}
	// A read by zone also gives a record whose `owner` names another zone; it belongs there.
	const read = readRecordRows(rows);
	return { ...read, readable: read.readable.filter((row) => row.zone === key) };
}

/**
 * Keep the key a zone record stands under, for the day neither its name nor its key can be read (CLDMV/digby#120).
 * @param {string} id
 * @param {string} key
 * @returns {void}
 */
export function stand(id, key) {
	stood.set(id, key);
}

/** The key the zone record `id` last stood under, or null. */
export function stoodAs(id) {
	return stood.get(id) ?? null;
}

/**
 * Mark a zone as failed, or clear the mark with null.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @param {{ hidden: boolean, disabled: boolean }|null} mark
 * @returns {void}
 */
export function setFailed(name, mark) {
	put(failedMarks, name, mark);
}

/**
 * Keep the failed and older marks of these names and drop all the others. A full pass calls it with the names of every
 * stored zone.
 * @param {Iterable<string>} names - folded names
 * @returns {void}
 */
export function keepFailed(names) {
	const keep = new Set(names);
	for (const map of [failedMarks, olderMarks]) {
		for (const key of [...map.keys()]) {
			if (!keep.has(key)) {
				map.delete(key);
				counter++;
			}
		}
	}
}

/**
 * The zones that serve an older version: folded name → `{ since, code, message, lan }`.
 * @returns {Map<string, { since: string, code: string|null, message: string, lan: boolean }>}
 */
export function older() {
	return new Map(olderMarks);
}

/**
 * Mark a zone as serving an older version, or clear the mark with null.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @param {{ since: string, code: string|null, message: string, lan: boolean }|null} reason
 * @returns {void}
 */
export function setOlder(name, reason) {
	put(olderMarks, name, reason);
}

/**
 * The epoch of this activation. `clearSnapshots()` starts a new one.
 * @returns {number}
 */
export function epoch() {
	return currentEpoch;
}

/**
 * A full pass of this epoch has finished. A pass from an earlier epoch is ignored.
 * @param {number} of - the epoch the pass began in
 * @returns {void}
 */
export function finish(of) {
	if (of !== currentEpoch || finished) return;
	finished = true;
	counter++;
}

/**
 * Whether a full pass has finished in this activation.
 * @returns {boolean}
 */
export function complete() {
	return finished;
}

/**
 * The next hold number. A hold's number is new for every attempt (section 4.1), so it is never given out twice.
 * @returns {number}
 */
export function nextHoldNumber() {
	return ++lastHold;
}

/**
 * Note a hold that was asked of the server (section 4.7, step 1): not committed yet, not settled.
 * @param {{ number: number, zone: string, everyone: boolean, since: number }} hold - `zone` folded, `since` on the monotonic clock
 * @returns {void}
 */
export function placeHold({ number, zone, everyone, since }) {
	holds.set(number, { number, zone, everyone, since, committed: false, settled: false });
}

/**
 * Forget a hold: its release went through, or the server refused it.
 * @param {number} number
 * @returns {void}
 */
export function forgetHold(number) {
	holds.delete(number);
}

/**
 * Count a hold as committed (section 4.7, step 5, and the two cases that have no callback to say so).
 * @param {number} number
 * @returns {string|null} the hold's zone (folded), or null when the hold isn't known
 */
export function commitHold(number) {
	const hold = holds.get(number);
	if (hold === undefined) return null;
	hold.committed = true;
	return hold.zone;
}

/**
 * Count the holds that have been neither committed nor released for `limit` milliseconds as committed.
 * @param {number} now - the monotonic clock, in milliseconds
 * @param {number} limit
 * @returns {string[]} the zones (folded) of the holds that now count as committed
 */
export function expireHolds(now, limit) {
	const zones = [];
	for (const hold of holds.values()) {
		if (hold.committed || now - hold.since < limit) continue;
		hold.committed = true;
		zones.push(hold.zone);
	}
	return zones;
}

/**
 * The committed holds no pass has settled: what a pass takes when it starts (section 4.7).
 * @returns {Array<{ number: number, zone: string }>}
 */
export function heldNow() {
	const out = [];
	for (const hold of holds.values()) if (hold.committed && !hold.settled) out.push({ number: hold.number, zone: hold.zone });
	return out;
}

/**
 * Whether a zone has a committed hold that is not settled yet.
 * @param {string} zone - folded
 * @returns {boolean}
 */
export function pendingHold(zone) {
	for (const hold of holds.values()) if (hold.zone === zone && hold.committed && !hold.settled) return true;
	return false;
}

/**
 * Mark holds as settled: a pass compiled their zone (or found it gone) after the commit. The next push names them. A number
 * that isn't a committed hold changes nothing.
 * @param {Iterable<number>} numbers
 * @returns {void}
 */
export function settleHolds(numbers) {
	let changed = false;
	for (const number of numbers) {
		const hold = holds.get(number);
		if (hold === undefined || !hold.committed || hold.settled) continue;
		hold.settled = true;
		changed = true;
	}
	if (changed) counter++;
}

/**
 * The numbers of the settled holds, which the next push names in `settled`.
 * @returns {number[]}
 */
export function settledHolds() {
	const out = [];
	for (const hold of holds.values()) if (hold.settled) out.push(hold.number);
	return out.sort((a, b) => a - b);
}

/**
 * Drop the holds an accepted push named: the server ended them with it.
 * @param {Iterable<number>} numbers
 * @returns {void}
 */
export function acknowledgeHolds(numbers) {
	for (const number of numbers) if (holds.get(number)?.settled === true) holds.delete(number);
}

/**
 * Every hold kept, for tests.
 * @returns {Array<{ number: number, zone: string, everyone: boolean, since: number, committed: boolean, settled: boolean }>}
 */
export function holdsKept() {
	return [...holds.values()].map((hold) => ({ ...hold }));
}
