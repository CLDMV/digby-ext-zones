/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/zones.mjs
 *	@Date: 2026-10-31T21:58:46-07:00 (1793509126)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:48-08:00 (1797808188)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/*
 * @cldmv/digby-ext-zones — the NODE half's root leaf. The ext-host mounts this package's
 * src/api tree at ext.<app>.zones (filename-matches-folder flatten:
 * this file's exports land on the mount root). Sibling leaves reach each other
 * through slothlet's `self` — never by raw import (a raw import is a SECOND
 * module instance outside composition).
 *
 * Storage: this scaffold wires the storage tiers. If you don't need
 * persistence, delete sql/ and the setupSettings call below — the
 * extension still works without them.
 */

import { self } from "@cldmv/rummage/runtime";
import { setupSettings } from "@cldmv/rummage/storage";
import { settings as _settingsSchema } from "../../../sql/settings.mjs";
// Uncomment when you have tables to query:
// import { eq } from "@cldmv/rummage/storage";
// import { someTable } from "../../../sql/schema.mjs";
import { setWire } from "../../lib/codec.mjs";
import { foldKey, zoneKeyOfRecord, zoneKeyOfRow } from "../../lib/compiler.mjs";
import { randomUUID } from "node:crypto";
import { compileAll, enqueue, isConflict } from "../../lib/compile-run.mjs";
import { createHolds, setHolds, stopHolds } from "../../lib/holds.mjs";
import { CHANGED_JOB, createRequests, setRequests, stopRequests } from "../../lib/requests.mjs";
import { buildContainer, createPush } from "../../lib/push.mjs";
import { clearSnapshots, epoch, pendingHold } from "../../lib/state.mjs";
import { setFailing } from "../../lib/aside-state.mjs";
import { createAsideAnnounce } from "../../lib/aside-announce.mjs";

/** The compile cadence (the r4 review's M11): the tick is a real DEBOUNCE with a maximum wait — a dirty zone compiles
 * once the writes have been quiet for `QUIET_MS`, and no later than `MAX_WAIT_MS` after the first unserved mark, even
 * under constant writes. The quiet window is GLOBAL (DB4): one shared debounce over the org's writes, not one per
 * zone — a mark on any zone stamps it, so a zone whose own writes stopped can still wait the full 5 s while another
 * zone keeps being written. So a sustained import compiles a zone at most once every 5 s (one serial bump, one zone
 * version, one push to the org), not once per 250 ms poll. */
const QUIET_MS = 250;
/** The debounce's maximum wait: how long after the first UNSERVED mark a compile may still be held off, quiet
 * or not — a sustained import cannot starve a compile past this. The window is GLOBAL (one shared debounce). */
const MAX_WAIT_MS = 5000;
/** How long a failed pass waits before the tick retries it — at most one retry every 5 s while it keeps failing
 * (the r3 review's S-new-5; the dirty zones stay dirty, so the retry needs no new record write). */
const RETRY_MS = 5000;
/** The boot job's name (the changed job's is `CHANGED_JOB`, src/lib/requests.mjs) — the harness fires them by name, and `deactivate` cancels both. */
const BOOT_JOB = "digby-ext-zones.compile.boot";

