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
 * runs from the root leaf's pinned scheduler jobs (the debounce tick, the boot compile) and from
 * `self.zones.recompile`; it is pure over injected `query` / `apply` so the unit suite runs it with no host.
 *
 * A zone that refuses to compile (an incomplete one — no apex NS yet, or a half-built import) does not fail the pass:
 * it is reported `{ ok: false, code }` and its last good snapshot (if any) stands — and the failure is LOGGED (the r2
 * review's M1: a serial write that does not land used to be swallowed silently, the stored serial left behind). Passes
 * run one after another (the r2 review's S6): a second pass — a recompile, a scheduler tick — queues behind the one in
 * flight, and a zone's snapshot is recorded only after its serial write succeeded. A zone whose record was removed
 * loses its snapshot, and its orphaned rrsets are tombstoned as this package's own server write (the r3 review's
 * S-new-3) — the record rules refuse a re-create of the zone's name until the sweep has run.
 */

import { compileZone, foldKey } from "./compiler.mjs";
import { parsePrivateRanges } from "./private.mjs";
import { ZoneError, ZoneErrorCode } from "./errors.mjs";
import { zoneValueOf } from "./records.mjs";
import { snapshotOf, setSnapshot, snapshotNames, dropSnapshot } from "./state.mjs";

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

/** The lib state's snapshot store, as {@link compileAll}'s `snapshots` shape. */
const libSnapshots = { get: snapshotOf, set: setSnapshot, names: snapshotNames, forget: dropSnapshot };

/**
 * The default sink for the pass's operational lines (an `ok:false` write, orphaned rrsets): the host's console, best
 * effort — a throwing logger must not fail the pass. Injectable as {@link compileAll}'s `log` for the suite.
 * @param {string} message
 */
function defaultLog(message) {
	try {
		(console.warn ?? console.error ?? console.log).call(console, `[digby-ext-zones] ${message}`);
		// catch-exempt: the logger — a throwing logger must not take the pass down
	} catch {
		/* a throwing logger must not take the pass down */
	}
}

/** The pass in flight, so passes run one after another (the r2 review's S6) — a recompile and a scheduler tick queue. */
let _queue = Promise.resolve();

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
 * @param {{ get(name: string): object|null, set(name: string, snapshot: object): void, names?: () => string[],
 *   forget?: (name: string) => void }} [opts.snapshots] - the snapshot store (default: the lib state); `names` and
 *   `forget` turn on the deleted-zone snapshot sweep (the r2 review's S7)
 * @param {(message: string) => void} [opts.log] - the operational-line sink (default: console.warn)
 * @param {(name: string) => Promise<unknown>} [opts.readSetting] - the captured own-settings read (the root leaf
 *   hands `context.storage.settings.get` captured at activate — the jobs are not wrapped in `lockCaller`, so
 *   `self.host.settings.get` must not be used there, §10.8; the `recompile` leaf runs in a call, so it hands
 *   `self.host.settings.get`): the pass reads `privateRanges` at its start, a
 *   rejected read faulting the pass
 * @param {string[]} [opts.zones] - the zones to compile, by name or folded key (the tick's dirty-zones pass, the r3
 *   review's M7.6): only these zone records are compiled, and the removed-zone sweep covers only these keys. Default
 *   (and the boot compile and `recompile`): every stored zone — the full pass stays the authority.
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, message?: string }>>}
 *   one entry per zone record, in store order
 */
export async function compileAll({ query, apply, find, options = {}, snapshots = libSnapshots, log = defaultLog, zones, readSetting } = {}) {
	const run = () => compileAllOnce({ query, apply, find, options, snapshots, log, zones, readSetting });
	// The previous pass's failure must not poison the queue: the next pass runs whatever happened to the last one.
	// catch-exempt: the queue chain — the pass reference is the queue's own runner; its body is compileAllOnce, whose catches are checked
	const gated = _queue.then(run, run);
	// catch-exempt: the queue chain — the previous pass's failure must not poison the next one
	_queue = gated.then(
		() => {},
		() => {}
	);
	return gated;
}

/**
 * The pass itself, serialized by {@link compileAll}.
 * @param {object} opts - as {@link compileAll}
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, fault?: boolean, error?: unknown, message?: string }>>}
 */
async function compileAllOnce({ query, apply, find, options, snapshots, log, zones, readSetting }) {
	const zoneRows = await query("zone");
	// THE PRIVATE-RANGE READ (CLDMV/digby#64 §10.8): at the start of every pass, through the captured own-settings
	// read. A rejected read is a fault — the throw rejects the pass, the tick keeps everything dirty and retries
	// with the backoff. The table's warnings are the pass's to report: an entry that does not parse is skipped with
	// BAD_PRIVATE_RANGE, an empty table is NO_PRIVATE_RANGES (§15.2).
	let privateTable = [];
	if (typeof readSetting === "function") {
		// The schema default is the CALLER's to apply (rummage resolves stored → app-pinned default → null): the pass
		// applies its own `[]`, so an unpinned, unstored setting is the empty table — never NOT_A_LIST (MF3).
		const parsed = parsePrivateRanges((await readSetting("privateRanges")) ?? []);
		for (const warning of parsed.warnings) log(`the private-range table: ${warning.code}${warning.reason ? ` (${warning.reason})` : ""}: ${warning.message}`);
		privateTable = parsed.table;
	}
	// The dirty-zones filter (the r3 review's M7.6): a tick's pass compiles only the zones the change announcements
	// named. Absent, the pass is the full one — the boot compile and `recompile` — which stays the authority.
	const only = Array.isArray(zones) && zones.length > 0 ? new Set(zones.map((z) => foldKey(z))) : null;
	// The rrsets are grouped by zone ONCE (the r2 review's S5): a zone's records come out of the map, not out of a
	// filter over the whole table per zone. THE DIRTY PASS READS BY ZONE (the r4 review's M11): with a keyed reader,
	// each dirty zone's rows come from `find("rrset", { zone })` — the stored zone field IS the folded form (the r2
	// review's S5) — never a full read of the rrset table with a `foldKey` per row, which cost O(total rows) per pass
	// in zones' own code however few zones were dirty.
	const byZone = new Map();
	let rrsetRows;
	if (only && typeof find === "function") {
		const keyed = await Promise.all([...only].map(async (key) => [key, await find("rrset", { zone: key })]));
		rrsetRows = [];
		for (const [key, rows] of keyed) {
			const list = Array.isArray(rows) ? rows : [];
			byZone.set(key, list);
			rrsetRows.push(...list);
		}
	} else {
		rrsetRows = await query("rrset");
		for (const rr of rrsetRows) {
			const key = foldKey(rr.zone);
			let list = byZone.get(key);
			if (!list) byZone.set(key, (list = []));
			list.push(rr);
		}
	}
	const results = [];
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
		try {
			const snap = compileZone(zoneValueOf(zone), mine, previous, { ...options, privateTable });
			// THE VISIBILITY LOG (§10.5): each change of effective visibility, with its reason, against the in-memory
			// previous snapshot — after a restart the first compile logs the current state as "initial", not a flip
			// (the in-memory previous is gone; the persisted stub carries none).
			if (snap.visibility) {
				const before = previous && typeof previous === "object" ? previous.visibility?.effective ?? null : null;
				if (before === null) log(`zone "${zone.name}" visibility: ${snap.visibility.effective} (${snap.visibility.reason}) (initial)`);
				else if (before !== snap.visibility.effective) log(`zone "${zone.name}" visibility ${before} → ${snap.visibility.effective} (${snap.visibility.reason})`);
			}
			// Changed: the serial moved, or the fingerprint did (a first compile stores the fingerprint; a disabled
			// zone's content is the empty one). A snapshot that carries no serial changes only by its fingerprint,
			// and its write carries none either — the pass never writes a serial for one.
			const serialOf = snap.serial !== undefined && snap.serial !== null;
			const changed = (serialOf ? snap.serial !== zone.serial : false) || snap.fingerprint !== zone.fingerprint;
			if (changed) {
				const res = await apply({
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
					base: { ...zone }
				});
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
			snapshots.set(zone.name, snap);
			results.push({ zone: zone.name, ok: true, serial: snap.serial, changed });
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
			if (classifyPassError(err) === "refusal") {
				log(`the compile pass could not persist zone "${zone.name}" (${err.code}): ${err?.message ?? String(err)}`);
				results.push({ zone: zone.name, ok: false, code: err.code, message: err?.message ?? String(err) });
			} else {
				log(`the compile pass hit an operational fault persisting zone "${zone.name}" — it stays dirty and is retried: ${err?.message ?? String(err)}`);
				results.push({ zone: zone.name, ok: false, fault: true, error: err, message: err?.message ?? String(err) });
			}
		}
	}
	// A zone that is no longer stored (its record was tombstoned) loses its snapshot, and its orphaned rrsets are
	// TOMBSTONED as this package's own server write (the r3 review's S-new-3): a zone remove does not cascade at the
	// remove, so the pass finishes it — a re-create of the zone's name would otherwise silently re-adopt the stale
	// records and serve them (the record rules refuse the re-create until this sweep has run, ZONE_HAS_ORPHANS). The
	// rrsets are named in the log as they go. Under the dirty-zones filter the sweep covers only the zones this pass
	// was asked for; the full pass (boot, `recompile`) sweeps everything.
	const stored = new Set(zoneRows.map((z) => foldKey(z.name)));
	const canSweep = typeof snapshots.names === "function" && typeof snapshots.forget === "function";
	const swept = canSweep ? (only ? [...only].filter((key) => !stored.has(key)) : snapshots.names().filter((key) => !stored.has(key))) : [];
	const orphans = rrsetRows.filter((rr) => !stored.has(foldKey(rr.zone)) && (!only || only.has(foldKey(rr.zone))));
	let tombstoned = 0;
	let sweepRefused = 0;
	let sweepFaulted = 0;
	for (const rr of orphans) {
		try {
			const res = await apply({ recordType: "rrset", op: "delete", id: rr.id });
			if (!res || (res.status !== "tombstoned" && res.status !== "noop" && res.status !== "applied")) {
				// The same classification the catch below runs (the r4 review's M2, the nit: consistent, not a bare
				// log line) — an unexpected status is thrown into it, and (unreachable today: the store answers
				// applied/tombstoned/noop or throws) it is a fault the retry can outlive.
				throw new Error(`the tombstone did not land (status ${JSON.stringify(res?.status ?? null)})`);
			}
			tombstoned++; // the tombstone LANDED — the only shape the final log counts as tombstoned (the r5 review's N2)
			// catch-exempt: the sweep's fault is classified by the shared predicate — a refusal reports and clears, a fault stays dirty and is retried (B3, M2)
		} catch (err) {
			log(`the removed-zone sweep could not tombstone the orphaned rrset ${rr.id} ("${rr.name}" in ${rr.zone}): ${err?.message ?? String(err)}`);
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
	if (orphans.length > 0) {
		const parts = [`${tombstoned} orphaned rrset record${tombstoned === 1 ? "" : "s"} tombstoned`];
		if (sweepRefused > 0) parts.push(`${sweepRefused} refused`);
		if (sweepFaulted > 0) parts.push(`${sweepFaulted} faulted`);
		log(`${parts.join(", ")} (their zone was removed — the r3 review's S-new-3)`);
	}
	for (const key of swept) {
		if (typeof snapshots.names === "function" && typeof snapshots.forget === "function") snapshots.forget(key);
	}
	return results;
}
