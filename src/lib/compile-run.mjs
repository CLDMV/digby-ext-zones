/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/compile-run.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
 * @fileoverview The persisted compile pass (CLDMV/digby#55): every stored zone record, compiled from the rrset records
 * stored with it, into the snapshot state — with the serial the compiler computed (`nextSerial`, src/lib/compiler.mjs)
 * AND the content fingerprint beside it (the r2 review's M5) written back onto the zone record. The plan's §6.4: the
 * zone's `serial` is server-written, and a compile that changes a view's content bumps it; the fingerprint is what the
 * NEXT compile — a restart among them — compares against, so an unchanged zone keeps its serial across boots. The pass
 * runs from the root leaf's pinned scheduler jobs (the debounce tick, the boot compile, and the full pass
 * `self.zones.recompile` asks the 250 ms job for); it is pure over injected `query` / `apply` so the unit suite runs it with no host.
 *
 * A zone that refuses to compile (an incomplete one — no apex NS yet, or a half-built import) does not fail the pass:
 * it is reported `{ ok: false, code }` and its last good snapshot (if any) stands — and the failure is LOGGED (the r2
 * review's M1: a serial write that does not land used to be swallowed silently, the stored serial left behind). Passes
 * run one after another (the r2 review's S6): a second pass — a recompile, a scheduler tick — queues behind the one in
 * flight, and a zone's snapshot is recorded only after its serial write succeeded. A zone whose record was removed
 * loses its snapshot, and its orphaned rrsets are tombstoned as this package's own server write (the r3 review's
 * S-new-3) — the record rules refuse a re-create of the zone's name until the sweep has run.
 */

import { compileZone, foldKey, readZoneRows, storedKey, readRecordRows, refuseDamagedZone, surelyOf } from "./compiler.mjs";
import { parsePrivateRanges } from "./private.mjs";
import { ZoneError, ZoneErrorCode } from "./errors.mjs";
import { zoneValueOf } from "./records.mjs";
import {
	snapshotOf,
	setSnapshot,
	snapshotNames,
	dropSnapshot,
	metaOf,
	epoch,
	finish,
	failures,
	setFailed,
	keepFailed,
	older,
	setOlder,
	heldNow,
	settleHolds,
	stand,
	stoodAs,
	remember,
	recordsOfZone
} from "./state.mjs";
import { compiledUnder, hiddenOf, lanOf, sameViews, viewsOf, visibilityNow } from "./privacy.mjs";
import { namesElsewhere, strayZones, sweepStopped, writeAside } from "./aside-state.mjs";

/**
 * The ANSWER codes the pass treats as TRANSIENT — a fault the retry can outlive, not a refusal. The set is rummage's
 * own, not a guess: `conflict` is the ifRevision race answer the framework's record apply throws (rummage
 * `src/ext-host/records.mjs:403` — "This record changed after the change was made — review the change and apply it
 * again"; the apply doc at records.mjs:650 names it the CAS answer), so the next pass can win the race. Every OTHER
 * answer is a refusal: rummage's answer() accepts any short code (src/lib/records/answer.mjs:33-35) and marks every
 * answer `retryable: false` (answer.mjs:56) — its storage-layer retryable errors (action-reverted, action-deadline,
 * shutting-down: src/lib/storage/tx-gate.mjs:232/445, service.mjs:1182) carry no answer flag, so they classify as
 * faults here anyway.
 */
const TRANSIENT_ANSWER_CODES = new Set(["conflict"]);

/**
 * Classify a failure the pass (or its removed-zone sweep) could not write through — ONE shared predicate, called by
 * BOTH catches (the r4 review's M2), so they can never drift apart again.
 *
 * A REFUSAL is the write's "no", reported with its code and never retried (the zone's next record write re-marks it;
 * the tick clears it): a ZoneError, and an ANSWER (rummage throws refusals as answers, `answer: true` —
 * src/lib/records/answer.mjs:20-26: an answer is reverted, never retried and never parked; the reviewer's D2 showed a
 * SERIAL_SERVER_WRITTEN answer on the hot-enable path looping a pass every 5 s forever). The TRANSIENT answers are
 * the exception — a fault: `conflict` is rummage's own ifRevision race answer (src/ext-host/records.mjs:403, the
 * apply doc at :650 — "review the change and apply it again"), a race the next pass can win; no other answer code is
 * documented retryable (answer() accepts any short code, answer.mjs:33-35, and marks every answer retryable:false at
 * :56 — rummage's storage-layer retryable errors — action-reverted, action-deadline, shutting-down — carry no answer
 * flag, so they are faults here anyway).
 *
 * An OPERATIONAL FAULT is everything else — an apply rejection, a store error, a TypeError from a broken wire leaf,
 * and WIRE_NOT_READY (a ZoneError, but the wire is not up yet: a transient state the retry can outlive). A fault is
 * reported fault:true and the tick keeps the zone dirty with the backoff, exactly as for a rejected pass.
 * @param {unknown} err
 * @returns {"refusal" | "fault"}
 */
export function classifyPassError(err) {
	if (err instanceof ZoneError && err.code === ZoneErrorCode.WIRE_NOT_READY) return "fault";
	if (err instanceof ZoneError) return "refusal";
	if (err?.answer === true && !TRANSIENT_ANSWER_CODES.has(err.code)) return "refusal";
	return "fault";
}

/**
 * Whether an error is rummage's conflict restart: the write gate's `action-conflict` (src/lib/storage/tx-gate.mjs:324), or an error that
 * carries it as its `cause`. The pass runs inside the scheduler job's action, and a commit between the action's first read and its first
 * write fails the write with it. After that the gate refuses EVERY further statement of the attempt, reads included, with the same error
 * (tx-gate.mjs:272-275, 316-325, `refuse`), and the database driver wraps what it is given (drizzle's `DrizzleQueryError`, `cause` =
 * the original, drizzle-orm errors.js and sqlite-core/session.js:43-59), so the code is looked for along the `cause` chain, at most 8 deep
 * (a cycle ends the walk). The runner rolls the attempt back and runs the job's handler again by itself (rummage src/ext-host/action.mjs:645-700,
 * 821-836), whatever the handler did with the error.
 * @param {any} err
 * @returns {boolean}
 */
export function isConflict(err) {
	let at = err;
	for (let depth = 0; depth < 8 && at !== null && typeof at === "object"; depth++) {
		if (at.code === "action-conflict") return true;
		at = at.cause;
	}
	return false;
}

/** The lib state's snapshot store, as {@link compileAll}'s `snapshots` shape. */
const libSnapshots = { get: snapshotOf, set: setSnapshot, names: snapshotNames, forget: dropSnapshot };

/** The lib state's marks, as {@link compileAll}'s `marks` shape: the epoch, the failed and older marks (section 4.6) and the holds (4.7). */
const libMarks = { epoch, finish, metaOf, failures, setFailed, keepFailed, older, setOlder, heldNow, settle: settleHolds, stand, stoodAs };

/**
 * The default sink for the pass's operational lines (an `ok:false` write, orphaned rrsets): the host's console, best
 * effort — a throwing logger must not fail the pass. Injectable as {@link compileAll}'s `log` for the suite.
 * @param {string} message
 */
export function defaultLog(message) {
	try {
		(console.warn ?? console.error ?? console.log).call(console, `[digby-ext-zones] ${message}`);
		// catch-exempt: the logger — a throwing logger must not take the pass down
	} catch {
		/* a throwing logger must not take the pass down */
	}
}

/** The most record ids the removed-zone sweep's summary line names; the rest is counted ("and N more"). */
const SWEEP_LOG_IDS = 20;

/** The job in flight, so passes and pushes run one after another (the r2 review's S6) — a recompile, a scheduler tick and a push queue. */
let _queue = Promise.resolve();

/**
 * Run a job after the ones before it, whatever became of them. The persisted compile passes and the push of their
 * result share this one queue (CLDMV/digby#13, section 4.6), so a push never runs beside a pass.
 * @template T
 * @param {() => Promise<T>|T} job
 * @returns {Promise<T>} what the job answers
 */
export function enqueue(job) {
	// The previous job's failure must not poison the queue: the next job runs whatever happened to the last one.
	// catch-exempt: the queue chain — the job is the queue's own runner: a pass (compileAllOnce) or a push (push.mjs), whose catches are checked
	const gated = _queue.then(job, job);
	// catch-exempt: the queue chain — the previous job's failure must not poison the next one
	_queue = gated.then(
		() => {},
		() => {}
	);
	return gated;
}

/**
 * What one pass keeps about set-aside records (CLDMV/digby#77), written only when its saves are committed. `afterCommit`
 * is asked for here, when the pass is asked for: an action that has ended takes no callback, and a pass that waited in
 * the queue would take that for "no action". A requested pass (`item`) saves in small actions of its own, so it writes
 * when it ends. A pass that is rejected never calls `end`, so nothing of it is written.
 * @param {{ marks: { epoch(): number }, startEpoch: number, log: (message: string) => void, afterCommit?: Function, item?: Function }} opts
 * @returns {{ zones: object[], end(found: { gone: object, ready: boolean, served: boolean }): void }}
 */
function asideRecord({ marks, startEpoch, log, afterCommit, item }) {
	const zones = [];
	let found = null;
	const write = () => {
		if (found !== null && marks.epoch() === startEpoch) writeAside({ zones, ...found }, log);
	};
	const held = !item && typeof afterCommit === "function" && afterCommit(write) === true;
	return {
		zones,
		end(result) {
			found = result;
			if (!held) write();
		}
	};
}

/**
 * Run the persisted compile pass over every stored zone. One pass at a time: a call made while another pass is
 * running queues behind it (the r2 review's S6 — overlapping passes shared one `ifRevision` and reported a false
 * `ok:false`).
 *
 * @param {object} opts
 * @param {(type: "zone" | "rrset") => Promise<object[]>} opts.query - the record reads (the declaring extension's own
 *   `self.host.records.query`)
 * @param {(type: "zone" | "rrset", filter: object) => Promise<object[]>} [opts.find] - the KEYED record read (the
 *   declaring extension's own `self.host.records.find`): the dirty pass reads each dirty zone's rrset rows by the
 *   stored folded `zone` field through it (the r4 review's M11) instead of reading the rrset table whole and folding
 *   every row — a dirty zone's pass costs O(its own rows) in zones' own code, whatever the store holds. Absent, the
 *   pass falls back to the full `query` read (the unit stores' shape).
 * @param {(mutation: object) => Promise<object>} opts.apply - the record write (the serial and fingerprint land through
 *   it, so the zone record's `serial`/`fingerprint` stay server-written)
 * @param {{ now?: Date|number }} [opts.options] - pinned clock for the `date` serial policy (tests)
 * @param {{ get(name: string): object|null, set(name: string, snapshot: object, meta?: object): void, names?: () => string[],
 *   forget?: (name: string) => void }} [opts.snapshots] - the snapshot store (default: the lib state); `names` and
 *   `forget` turn on the deleted-zone snapshot sweep (the r2 review's S7)
 * @param {{ epoch(): number, finish(epoch: number): void, metaOf(name: string): object|null, failures(): Map<string, object>, setFailed(name: string, mark: object|null): void, keepFailed(names: Iterable<string>): void, older(): Map<string, object>, setOlder(name: string, reason: object|null): void, heldNow?(): Array<{ number: number, zone: string }>, settle?(numbers: number[]): void }|null} [opts.marks] - the
 *   failed and older marks, the epoch (section 4.6) and the committed holds (4.7: `heldNow` is what a pass takes when it starts, `settle` ends the ones it served). Default: the lib state's, when `snapshots` is the lib state's too;
 *   otherwise none, and the pass keeps no marks
 * @param {(zoneValue: object, rrsets: object[], ranges: string[]) => "all"|"private"|null} [opts.visibility] - a zone's
 *   effective visibility now (default {@link visibilityNow}); the suite swaps it to make the work fault
 * @param {(message: string) => void} [opts.log] - the operational-line sink (default: console.warn)
 * @param {(fn: () => void) => boolean} [opts.afterCommit] - `self.host.actions.afterCommit`: holds the clean-up's summary line until the
 *   action commits, and drops it when the action is rolled back. Absent, or false outside an action, the line is written at once
 * @param {(name: string) => Promise<unknown>} [opts.readSetting] - the captured own-settings read (the root leaf
 *   hands `context.storage.settings.get` captured at activate — the jobs are not wrapped in `lockCaller`, so
 *   `self.host.settings.get` must not be used there, §10.8): the pass reads `privateRanges` at its start, a
 *   rejected read faulting the pass
 * @param {string[]} [opts.zones] - the zones to compile, by name or folded key (the tick's dirty-zones pass, the r3
 *   review's M7.6): only these zone records are compiled, and the removed-zone sweep covers only these keys. Default
 *   (and the boot compile and `recompile`): every stored zone — the full pass stays the authority.
 * @param {boolean} [opts.due] - this is the pass of the zones due now (section 4.7): a conflict restart of the job's action (see {@link isConflict})
 *   is then not a fault. It is reported as `conflict: true`, with no line, no marks and no settled hold, and the tick puts itself back as it
 *   found it. Any other pass (the default) treats a conflict like any other fault.
 * @param {(fn: () => Promise<unknown>) => Promise<unknown>} [opts.item] - runs `fn` as a small action of its own (CLDMV/digby#85): a
 *   requested pass, whose calling action only reads. Each serial write is one, and so is the clean-up, which reads the zones and records
 *   again before it deletes. Snapshots, holds and the summary line follow the save. Absent, the pass writes in the action it runs in
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, aside?: number, code?: string|null, message?: string }>>}
 *   one entry per zone record, in store order; `aside` is the number of records set aside, left out when there is none
 */
export async function compileAll({
	query,
	apply,
	find,
	get,
	options = {},
	snapshots = libSnapshots,
	marks = snapshots === libSnapshots ? libMarks : null,
	visibility = visibilityNow,
	log = defaultLog,
	zones,
	readSetting,
	afterCommit,
	due = false,
	item
} = {}) {
	// The epoch is read HERE, when the pass is asked for, not when it starts: a pass queued behind another one when zones is
	// switched off and on belongs to the activation that asked for it (section 4.6).
	const startEpoch = marks ? marks.epoch() : 0;
	const record = marks ? asideRecord({ marks, startEpoch, log, afterCommit, item }) : null;
	const run = () => compileAllOnce({ query, apply, find, get, options, snapshots, marks, visibility, log, zones, readSetting, afterCommit, startEpoch, due, item, record });
	return enqueue(run);
}

/**
 * The pass itself, serialized by {@link compileAll}.
 * @param {object} opts - as {@link compileAll}
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, fault?: boolean, error?: unknown, message?: string }>>}
 */
async function compileAllOnce({ query, apply, find, get, options, snapshots, marks, visibility, log, zones, readSetting, afterCommit, startEpoch, due, item, record }) {
	// A pass from an earlier epoch leaves the marks alone, can't finish the activation that came after it, and writes no
	// snapshot into it (section 4.6). With no marks the pass keeps none; `live()` is then false, but a pass over its own
	// snapshot store has no epoch to be behind, so it always writes (`mayWrite`).
	const live = () => marks !== null && marks.epoch() === startEpoch;
	const mayWrite = () => marks === null || live();
	// THE HOLDS THIS PASS MAY END (section 4.7): the committed ones, taken here, after the wait in the queue and before anything is read.
	// A hold committed later (a save that lands while this pass runs) is not in the list, so this pass cannot end it, whatever it read.
	const taken = new Map();
	if (marks !== null && live() && typeof marks.heldNow === "function") {
		for (const { number, zone } of marks.heldNow()) taken.set(zone, [...(taken.get(zone) ?? []), number]);
	}
	// Settle the holds of a zone at its own turn: it was compiled, marked failed or older, or found no longer stored.
	const settleAt = (key) => {
		const numbers = taken.get(key);
		if (numbers !== undefined && live() && typeof marks.settle === "function") marks.settle(numbers);
	};
	// A zone whose stored name can't be read is in the pass under its key and fails its turn; with no readable key it is in
	// no pass (CLDMV/digby#120).
	const found = readZoneRows(await query("zone"));
	const { readable: zoneRows, stored: storedZones, damaged, spare, unreadable: unreadZones } = found;
	// The dirty-zones filter (the r3 review's M7.6): a tick's pass compiles only the zones the change announcements
	// named. Absent, the pass is the full one — the boot compile and `recompile` — which stays the authority.
	// The first pass after the last unreadable zone is gone is a full one: the left-overs kept back meanwhile are in zones no
	// change announcement names any more (CLDMV/digby#120).
	// Once it is repaired, one full pass: after a zone that stopped the sweep, or one that kept a mark under another name.
	const said = new Set([...damaged.values(), ...spare].map((row) => storedKey(row.name)));
	const repaired = sweepStopped() || namesElsewhere().some((name) => !said.has(name));
	const caughtUp = marks !== null && unreadZones.length === 0 && repaired;
	// A listed record whose zone isn't stored is in no read by zone, so a change to that zone or its records asks for a full pass too.
	const only = !caughtUp && Array.isArray(zones) && zones.length > 0 && !zones.some((z) => strayZones().has(foldKey(z))) ? new Set(zones.map((z) => foldKey(z))) : null;
	let privateTable = [];
	let ranges = [];
	const byZone = new Map();
	let rrsetRows;
	// The records whose zone can't be read, in no zone; null when the pass read by zone and so saw none of them.
	let zoneless = null;
	// The records that are in a zone by their `owner` alone, and the stored records behind the ones read.
	let unread = new Map();
	let storedRecords = new Map();
	// The reads after the zone list: a failure in one of them rejects the whole pass, so the stored zones it covers are
	// marked first (section 4.6), or a zone created since the last push would be in no list.
	try {
		// THE PRIVATE-RANGE READ (CLDMV/digby#64 §10.8): at the start of every pass, through the captured own-settings
		// read. A rejected read is a fault — the throw rejects the pass, the tick keeps everything dirty and retries
		// with the backoff. The table's warnings are the pass's to report: an entry that does not parse is skipped with
		// BAD_PRIVATE_RANGE, an empty table is NO_PRIVATE_RANGES (§15.2).
		if (typeof readSetting === "function") {
			// The schema default is the CALLER's to apply (rummage resolves stored → app-pinned default → null): the pass
			// applies its own `[]`, so an unpinned, unstored setting is the empty table — never NOT_A_LIST (MF3).
			ranges = (await readSetting("privateRanges")) ?? [];
			const parsed = parsePrivateRanges(ranges);
			for (const warning of parsed.warnings)
				log(`the private-range table: ${warning.code}${warning.reason ? ` (${warning.reason})` : ""}: ${warning.message}`);
			privateTable = parsed.table;
		}
		// The rrsets are grouped by zone ONCE (the r2 review's S5): a zone's records come out of the map, not out of a
		// filter over the whole table per zone. THE DIRTY PASS READS BY ZONE (the r4 review's M11): with a keyed reader,
		// each dirty zone's rows come from `find("rrset", { zone })` — the stored zone field IS the folded form (the r2
		// review's S5) — never a full read of the rrset table with a `foldKey` per row, which cost O(total rows) per pass
		// in zones' own code however few zones were dirty.
		if (only && typeof find === "function") {
			const keyed = await Promise.all([...only].map(async (key) => [key, await recordsOfZone(key, { find, get, query })]));
			rrsetRows = [];
			for (const [key, read] of keyed) {
				byZone.set(key, read.readable);
				rrsetRows.push(...read.readable);
				for (const [id, value] of read.damaged) unread.set(id, value);
				for (const [id, row] of read.stored) storedRecords.set(id, row);
			}
		} else {
			const records = readRecordRows(await query("rrset"));
			rrsetRows = records.readable;
			zoneless = records.unreadable;
			unread = records.damaged;
			storedRecords = records.stored;
			for (const rr of rrsetRows) {
				let list = byZone.get(rr.zone);
				if (!list) byZone.set(rr.zone, (list = []));
				list.push(rr);
			}
		}
		if (live()) {
			for (const zone of zoneRows) {
				const key = foldKey(zone.name);
				if (!only || only.has(key)) remember(key, (byZone.get(key) ?? []).map((rr) => rr.id));
			}
		}
	} catch (err) {
		markUnread({ zoneRows, only, ranges, snapshots, marks, live, now: options.now });
		throw err;
	}
	const results = [];
	if (live()) for (const zone of zoneRows) marks.stand?.(zone.id, foldKey(zone.name));
	// A damaged record whose name says another zone than its key keeps that zone too: it is stored, and with no version of
	// it in memory it is answered with an error.
	if (live()) {
		for (const row of [...damaged.values(), ...spare]) {
			const name = storedKey(row.name);
			if (name !== null && !zoneRows.some((zone) => foldKey(zone.name) === name)) {
				markUnread({ zoneRows: [{ ...row, name }], only: null, ranges, snapshots, marks, live, now: options.now });
			}
		}
	}
	for (const zone of zoneRows) {
		if (only && !only.has(foldKey(zone.name))) continue;
		const mine = byZone.get(foldKey(zone.name)) ?? [];
		// The serial's base: the last compiled snapshot when there is one, else the record's stored serial AND its
		// stored content fingerprint (the r2 review's M5) — so a restart compares against what was persisted, and an
		// unchanged zone keeps its serial across boots. A zone whose record carries no serial yet (the io round's
		// import, digby#14 R4) seeds it from the soa the zone value carries — the file's serial, stored as parsed —
		// so the first compiled serial is strictly greater than the file's under either policy: the date policy's
		// monotonic guard lifts today's day form above a big file serial, and the increment policy takes prev + 1.
		// The seed carries no fingerprint, so the first compile reports changed and writes the serial.
		const previous =
			snapshots.get(zone.name) ??
			(Number.isInteger(zone.serial)
				? { serial: zone.serial, ...(typeof zone.fingerprint === "string" ? { fingerprint: zone.fingerprint } : {}) }
				: Number.isInteger(zone.soa?.serial)
					? { serial: zone.soa.serial }
					: null);
		const value = zoneValueOf(zone);
		// What happened to the zone's turn: nothing yet, or the failure its compile ended in. A failed compile is followed
		// by a second phase that settles the zone's marks, so a fault there is the zone's own and the catch below sees it.
		let failure = null;
		let entry = null;
		// The zone's set-aside rows, once its compile is saved; null while it could not be checked.
		let checked = null;
		// Do devices outside get an error for the whole zone because of one of them?
		let heldOutside = false;
		const situation = {
			zone,
			value,
			rrsets: mine,
			ranges,
			snapshots,
			marks,
			visibility,
			live,
			now: options.now,
			ends: taken.has(foldKey(zone.name))
		};
		for (const phase of ["compile", "marks"]) {
			if (phase === "marks" && (failure === null || !live())) break;
			try {
				if (phase === "marks") {
					settleMarks(situation, failure);
					// A zone marked failed or older has had its turn; one with a fault keeps its holds (section 4.7).
					if (!failure.fault) settleAt(foldKey(zone.name));
					break;
				}
				// Never compiled under its key alone: the rules of a zone that doesn't compile apply to it (section 4.6).
				if (damaged.has(zone.id)) refuseDamagedZone(zone.name, damaged.get(zone.id));
				const snap = compileZone(value, mine, previous, { ...options, privateTable, aside: true, unread });
				// THE VISIBILITY LOG (§10.5): each change of effective visibility, with its reason, against the in-memory
				// previous snapshot — after a restart the first compile logs the current state as "initial", not a flip
				// (the in-memory previous is gone; the persisted stub carries none).
				if (snap.visibility) {
					const before = previous && typeof previous === "object" ? (previous.visibility?.effective ?? null) : null;
					if (before === null) log(`zone "${zone.name}" visibility: ${snap.visibility.effective} (${snap.visibility.reason}) (initial)`);
					else if (before !== snap.visibility.effective)
						log(`zone "${zone.name}" visibility ${before} → ${snap.visibility.effective} (${snap.visibility.reason})`);
				}
				// Changed: the serial moved, or the fingerprint did (a first compile stores the fingerprint; a disabled
				// zone's content is the empty one). A snapshot that carries no serial changes only by its fingerprint,
				// and its write carries none either — the pass never writes a serial for one.
				const serialOf = snap.serial !== undefined && snap.serial !== null;
				const changed = (serialOf ? snap.serial !== zone.serial : false) || snap.fingerprint !== zone.fingerprint;
				if (changed) {
					const write = () => apply({
						recordType: "zone",
						op: "update",
						id: zone.id,
						fields: { ...(serialOf ? { serial: snap.serial } : {}), fingerprint: snap.fingerprint },
						ifRevision: zone.rowVersion,
						// The row as THIS pass read it, as rummage's repository expects (src/lib/repository.mjs:645-656):
						// a backup restore marks the counters it removed superseded, and a write that reuses one without
						// a matching `base` is answered with a review — thrown back as the `conflict` answer — so every
						// later pass would conflict forever (the r4 review's M1, the reviewer's F6: 720 conflicts an
						// hour). With the base the write lands; a genuine race still answers conflict and retries with
						// a FRESH base (the next pass re-reads the row).
						base: { ...(storedZones.get(zone.id) ?? zone) }
					});
					const res = await (item ? item(write) : write());
					// The write must LAND: a refused, held or reviewed serial write is the r2 review's M1 shape — the
					// failure used to be swallowed and the stored serial left behind the compiled content. A throw here
					// leaves the zone's last good snapshot standing and reports the zone not compiled.
					// `rebased` is landed too (rummage src/ext-host/records.mjs:649 — the write was applied and rebased
					// onto the record as it stands; it cannot occur today, the zone record carries no mergeable fields,
					// but the shape is accepted so a future one does not class a landed write as a refusal).
					if (!res || (res.status !== "applied" && res.status !== "noop" && res.status !== "rebased")) {
						throw new ZoneError(
							ZoneErrorCode.SERIAL_SERVER_WRITTEN,
							`the serial write for zone "${zone.name}" did not land (status ${JSON.stringify(res?.status ?? null)})`,
							{ zone: zone.name }
						);
					}
				}
				// The snapshot is recorded only after the write succeeded (the r2 review's S6): a serial write that did not
				// land must not leave a snapshot ahead of the record.
				if (mayWrite()) snapshots.set(zone.name, snap, compiledUnder(zone, value, ranges));
				checked = snap.aside ?? [];
				heldOutside = snap.held === "outside";
				// A zone that compiled has neither mark, and nothing is older than it (section 4.6).
				if (live()) {
					marks.setFailed(zone.name, null);
					marks.setOlder(zone.name, null);
					settleAt(foldKey(zone.name));
				}
				results.push({ zone: zone.name, ok: true, serial: snap.serial, changed, ...(checked.length > 0 ? { aside: checked.length } : {}) });
				// catch-exempt: the pass reports a per-zone failure — logged; a refusal carries its code, an operational fault stays dirty and is retried (S1, A1)
			} catch (err) {
				// LOGGED, not silent (the r2 review's M1). CLASSIFIED (digby#59 part 3, the r2 reviews' S1 + the r3
				// review's A1). A REFUSAL is the write's "no", reported with its code — the zone's next record write
				// re-marks it, the tick never retries it: a ZoneError is one, and so is an ANSWER (rummage throws
				// refusals as answers, `answer: true` — src/lib/records/answer.mjs:20-26: an answer is reverted, never
				// retried and never parked; the reviewer's D2 showed a SERIAL_SERVER_WRITTEN answer on the hot-enable
				// path looping a pass every 5 s forever). The TRANSIENT answers are the exception — a fault: `conflict`
				// is rummage's own ifRevision race answer (src/ext-host/records.mjs:403, the apply doc at :650 —
				// "review the change and apply it again"), a race the next pass can win; no other answer code is
				// documented retryable (rummage's answer() accepts any short code, answer.mjs:33-35, and marks every
				// answer retryable:false at :56 — zones' own transient list is deliberate, and rummage's storage-layer
				// retryable errors — action-reverted, action-deadline, shutting-down — carry no answer flag, so they
				// are faults here anyway). An OPERATIONAL FAULT is everything else — an apply rejection, a store
				// error, a TypeError from a broken wire leaf, and WIRE_NOT_READY (a ZoneError, but the wire is not up
				// yet — a transient state the retry can outlive). A fault is reported fault:true and the TICK keeps
				// the zone dirty with the backoff, exactly as for a rejected pass. The predicate is SHARED with the
				// removed-zone sweep's catch below (the r4 review's M2), so the two can never drift apart again.
				// The marks' own phase failed (a fault working out a zone's privacy, section 4.6): the zone's turn is a fault, and
				// the marks stay as they were, except that a zone with nothing at all gets the failed mark with the safe guess.
				if (due && isConflict(err)) {
					// A conflict restart of the job's action, in the pass of the due zones: not a fault, no line, and no marks for the zone. Its hold stays (no turn was
					// had) and the repeated handler does the same work again.
					entry = { zone: zone.name, ok: false, fault: true, conflict: true, error: err, message: err?.message ?? String(err) };
					results.push(entry);
					failure = null;
				} else if (phase === "marks") {
					log(
						`the compile pass hit an operational fault working out the privacy of zone "${zone.name}" — it stays dirty and is retried: ${err?.message ?? String(err)}`
					);
					results.splice(results.indexOf(entry), 1, {
						zone: zone.name,
						ok: false,
						fault: true,
						error: err,
						message: err?.message ?? String(err)
					});
					faultMarks(situation, value.disabled === true);
				} else if (classifyPassError(err) === "refusal") {
					log(`the compile pass could not persist zone "${zone.name}" (${err.code}): ${err?.message ?? String(err)}`);
					entry = { zone: zone.name, ok: false, code: err.code, message: err?.message ?? String(err) };
					results.push(entry);
					failure = { fault: false, code: err.code ?? null, message: err?.message ?? String(err) };
				} else {
					log(
						`the compile pass hit an operational fault persisting zone "${zone.name}" — it stays dirty and is retried: ${err?.message ?? String(err)}`
					);
					entry = { zone: zone.name, ok: false, fault: true, error: err, message: err?.message ?? String(err) };
					results.push(entry);
					failure = { fault: true, code: err.code ?? null, message: err?.message ?? String(err) };
				}
			}
		}
		// A conflict restart is no turn: the repeated pass says what the zone's state is.
		if (record && entry?.conflict !== true) record.zones.push({ name: zone.name, id: zone.id, disabled: value.disabled === true, held: heldOutside, rows: checked });
	}
	// A zone that is no longer stored (its record was tombstoned) loses its snapshot, and its orphaned rrsets are
	// TOMBSTONED as this package's own server write (the r3 review's S-new-3): a zone remove does not cascade at the
	// remove, so the pass finishes it — a re-create of the zone's name would otherwise silently re-adopt the stale
	// records and serve them (the record rules refuse the re-create until this sweep has run, ZONE_HAS_ORPHANS). The
	// rrsets are named in the log as they go. Under the dirty-zones filter the sweep covers only the zones this pass
	// was asked for; the full pass (boot, `recompile`) sweeps everything.
	// The keys a damaged record still speaks for beside the zones that are read: the name it says, and the key it last stood
	// under when it has neither now. Nothing of those is dropped.
	const spokenFor = (zones) =>
		[
			...[...zones.damaged.values(), ...zones.spare].map((row) => storedKey(row.name)),
			...zones.unreadable.map((row) => marks?.stoodAs?.(row.id) ?? null)
		].filter((key) => key !== null);
	const stored = new Set([...zoneRows.map((z) => foldKey(z.name)), ...spokenFor(found)]);
	const canSweep = typeof snapshots.names === "function" && typeof snapshots.forget === "function";
	let swept = canSweep ? (only ? [...only].filter((key) => !stored.has(key)) : snapshots.names().filter((key) => !stored.has(key))) : [];
	// A record that isn't surely that zone's is never deleted by the sweep; it is listed instead.
	let orphans = rrsetRows.filter((rr) => surelyOf(rr, unread) && !stored.has(foldKey(rr.zone)) && (!only || only.has(foldKey(rr.zone))));
	// While a stored zone's name can't be read, any record without a zone in the list may be that zone's, so the second
	// read below takes nothing for a left-over (CLDMV/digby#120).
	// THE ZONE LIST IS READ AGAIN before anything is removed (CLDMV/digby#84). The first list was read before the records,
	// so a zone saved with its records after that read has records in this pass and no zone in the list: they would be
	// taken for left-overs of a removed zone and tombstoned. Only a read that starts AFTER the records read can know
	// the zones of every record in the list, so this read sits here and not next to the first one. A zone that is stored
	// by now is stored, whatever the first list said: its records stay, its snapshot stays, its marks stay (the zone was
	// marked dirty by its own save, so a later pass compiles it). The second read is made only when something would be
	// removed or dropped, so a pass with nothing to clean up costs no extra read.
	// A zone with a committed hold that isn't in the list is up for the second read too: "no longer stored" is only known after it (section 4.7).
	const heldGone = [...taken.keys()].filter((key) => !stored.has(key) && (!only || only.has(key)));
	const suspects = new Set([
		...orphans.map((rr) => foldKey(rr.zone)),
		...swept,
		...(only ? [...only].filter((key) => !stored.has(key)) : []),
		...heldGone
	]);
	// The tombstone carries the revision and the row as this pass read them (CLDMV/digby#84), the way the serial write
	// above does. The store's delete does not refuse on them: it applies, files a review item for a record that moved
	// on, and answers `tombstoned`. What stops a delete after a change since the read is the write gate of the action
	// the delete runs in (the scheduler's tick, or the clean-up's own action): it fails with `action-conflict`.
	const remove = (rr) =>
		apply({ recordType: "rrset", op: "delete", id: rr.id, ifRevision: rr.rowVersion, base: { ...(storedRecords.get(rr.id) ?? rr) } });
	// THE CLEAN-UP OF A REQUESTED PASS (`item`, CLDMV/digby#85) is one small action: it reads the zones and the records again,
	// so a zone that was brought back since the first reads keeps its records, and a change that lands before its first delete
	// restarts it. Only zones that were already up for it are touched. The deletes run one after another, each outcome settled
	// on its own and classified below, after the action has saved; a conflict is thrown on, so the action starts again.
	const cleanUp = async () => {
		const zonesNow = readZoneRows(await query("zone"));
		const storedNow = new Set([...zonesNow.readable.map((z) => foldKey(z.name)), ...spokenFor(zonesNow)]);
		const records = readRecordRows(await query("rrset"));
		storedRecords = records.stored;
		const left = records.readable.filter((rr) => surelyOf(rr, records.damaged) && zonesNow.unreadable.length === 0 && suspects.has(rr.zone) && !storedNow.has(rr.zone));
		const sent = new Map();
		for (const rr of left) {
			const outcome = (async () => remove(rr))();
			const [settled] = await Promise.allSettled([outcome]);
			if (settled.status === "rejected" && isConflict(settled.reason)) throw settled.reason;
			sent.set(rr, outcome);
		}
		return { storedNow, left, sent };
	};
	/** The deletes the clean-up's action has made already (rrset row → its outcome); empty without `item`. */
	let sent = new Map();
	// When the second read cannot be made, nothing is removed, dropped or cleared for the zones that were up for it, and they
	// are reported as an operational fault, like a store error in the sweep below: the tick keeps them dirty and retries
	// them with the backoff, so the clean-up is tried again by the next pass. The rest of the pass goes on and ends as
	// any pass does. (The read is settled, not caught: the rejection is the answer, and a failure is data here.)
	if (suspects.size > 0) {
		const [again] = await Promise.allSettled([(async () => (item ? item(cleanUp) : query("zone")))()]);
		if (again.status === "fulfilled") {
			if (item) {
				for (const key of again.value.storedNow) stored.add(key);
				orphans = again.value.left;
				sent = again.value.sent;
			} else {
				const zonesNow = readZoneRows(again.value);
				for (const key of [...zonesNow.readable.map((z) => foldKey(z.name)), ...spokenFor(zonesNow)]) stored.add(key);
				orphans = zonesNow.unreadable.length > 0 ? [] : orphans.filter((rr) => !stored.has(foldKey(rr.zone)));
			}
			swept = swept.filter((key) => !stored.has(key));
		} else {
			const err = again.reason;
			orphans = [];
			swept = [];
			// Whether these zones are stored now is not known, so their marks are left as they are (not cleared below).
			for (const key of suspects) stored.add(key);
			if (!(due && isConflict(err)))
				log(
					item
						? `the removed-zone sweep was not saved, so it removed nothing: ${err?.message ?? String(err)}`
						: `the removed-zone sweep could not read the zone list again, so it removed nothing — the zones stay dirty and are retried: ${err?.message ?? String(err)}`
				);
			for (const key of suspects) results.push({ zone: key, ok: false, fault: true, error: err, message: err?.message ?? String(err) });
		}
	}
	let tombstoned = 0;
	let alreadyGone = 0; // the store answered `noop`: the record was gone before this pass reached it
	let sweepRefused = 0;
	let sweepFaulted = 0;
	let sweepConflicted = 0;
	const deletedIds = []; // the ids of the records this pass really deleted, in the order it read them (CLDMV/digby#86)
	// The summary line waits for the commit: until then nothing is deleted for good (a deadline, a database error or a conflict undoes all of
	// it). It is asked for BEFORE the first delete, because an action that has ended in between takes no more callbacks. With `item` the
	// clean-up's action has saved by now, so the line is written at once.
	let summary = null;
	const heldBack = !item && orphans.length > 0 && typeof afterCommit === "function" && afterCommit(() => summary !== null && log(summary)) === true;
	for (const rr of orphans) {
		try {
			const res = await (sent.get(rr) ?? remove(rr));
			if (!res || (res.status !== "tombstoned" && res.status !== "noop" && res.status !== "applied")) {
				// The same classification the catch below runs (the r4 review's M2, the nit: consistent, not a bare
				// log line) — an unexpected status is thrown into it, and (unreachable today: the store answers
				// applied/tombstoned/noop or throws) it is a fault the retry can outlive.
				throw new Error(`the tombstone did not land (status ${JSON.stringify(res?.status ?? null)})`);
			}
			// The tombstone LANDED — the only shape the final log counts as tombstoned (the r5 review's N2). A `noop` is a record
			// that was already gone: this pass did not delete it, so the line counts it apart ("already gone") and does not name it.
			if (res.status === "noop") alreadyGone++;
			else {
				tombstoned++;
				deletedIds.push(rr.id);
			}
			// catch-exempt: the sweep's fault is classified by the shared predicate — a refusal reports and clears, a fault stays dirty and is retried (B3, M2)
		} catch (err) {
			if (due && isConflict(err)) {
				// The conflict restart again: the repeated handler sweeps again.
				sweepConflicted++;
				results.push({ zone: rr.zone, ok: false, fault: true, conflict: true, error: err, message: err?.message ?? String(err) });
				continue;
			}
			log(
				`the removed-zone sweep could not tombstone the orphaned rrset ${rr.id} ("${rr.name}" in ${rr.zone}): ${err?.message ?? String(err)}`
			);
			if (classifyPassError(err) === "refusal") {
				// A REFUSAL (a BAD_SOURCE answer on the hot-enable path, or an orphan whose name does not parse —
				// the reviewer's F9): reported with its code, the tick clears it, the sweep never retries it.
				sweepRefused++;
				results.push({ zone: rr.zone, ok: false, code: err.code, message: err?.message ?? String(err) });
			} else {
				// A fault (a store error): the removed zone stays dirty and the next pass — asked for its key —
				// sweeps again, so a re-create is not refused ZONE_HAS_ORPHANS until reboot (the r3 review's B3).
				sweepFaulted++;
				results.push({ zone: rr.zone, ok: false, fault: true, error: err, message: err?.message ?? String(err) });
			}
		}
	}
	// The log says what actually happened (the r5 review's N2): only the tombstones that LANDED are counted as
	// tombstoned; refusals and faults are named, not quietly folded into the count.
	if (orphans.length > 0 && sweepConflicted === 0) {
		const parts = [`${tombstoned} orphaned rrset record${tombstoned === 1 ? "" : "s"} tombstoned`];
		if (alreadyGone > 0) parts.push(`${alreadyGone} already gone`);
		if (sweepRefused > 0) parts.push(`${sweepRefused} refused`);
		if (sweepFaulted > 0) parts.push(`${sweepFaulted} faulted`);
		// The ids of the deleted records follow, up to SWEEP_LOG_IDS, then "and N more": ids only, no names and no content. A pass
		// that deletes nothing adds nothing. One with a conflict restart writes no line: its action is rolled back and run again,
		// and the repeated pass writes its own.
		const shown = deletedIds.slice(0, SWEEP_LOG_IDS);
		const rest = deletedIds.length - shown.length;
		const named = shown.length > 0 ? `: deleted ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}` : "";
		summary = `${parts.join(", ")} (their zone was removed — the r3 review's S-new-3)${named}`;
		if (!heldBack) log(summary);
	}
	for (const key of swept) {
		if (mayWrite() && typeof snapshots.names === "function" && typeof snapshots.forget === "function") snapshots.forget(key);
	}
	// Its records are gone, so nobody looks for them by their ids any more.
	if (live()) for (const key of suspects) if (!stored.has(key)) remember(key, []);
	// A zone that is no longer stored has had its turn: the holds on it end with the push that no longer has it.
	for (const key of heldGone) if (!stored.has(key)) settleAt(key);
	// The marks of zones that are no longer stored go (section 4.6, clause R15): a filtered pass clears the names it was
	// given, a full pass keeps the marks of every STORED zone and drops the rest. Only a full pass of this epoch finishes it.
	if (live()) {
		if (only) {
			for (const key of only) {
				if (stored.has(key)) continue;
				marks.setFailed(key, null);
				marks.setOlder(key, null);
			}
		} else {
			marks.keepFailed(stored);
			marks.finish(startEpoch);
		}
	}
	const zonesLost = [
		...[...damaged.values()].map((row) => ({ row, state: "kept" })),
		...spare.map((row) => ({ row, state: "spare" })),
		...unreadZones.map((row) => ({ row, state: "out" }))
	];
	const strays = rrsetRows.filter((rr) => !surelyOf(rr, unread) && !stored.has(rr.zone)).map((rr) => ({ row: storedRecords.get(rr.id) ?? rr, zone: rr.zone }));
	const lost = { zones: zonesLost, records: zoneless, seen: new Set(zoneless === null ? rrsetRows.map((rr) => rr.id) : []), strays };
	record?.end({ gone: { only, stored }, ready: !only, served: !due && !item, lost });
	return results;
}

/**
 * Whether a stored zone whose turn ended in a fault must get the failed mark: it has nothing that may be served or left
 * out as it is stored now (section 4.6, clause R14) — no snapshot and no mark, or, if it is enabled, only a disabled
 * snapshot or a mark with `disabled: true`. In every other case its marks stay.
 * @param {object} situation - the zone's turn, see {@link settleMarks}
 * @returns {boolean}
 */
function needsFailedMark({ zone, value, snapshots, marks }) {
	const held = snapshots.get(zone.name);
	const mark = marks.failures().get(foldKey(zone.name));
	// Switched off as stored: only a disabled snapshot or a disabled mark says so already.
	if (value.disabled === true) return mark ? mark.disabled !== true : held?.disabled !== true;
	if (mark) return mark.disabled === true;
	return !held || held.disabled === true;
}

/**
 * Give a stored zone whose turn ended in a fault the failed mark, when it needs one. Without it the first push would
 * leave the zone out and the server would hand its names to the parent or to public DNS. The next good pass clears it.
 * @param {object} situation - the zone's turn, see {@link settleMarks}
 * @param {boolean} hidden - whether the zone is hidden from clients outside the LAN
 * @returns {void}
 */
function faultMarks(situation, hidden) {
	if (!situation.live() || !needsFailedMark(situation)) return;
	situation.marks.setFailed(situation.zone.name, { hidden, disabled: situation.value.disabled === true });
	situation.marks.setOlder(situation.zone.name, null);
	// A zone that is stored switched off keeps no enabled snapshot: what it answers is not decided here.
	if (situation.value.disabled === true) situation.snapshots.forget?.(situation.zone.name);
}

/**
 * Mark the stored zones a rejected pass covered, before the rejection goes on (section 4.6): the reads after the zone list
 * failed, so no zone's turn ran. Each covered zone is handled as a zone whose turn ended in a fault, with its privacy worked
 * out from the zone alone (no records read): a locked visibility and "everyone" still decide, anything unknown gets the
 * safe guess.
 * @param {object} args
 * @param {object[]} args.zoneRows - the zone records the pass read
 * @param {Set<string>|null} args.only - the folded keys the pass was asked for, or null for every stored zone
 * @param {string[]} args.ranges - the `privateRanges` read so far, or empty
 * @param {object} args.snapshots - the snapshot store
 * @param {object|null} args.marks - the marks, or null
 * @param {() => boolean} args.live - whether the pass still belongs to the epoch it was asked for in
 * @param {Date|number} [args.now] - the pinned clock
 * @returns {void}
 */
function markUnread({ zoneRows, only, ranges, snapshots, marks, live, now }) {
	if (marks === null || !live()) return;
	for (const zone of zoneRows) {
		if (only && !only.has(foldKey(zone.name))) continue;
		const value = zoneValueOf(zone);
		const situation = { zone, value, rrsets: [], ranges, snapshots, marks, visibility: () => null, live, now };
		const hidden = hiddenOf({
			id: zone.id,
			zoneValue: value,
			rrsets: [],
			ranges,
			snapshot: snapshots.get(zone.name),
			meta: marks.metaOf(zone.name),
			now: () => null
		});
		faultMarks(situation, hidden);
	}
}

/**
 * Work out the failed and older marks of a stored zone whose compile failed, from the table of section 4.6. A fault
 * here is the zone's own: the caller catches it and the marks stay as they were.
 * @param {object} situation - the zone's turn: `{ zone, value, rrsets, ranges, snapshots, marks, visibility, live, now }`
 * @param {{ fault: boolean, code: string|null, message: string }} failure
 * @returns {void}
 */
function settleMarks(situation, failure) {
	const { zone, value, rrsets, ranges, snapshots, marks, visibility } = situation;
	const key = foldKey(zone.name);
	const held = snapshots.get(zone.name);
	const meta = marks.metaOf(zone.name);
	const hidden = () => hiddenOf({ id: zone.id, zoneValue: value, rrsets, ranges, snapshot: held, meta, now: visibility });
	// A fault keeps the marks, and the first one it has to make is the failed mark.
	if (failure.fault) {
		if (needsFailedMark(situation)) faultMarks(situation, hidden());
		return;
	}
	// Failed and disabled: the server is told that the zone is stored and switched off. A held snapshot is dropped, or
	// an old one would serve a zone that is switched off.
	if (value.disabled) {
		marks.setFailed(zone.name, { hidden: hidden(), disabled: true });
		marks.setOlder(zone.name, null);
		snapshots.forget?.(zone.name);
		return;
	}
	const inService =
		held && held.disabled !== true && meta && meta.id === zone.id && meta.kind === value.kind && sameViews(meta.views, viewsOf(value));
	if (inService) {
		// A zone in service got a bad edit: its last good snapshot keeps serving. `since` is the first failed compile's, the reason the
		// latest one's (CLDMV/digby#98): an older reason can name a record that is gone.
		const before = marks.older().get(key);
		// `lan` is also true when this pass ends a hold on the zone and the zone's visibility can't be worked out (section 4.6, line 3 of the
		// table). The hold can be one with nothing to do with the bad edit (a save of a view list, say), so a zone can go LAN-only for a
		// pass it didn't need to: only clients outside the LAN get less, for a moment, until the edit is fixed or the visibility can be
		// worked out again. The LAN loses nothing: it is served the same older version either way.
		const lan = lanOf({
			zoneValue: value,
			rrsets,
			ranges,
			snapshot: held,
			meta,
			lan: before?.lan === true || situation.ends === true,
			now: visibility
		});
		marks.setFailed(zone.name, null);
		marks.setOlder(zone.name, {
			since: before?.since ?? new Date(situation.now ?? Date.now()).toISOString(),
			code: failure.code,
			message: failure.message,
			lan
		});
		return;
	}
	// No snapshot, a disabled one, or one the zone's kind or view list no longer fits: the zone has no usable version.
	marks.setFailed(zone.name, { hidden: hidden(), disabled: false });
	marks.setOlder(zone.name, null);
}