/**
 * The tick the changed job runs: one pass when something changed — ONLY the zones the change announcements named
 * (the r3 review's M7.6; the full pass stays the authority at boot and on `recompile`) — and only when the DEBOUNCE
 * says so (the r4 review's M11): a dirty zone compiles once the writes have been quiet for `QUIET_MS`, and no later
 * than `MAX_WAIT_MS` after the first UNSERVED mark — the quiet window is GLOBAL (DB4), one shared debounce over the
 * org's writes rather than one per zone, so a zone whose own writes stopped can still wait the full 5 s while another
 * zone keeps being written. A burst of writes coalesces into one compile a quiet 250 ms later, and a sustained import
 * cannot compile more often than once every 5 s.
 * The dirty state is cleared only when a pass SUCCEEDS. A pass that rejects (a store not ready, an apply that throws)
 * stays dirty and is retried by the next tick, at most one retry every `RETRY_MS` while it keeps failing, the failure
 * logged (the r3 review's S-new-5 — the old tick cleared the flag first, so a failed pass waited for the next record
 * write). So does a zone the pass reports as an OPERATIONAL FAULT (digby#59 part 3, the r2 review's S1): the pass
 * resolved, but a zone it could not persist — an apply rejection, a store error, a TypeError from a broken wire leaf —
 * stays dirty and is retried with the same backoff, never forgotten the moment the pass resolves. A zone the pass
 * REFUSES (`ok: false` with a code — the zone's own data saying no) is not a fault: the pass ran, the zone's next
 * record write re-marks it.
 *
 * The zone keys arrive from the data:changed listener — {@link compileTick.markDirty}, which records the changed
 * row's zone key — and a pass the announcements name nothing for (the boot tick's) compiles everything. Exported for
 * the unit suite (the debounce and retry shape is lib-adjacent and the root leaf is the one place it lives); activate
 * is the only production caller.
 *
 * A zone that is DUE NOW (CLDMV/digby#13, section 4.7: the commit of a save that needs a hold, a hold that counts as committed by
 * itself) is compiled by the next tick whatever the debounce and the back-off say, in a pass of its own that covers only the due
 * zones and changes nobody else's back-off. A due zone that still has a committed hold no pass has settled, because its pass had a
 * fault or rejected, is due again 5 s later.
 *
 * THE ROLLBACK (CLDMV/digby#90). The tick takes a zone off its list when the pass succeeded, but the job's action commits only
 * afterwards, so a pass whose action is rolled back (a deadline, a database error, a refused commit) left nothing stored for the
 * zones it served. A zone is off the list only once the action that served it has committed: each pass asks `onRollback` for a
 * callback before it reads anything, and when the action is rolled back the callback puts back everything the pass took, the dirty
 * zones, the full-pass mark, the zones due now and the window of the first unserved mark. Marks that came in meanwhile stay. Rummage runs the
 * callback before it repeats the handler (src/ext-host/action.mjs `runUndo`, called before `attempt` answers a restart), so a
 * conflict restart finds the lists already full. A rollback that is not a restart waits the usual `RETRY_MS` before the zones are
 * tried again, with one line for the whole attempt; a conflict restart a pass met (its answer or its rejection carries the gate's
 * `action-conflict`) waits for nothing. The callback gets no reason from the host, so a restart no pass saw (the commit itself
 * refused and restarted the action) is treated as any other rollback: nothing is lost, the repeat waits the 5 s.
 *
 * @param {{ run(zones?: string[], opts?: { due?: boolean }): Promise<unknown>, readRow(type: string, id: string): Promise<object|null>, log?(message: string): void, now?(): number, pending?(zone: string): boolean, onRollback?(fn: () => unknown): boolean }} deps - `run`
 *   is the pass (its argument the dirty zones, absent for all); `readRow` reads the changed record (`records.get`, the
 *   tombstone included); `log` the failure line (default console.warn); `now` the clock (tests pin it); `pending` whether a
 *   zone (folded) has a committed hold no pass has settled (default: the lib state's); `onRollback` the host's
 *   `self.host.actions.onRollback`, captured at activate (default: none, as outside an action: it answers false)
 * @returns {{ tick(): Promise, markDirty(frame: object): void, due(zone: string): void, isDirty(): boolean }} — `tick` always answers a
 *   promise (a no-op tick a resolved one)
 */
export function compileTick({
	run,
	readRow,
	log = (message) => void (console.warn ?? console.error ?? console.log).call(console, `[digby-ext-zones] ${message}`),
	now = () => Date.now(),
	pending = pendingHold,
	onRollback = () => false,
	failed = () => {}
} = {}) {
	const dirty = { all: true, zones: new Set(), retryAfter: 0, firstMark: null, lastMark: 0 };
	/** The zones due now (folded) → the time they may run: 0 at once, or 5 s after a pass that left their hold standing. */
	const dueAt = new Map();
	/**
	 * THE CONFLICT RESTART. The tick runs inside the job's action, and when something commits between the action's first read and its
	 * first write, the write fails with `action-conflict`: rummage rolls the attempt back and runs the job's handler AGAIN at once,
	 * whatever the handler did with the error (rummage src/ext-host/action.mjs:645-700, 821-836; the gate raises it at
	 * src/lib/storage/tx-gate.mjs:324, and refuses every later statement of the attempt with the same error). In the pass of the due zones
	 * that is not a fault: the zones are due now again, and the marks the pass served (its zones' dirty marks and the window of the first
	 * unserved mark) are put back by the function `asFound` returns, so the repeated handler (or, with no action around it, the next tick)
	 * does the same work at once instead of waiting for a back-off. The ordinary pass is as it always was, and does not run in an attempt
	 * whose due pass met a conflict.
	 */
	const asFound = () => {
		const was = { zones: [...dirty.zones], first: dirty.firstMark };
		return () => {
			for (const zone of was.zones) dirty.zones.add(zone);
			dirty.firstMark = dirty.firstMark === null ? was.first : was.first === null ? dirty.firstMark : Math.min(dirty.firstMark, was.first);
		};
	};
	/** What one tick call (one attempt of the job's action) knows: whether a pass of it met a conflict restart, whether the rollback was logged, and whether it set a back-off. */
	const newAttempt = () => ({ conflict: false, logged: false, backedOff: false });
	/**
	 * What a pass takes off the lists when it starts (see the rollback paragraph above): taken BEFORE it clears anything.
	 * @param {{ all?: boolean, due?: string[] }} [extra]
	 */
	const take = ({ all = false, due = [] } = {}) => ({ all, zones: [...dirty.zones], first: dirty.firstMark, retryAfter: dirty.retryAfter, due });
	/**
	 * The action was rolled back: everything the pass took is on the lists again, and what came in meanwhile is kept (a union, the
	 * older window). A conflict restart (a pass of this attempt met one) is repeated at once, so nothing waits and the back-off a
	 * faulted pass set is taken off; any other rollback waits `RETRY_MS`, for the regular pass and for the zones due now. It must not throw.
	 */
	const putBack = (attempt, taken) => {
		if (taken.all) dirty.all = true;
		for (const zone of taken.zones) dirty.zones.add(zone);
		if (taken.first !== null) dirty.firstMark = dirty.firstMark === null ? taken.first : Math.min(dirty.firstMark, taken.first);
		const t = now();
		const at = attempt.conflict ? 0 : t + RETRY_MS;
		for (const zone of taken.due) dueAt.set(zone, Math.min(dueAt.get(zone) ?? at, at));
		if (attempt.conflict) {
			dirty.retryAfter = taken.retryAfter;
			return;
		}
		dirty.retryAfter = Math.max(dirty.retryAfter, at);
		attempt.backedOff = true;
		// The regular pass takes no due zones; a due pass rolled back says nothing about it.
		if (taken.due.length === 0) failed();
		if (attempt.logged) return;
		attempt.logged = true;
		log(`the compile pass was rolled back with its action; what it served is on the list again and is tried after ${RETRY_MS / 1000} s`);
	};
	/** Ask the host for the callback, before the pass reads anything (an action that has ended takes no more). False outside an action: nothing is put back. */
	const guard = (attempt, taken) => onRollback(() => putBack(attempt, taken)) === true;
	/** Whether a pass's answer (its results, or its rejection) says the job's action met a conflict restart. */
	const conflicted = (outcome) =>
		outcome.status === "rejected"
			? isConflict(outcome.reason)
			: Array.isArray(outcome.value) && outcome.value.some((r) => r?.conflict === true || isConflict(r?.error));
	/** The pass of the due zones, or null when none is ready; its promise answers `true` when the pass met a conflict restart. It touches neither the dirty zones nor the back-off, and a conflict puts everything back. */
	const runDue = (attempt) => {
		if (dueAt.size === 0) return null;
		const t = now();
		const ready = [...dueAt].filter(([, at]) => at <= t).map(([zone]) => zone);
		if (ready.length === 0) return null;
		for (const zone of ready) dueAt.delete(zone);
		const restore = asFound();
		guard(attempt, take({ due: ready }));
		// The due pass serves the dirty marks of its own zones, so a created zone (due and dirty by the same save) is compiled once by the
		// tick, not twice in a row. A mark that lands while the pass runs is a new mark, and a zone the pass did not compile gets its
		// mark back below.
		const served = ready.filter((zone) => dirty.zones.delete(zone));
		if (!dirty.all && dirty.zones.size === 0) dirty.firstMark = null;
		const keep = (zones) => {
			if (zones.length === 0) return;
			const wasClean = !dirty.all && dirty.zones.size === 0;
			for (const zone of zones) dirty.zones.add(zone);
			// What the pass could not compile is compiled by the regular pass once the quiet window has passed, as before the privacy
			// switch: no back-off here, so a created zone is never made to wait 5 s for a first attempt that went wrong.
			const t = now();
			if (wasClean) {
				dirty.firstMark = t;
				dirty.lastMark = t;
			}
		};
		// A zone whose hold the pass did not settle (a fault in it, a rejected pass) is due again after the same 5 s as any other.
		const again = () => {
			const at = now() + RETRY_MS;
			for (const zone of ready) if (pending(zone) && !dueAt.has(zone)) dueAt.set(zone, at);
		};
		// The pass is settled, not caught: its rejection is data here, and the zones are asked for again by `again`.
		// `run` is started from a promise so that a throw where it is called is a rejection too, and `again` still runs.
		return Promise.allSettled([Promise.resolve().then(() => run(ready, { due: true }))]).then(([outcome]) => {
			if (conflicted(outcome)) {
				// A conflict restart (see `asFound`): the zones are due now again and every mark is back, nothing is logged.
				attempt.conflict = true;
				restore();
				for (const zone of ready) dueAt.set(zone, 0);
				return true;
			}
			again();
			if (outcome.status === "fulfilled") {
				// A zone the pass reports with a fault (or does not report) keeps its mark; the regular pass retries it.
				const done = new Set(
					Array.isArray(outcome.value)
						? outcome.value.filter((r) => r?.ok === true && !r.fault && typeof r.zone === "string").map((r) => foldKey(r.zone))
						: []
				);
				keep(served.filter((zone) => !done.has(zone)));
			} else keep(served);
			if (outcome.status === "rejected")
				log(
					`the compile pass of the zones due now failed; they are tried again after ${RETRY_MS / 1000} s: ${outcome.reason?.message ?? String(outcome.reason)}`
				);
		});
	};
	const api = {
		due(zone) {
			dueAt.set(zone, 0);
		},
		// `tick` is handed to the scheduler as a bare function, so it reaches its own parts through `api`, never `this`.
		// The pass of the due zones comes first. When it met a conflict restart of the job's action (see `asFound`) the regular pass does not run
		// in that attempt: every statement after the conflict is refused, so it would only collect refusals and set a back-off that the repeated
		// handler then meets. With no due zone the tick is the regular pass alone, as before the privacy switch.
		tick() {
			const attempt = newAttempt();
			const duePass = runDue(attempt);
			if (duePass === null) return api.regular(attempt);
			return duePass.then((conflict) => (conflict === true ? undefined : api.regular(attempt)));
		},
		// Named `tick` so the catch-exempt pins of the debounced pass keep the function they were approved under.
		regular: function tick(attempt = newAttempt()) {
			// A no-op tick (nothing dirty, the backoff holding the retry off, or the debounce holding the compile
			// until the writes go quiet) still answers a resolved promise, so every caller chains the same way.
			if (!dirty.all && dirty.zones.size === 0) return Promise.resolve();
			if (dirty.retryAfter && now() < dirty.retryAfter) return Promise.resolve(); // backing off — the next tick past 5 s retries
			// THE DEBOUNCE (the r4 review's M11): hold the compile while the writes have not been quiet for
			// `QUIET_MS` — unless the first UNSERVED mark is `MAX_WAIT_MS` old, the maximum wait. The
			// boot state (no mark yet) runs at once.
			if (dirty.firstMark !== null) {
				const t = now();
				const quiet = t - dirty.lastMark >= QUIET_MS;
				const waited = t - dirty.firstMark >= MAX_WAIT_MS;
				if (!quiet && !waited) return Promise.resolve();
			}
			const all = dirty.all;
			const zones = [...dirty.zones];
			// Asked for BEFORE anything is taken off the lists: the action's rollback puts it all back (see the rollback paragraph above).
			guard(attempt, take({ all }));
			dirty.all = false;
			dirty.zones.clear();
			// The marks this pass serves are served: a mark landing DURING the pass starts a fresh window.
			dirty.firstMark = null;
			// The fulfilled branch (digby#59 part 3, the r2 review's S1): the pass resolved, but the zones it reports
			// with fault:true — an apply rejection, a store error, a TypeError from a broken wire leaf — could not be
			// persisted, so they stay dirty and the backoff holds the retry off, exactly as for a rejected pass. A
			// refusal is not a fault: the zone's own next record write re-marks it.
			const keepFaultedDirty = (results) => {
				if (conflicted({ status: "fulfilled", value: results })) attempt.conflict = true;
				const faulted = Array.isArray(results) ? results.filter((r) => r?.fault) : [];
				if (faulted.length === 0) {
					// A pass that was still running when its action was rolled back (a deadline) answers after the rollback set its back-off: that stays.
					if (!attempt.backedOff) dirty.retryAfter = 0;
					return;
				}
				// Only the FAULTED zones are re-marked (digby#59 part 3, the r2 review's D6): a full pass's retry would
				// recompile the healthy zones too, and a healthy zone's next record write re-marks it anyway.
				for (const f of faulted) {
					try {
						dirty.zones.add(foldKey(f.zone));
						// catch-exempt: the listener's mark-all posture — a zone name that cannot fold marks everything dirty; a missed retry must not happen
					} catch {
						dirty.all = true; // a zone name that cannot fold marks everything — a missed retry must not happen
					}
				}
				dirty.retryAfter = now() + RETRY_MS;
				dirty.firstMark = null;
				log(`the compile pass reported ${faulted.length} operational fault${faulted.length === 1 ? "" : "s"} (${faulted.map((f) => f.zone).join(", ")}); the zones stay dirty and the next tick retries them`);
			};
			// catch-exempt: the tick's onRejected — the pass rejected: everything it was asked for stays dirty and is retried with the backoff
			return run(all ? undefined : zones).then(keepFaultedDirty, (err) => {
				if (isConflict(err)) attempt.conflict = true;
				else failed();
				// The pass rejected: everything it was asked for stays dirty, and the backoff holds the retry off
				// for one interval. The debounce window resets with it — the next tick past the backoff retries
				// unconditionally, at most one retry every `RETRY_MS` while it keeps failing.
				dirty.all = dirty.all || all;
				for (const key of zones) dirty.zones.add(key);
				dirty.retryAfter = now() + RETRY_MS;
				dirty.firstMark = null;
				log(`the compile pass failed; it stays dirty and the next tick retries it: ${err?.message ?? String(err)}`);
			});
		},
		// The data:changed listener: the frame is content-free ({ type, scopeId, ids? }), so the changed row's zone key
		// is read from the store — one `records.get` per id, the tombstone included (a removed zone's own frame names
		// its id, and the sweep must run for it). A row that cannot be read marks everything dirty — a missed zone key
		// must not become a missed compile. The frame's arrival stamps the debounce window (the r4 review's M11):
		// quiet is measured from the last mark, the maximum wait from the first UNSERVED one.
		markDirty(frame) {
			if (frame?.type !== "zone" && frame?.type !== "rrset") return;
			const t = now();
			if (dirty.firstMark === null) {
				dirty.firstMark = t;
				dirty.lastMark = t;
			} else {
				dirty.lastMark = t;
			}
			const ids = Array.isArray(frame.ids) && frame.ids.length > 0 ? frame.ids : null;
			if (!ids) {
				dirty.all = true;
				return;
			}
			for (const id of ids) {
				Promise.resolve()
					.then(() => readRow(frame.type, id))
					.then((row) => {
						// An rrset's zone key is its `zone` field; a zone row names itself. A tombstone row carries both
						// as they were (the removed zone's own frame must still mark its key, for the sweep).
						const key = frame.type === "rrset" ? zoneKeyOfRecord(row) : zoneKeyOfRow(row);
						if (key !== null) dirty.zones.add(key);
						else dirty.all = true;
					})
					// The chain's own rejection is handled HERE, terminally: a row that cannot be read, or a zone key
					// that cannot be folded, marks everything dirty — a missed zone key must not become a missed
					// compile, and nothing is left unhandled.
					// catch-exempt: the listener's mark-all — a row that cannot be read marks everything dirty; a missed zone key must not become a missed compile
					.catch(() => {
						dirty.all = true;
					});
			}
		},
		// The privateRanges change's entry point (§10.8): every zone dirty, the debounce window stamped like any
		// mark — the next quiet tick runs the FULL pass, whatever the change announcements named.
		markAll() {
			const t = now();
			if (dirty.firstMark === null) dirty.firstMark = t;
			dirty.lastMark = t;
			dirty.all = true;
		},
		isDirty: () => dirty.all || dirty.zones.size > 0
	};
	return api;
}

/**
 * The body of the 250 ms job (the scheduler runs it as one action): the holds that were neither committed nor released after 15 minutes
 * count as committed first, so their zones are due in this tick; then the tick; then the push, which returns at once. The job's answer is
 * the tick's, so the scheduler (and the composed suites) await the pass. Exported for the unit suite.
 *
 * A `recompile` that waits gets its full pass here INSTEAD of the tick, and the tick's lists and back-off stay as they are. Not in the
 * attempt after two conflicts, which holds the database (`writing`): the pass's own small actions would join it, so the tick runs and
 * the request waits for the next run.
 *
 * `announce` tells the devices that the list of set-aside records changed (src/lib/aside-announce.mjs); like the push it returns at once.
 * @param {{ holds: { expire(): void }, tick: { tick(): Promise<unknown> }, push: { run(): unknown }, announce?: { run(): unknown }, requests?: { waiting(): boolean, run(): Promise<unknown> }, writing?: () => boolean }} parts
 * @returns {Promise<unknown>}
 */
export function changedJob({ holds, tick, push, announce, requests, writing = () => false }) {
	holds.expire();
	const pass = requests?.waiting() && !writing() ? requests.run() : tick.tick();
	push.run();
	announce?.run();
	return pass;
}

/** This activation's teardown: the data:changed subscription, its two scheduler jobs, its push and its announcements. */
const _offs = [];
let _bootJob = null;
let _changedJob = null;
let _push = null;
let _announce = null;

export function activate(context) {
	// Wire this extension's settings declaration to its storage scope so the
	// sibling leaves at src/api/zones/settings/*.mjs can resolve what they
	// validate against + which scope to read/write. Must run before any
	// cross-extension call into our settings leaves.
	setupSettings({ settings: _settingsSchema, scope: context.storage, extId: context.extId });

	// Capture the wire extension's surface into the codec seam (src/lib/codec.mjs). The wire extension (manifest
	// `requires: ["@cldmv/digby-ext-wire"]`) is mounted and activated BEFORE this leaf runs. `self` is in-call-only —
	// activate is a call, so this is the one place `self.wire` resolves; the seam holds the capture and every lib read
	// resolves it per call. Fail fast, loudly, with the surface named: a missing or unpublished wire extension is a
	// mount-time error, not a decode-time one (the same pattern the server extension's activate uses).
	let wire;
	try {
		wire = self.wire;
	} catch (err) {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — reading its surface (self.wire) failed (${err?.message ?? err}). Is wire in the app, and does this package declare it in its package.json dependencies?`
		);
	}
	// A host that never mounted wire (the fixture host whose manifest drops `requires`) reads `self.wire` as undefined
	// INSIDE a composed extent — the off-extent refusal is the branch above, this one is the undefined surface — so
	// name it before setWire's shape check, which would only say "must be an object" (the server extension's activate
	// has the same second branch).
	if (typeof wire?.errors?.is !== "function") {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — self.wire.errors.is is ${wire === undefined ? "undefined" : typeof wire?.errors?.is}, not a function: the wire surface is not mounted or does not publish errors.is`
		);
	}
	// THE BOOT PROBE: setWire's shape check reads properties, and property READS are not gated — so it alone guards
	// against two surfaces it cannot tell apart, and one real cross-extent call at boot catches both at mount time
	// (compose-probe-refused / compose-probe-standin drive the two branches). A wire whose manifest stopped publishing
	// a required leaf still hands zones a function object whose every CALL is refused (PERMISSION_DENIED) at decode
	// time — the probe's call is refused first, naming the unpublished leaf. And a stand-in surface (published,
	// callable) answers whatever it likes — the probe's answer check refuses anything but the codec's own predicate
	// answer. `errors.is` on a plain Error is a pure read-side call (it answers false and touches nothing) that must
	// go through the publication gate AND answer false.
	let probe;
	try {
		probe = wire.errors.is(new Error("digby-ext-zones boot probe"));
	} catch (err) {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — the errors.is leaf refused the boot probe call (${err?.message ?? err}). Is wire's manifest still publishing errors.is?`
		);
	}
	if (probe !== false) {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — the errors.is boot probe answered ${String(probe)} for a plain Error, not false: the captured surface is not the wire codec's`
		);
	}
	// setWire fails fast on a wrong-shaped surface (a missing or mistyped leaf), BEFORE replacing the capture.
	setWire(wire);

	// THE PERSISTED COMPILE, PINNED AT ACTIVATE (CLDMV/digby#55; the r2 review's M1). Every write to the `zone`/`rrset`
	// records is announced content-free on the framework bus after it commits; a burst of writes coalesces into one
	// compile pass (every stored zone compiled from its rrsets, the serial and content fingerprint the compiler
	// computed written back — src/lib/compile-run.mjs). The pass runs from a job registered HERE, at activate — NOT
	// from a job the listener registers: a scheduler job registered inside a caller's flow is pinned to that caller for
	// its whole lifetime (the host records the registration's verified caller — rummage#119), and a pass running under
	// a signed-in caller cannot write the serial (the zone record's own rule admits only this package's uncalled
	// server work — that was the r1 review's swallowed `SERIAL_SERVER_WRITTEN`). Activate runs with no verified
	// caller, so both jobs are this package's own server work forever, and the listener below only marks the changed
	// zones dirty. The changed job is an `every` tick — the fixed 250 ms poll behind the tick's real debounce (the r4
	// review's M11: a dirty zone compiles once the writes have been quiet for `QUIET_MS`, and no later than
	// `MAX_WAIT_MS` after the first unserved mark — the window is GLOBAL, one shared debounce over the org's writes,
	// so a sustained import compiles at most once every 5 s) — and the boot job is the first tick, so the
	// snapshots a consumer reads exist without a first write. Everything the jobs and the listener touch is
	// captured here at entry — `self` is in-call-only, a stored closure has none.
	clearSnapshots();
	// What the tick says of its regular pass counts only while this activation is the one.
	const startEpoch = epoch();
	const recordsQuery = self.host.records.query;
	const recordsFind = self.host.records.find;
	const recordsApply = self.host.records.apply;
	const recordsGet = self.host.records.get;
	const schedulerEvery = self.host.scheduler.every;
	const schedulerOnce = self.host.scheduler.once;
	// THE SETTINGS READER (CLDMV/digby#64 §10.8): the pass reads `privateRanges` through
	// `context.storage.settings.get` captured HERE — the jobs run with no verified caller, where
	// `self.host.settings.get` would throw. The `run` closure below carries it into every pass.
	const settingsGet = context.storage.settings.get;
	// THE PUSH TARGET (CLDMV/digby#13, section 4.6): the server extension (manifest `requires`) is mounted and activated
	// BEFORE this leaf runs, after the codec, whose error comes first. `self` is in-call-only, so the capture is here.
	const serverSet = self.server?.snapshot?.zones?.set;
	if (typeof serverSet !== "function") {
		throw new Error(
			"digby-ext-zones requires the @cldmv/digby-ext-server extension — self.server.snapshot.zones.set is not a function: the server is not mounted or does not publish it to zones"
		);
	}
	// THE HOLD TARGETS (section 4.7): the server's two other leaves and the host's two action callbacks, captured here for the same reason.
	const serverHold = self.server.snapshot.zones.hold;
	const serverRelease = self.server.snapshot.zones.release;
	const afterCommit = self.host.actions?.afterCommit;
	const onRollback = self.host.actions?.onRollback;
	if (typeof serverHold !== "function" || typeof serverRelease !== "function") {
		throw new Error(
			"digby-ext-zones requires the @cldmv/digby-ext-server extension — self.server.snapshot.zones.hold and release are not functions: the server is not mounted or does not publish them to zones"
		);
	}
	if (typeof afterCommit !== "function" || typeof onRollback !== "function") {
		throw new Error("digby-ext-zones needs the host's self.host.actions.afterCommit and onRollback — the host does not publish them");
	}
	// What a requested pass needs (src/lib/requests.mjs): a small action for each write, and whether the job's attempt holds the database.
	const actionRun = self.host.actions.run;
	const writing = self.host.storage.writing;
	// The full pass (no `zones`) is what the boot tick and a requested pass run; the tick's passes carry the dirty zones,
	// whose rows the pass reads by the stored folded `zone` field through the keyed read (the r4 review's M11) —
	// never a full read of the rrset table per tick.
	const run = (zones, extra = {}) =>
		compileAll({
			...extra,
			query: (type) => recordsQuery(type),
			find: (type, filter) => recordsFind(type, filter),
			get: (type, id) => recordsGet(type, id),
			apply: (mutation) => recordsApply(mutation),
			readSetting: (name) => settingsGet(name),
			afterCommit,
			...(zones ? { zones } : {})
		});
	// The tick body: one pass when something changed — only the zones the announcements named — nothing otherwise; a
	// pass that rejects stays dirty and is retried with the 5 s backoff (the r3 review's S-new-5). The boot compile is
	// the first tick (through the boot job's 0 ms timer), and a tick that finds nothing dirty is a no-op.
	const tickState = compileTick({
		run,
		readRow: (type, id) => recordsGet(type, id),
		onRollback,
		failed: () => {
			if (epoch() === startEpoch) setFailing();
		}
	});

	// THE OWN-SETTINGS SUBSCRIPTION (§10.8): a `privateRanges` change marks every zone dirty on the compile tick, so a
	// new table recompiles and re-derives visibility and the stripped copies without a record write. The subscription
	// is on the SLOTHLET bus (`self.slothlet.event`), which carries the host's `settings:changed:<owner>` emits; a
	// package's own settings event is allowed to it without a manifest `subscribes` entry. `self` is in-call-only —
	// both surfaces are captured at activate.
	const settingsOwner = self.host.settings.owner();
	const settingsOff = self.slothlet.event.on(`settings:changed:${settingsOwner}`, ({ key }) => {
		if (key === "privateRanges") tickState.markAll();
	});
	if (typeof settingsOff === "function") _offs.push(settingsOff);
	// THE PUSH (section 4.6): this activation's id, and a counter of its pushes. The push goes out through the queue the
	// passes use, once a full pass of this activation has finished, and only when something changed since the last one.
	const activation = randomUUID();
	let version = 0;
	_push?.stop();
	const push = createPush({ push: serverSet, container: () => buildContainer({ activation, version: ++version }), enqueue });
	_push = push;
	// THE ANNOUNCEMENT (digby#77): devices are told, without any content, that the list of set-aside records changed, and read it again.
	const stateChanged = self.host.state.changed;
	_announce?.stop();
	const announce = createAsideAnnounce({ announce: () => stateChanged("zone-aside", { scopeId: "" }), afterCommit });
	_announce = announce;
	// The privacy switch: the validate leaves ask for their holds through it, and the commit of a save makes its zone due now.
	const holds = createHolds({
		activation,
		hold: serverHold,
		release: serverRelease,
		afterCommit,
		onRollback,
		due: (zone) => tickState.due(zone),
		readSetting: (name) => settingsGet(name)
	});
	setHolds(holds);
	// The full pass `recompile` asks for: it only reads in the job's action, and each serial write and the clean-up are small actions.
	const requests = createRequests({
		pass: () => run(undefined, { item: (fn) => actionRun("digby-ext-zones.compile", fn) })
	});
	setRequests(requests);
	// The 250 ms job runs the tick and returns ITS promise (the scheduler never overlaps a job with itself, and the composed
	// suites await the pass through it); `push.run()` returns at once and never adds a second job.
	_changedJob = schedulerEvery(QUIET_MS, () => changedJob({ holds, tick: tickState, push, announce, requests, writing }), { name: CHANGED_JOB });
	_bootJob = schedulerOnce(0, tickState.tick, { name: BOOT_JOB });
	// The subscription is on the EXT-HOST BUS — `context.events.on` — because that is the bus the record apply's
	// `data:changed` goes out on (emitHost: the ext-host's own listeners hear every emit whatever its addressee).
	// slothlet's own event bus (`self.slothlet.event.on`) carries the host's framework-bus emits
	// (`settings:changed:<owner>`, `action:settled`), not the record changes. The listener only marks the changed
	// rows' zone keys dirty (the r3 review's M7.6 — the tick compiles only those): no scheduler registration happens
	// inside a caller's flow, so nothing here pins a caller.
	_offs.push(context.events.on("data:changed", (frame) => tickState.markDirty(frame)));

	// Reading own settings (fast — the storage tier directly, no access check for self):
	// const theme = await context.storage.settings.get("theme");
	// Reading own custom tables:
	// const rows = await context.storage.db.select().from(someTable).all();

	// The page's live state (manifest `state`): the renderer reads it through ctx.data.
	context.commands.register("zones.aside.state", self.zones.aside.state);
}

export function deactivate() {
	// Tear down anything not auto-disposed: the data:changed subscription and this activation's two jobs (the host
	// scheduler is shared across extensions — its jobs are not cancelled at an extension's deactivate, only at host
	// shutdown).
	while (_offs.length) _offs.pop()?.();
	// The requests no pass has taken are answered `NOT_READY` before their job goes.
	stopRequests();
	_bootJob?.cancel();
	_bootJob = null;
	_changedJob?.cancel();
	_changedJob = null;
	// A push that is queued when zones is switched off must not go out afterwards.
	_push?.stop();
	_push = null;
	_announce?.stop();
	_announce = null;
	// Once zones is off the leaves refuse every save that needs a hold (`NOT_READY`) until the next activation: a privacy save in the
	// time between this and the unmount (or between the mount and the next activate) would otherwise go through with no hold. The holds that are open stay on the server on purpose: releasing them would send the old
	// version back out for the names a privacy save held. Until zones is switched on again, clients outside the LAN get SERVFAIL for those
	// names (everyone gets it for a hold made for everyone), and the rest of the last pushed set is served as it was. The first full push of
	// the next activation ends them (design 4.7, step 8); there is nothing more to do here.
	// If the next activate throws before it sets a new object, this stopped one stays and keeps refusing: it fails closed.
	stopHolds();
}
