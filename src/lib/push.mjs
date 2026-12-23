/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/push.mjs
 *	@Date: 2026-12-23T00:00:00-08:00 (1798012800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T00:00:00-08:00 (1798012800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The push of the compiled zones to the server (CLDMV/digby#13, sections 4.1 and 4.6). {@link buildContainer}
 * makes the frozen container the server's `snapshot.zones.set` takes from the lib state, and {@link createPush} sends it
 * through the one queue the compile passes use, so a push never runs beside a pass and never sends half a set: nothing
 * goes out until a full pass of this activation has finished.
 */

import { defaultLog } from "./compile-run.mjs";
import { acknowledgeHolds, changes as changesOf, complete as completeNow, failures, older, settledHolds, snapshotNames, snapshotOf } from "./state.mjs";

/** How long a refused or failed push waits before the next one (the same 5 s the views push waits). */
const RETRY_MS = 5000;

/**
 * The container of section 4.1, from the lib state as it is now. A zone with a failed mark is in `failed` (or in `disabled`
 * when the mark says so) and never in `zones`, whatever snapshot it holds: a snapshot the zone no longer fits is left out.
 * Every list and every entry is frozen.
 * @param {{ activation: string, version: number }} args - the activation's id and the number of this push
 * @returns {{ version: number, activation: string, zones: object, failed: object[], disabled: object[], older: object[], settled: number[] }}
 */
export function buildContainer({ activation, version }) {
	const marks = failures();
	const zones = {};
	for (const key of snapshotNames()) {
		if (marks.has(key)) continue;
		zones[key] = snapshotOf(key);
	}
	const failed = [];
	const disabled = [];
	for (const [key, mark] of marks) (mark.disabled ? disabled : failed).push(Object.freeze({ zone: key, hidden: mark.hidden }));
	const behind = [];
	for (const [key, reason] of older()) {
		if (Object.hasOwn(zones, key))
			behind.push(Object.freeze({ zone: key, since: reason.since, code: reason.code, message: reason.message, lan: reason.lan }));
	}
	return Object.freeze({
		version,
		activation,
		zones: Object.freeze(zones),
		failed: Object.freeze(failed),
		disabled: Object.freeze(disabled),
		older: Object.freeze(behind),
		settled: Object.freeze(settledHolds())
	});
}

/**
 * The push (section 4.6). `run()` is called from the 250 ms job; it returns at once and never adds a second job.
 * @param {object} deps
 * @param {(container: object) => Promise<unknown>} deps.push - the server's `snapshot.zones.set`, captured at activate
 * @param {() => object} deps.container - makes the frozen container of what is held now
 * @param {() => number} [deps.changes] - how often a snapshot or mark changed (default: the lib state's)
 * @param {() => boolean} [deps.complete] - whether a full pass has finished in this activation (default: the lib state's)
 * @param {(job: () => Promise<void>) => Promise<unknown>} deps.enqueue - the queue the compile passes run in
 * @param {(numbers: number[]) => void} [deps.acknowledge] - drops the holds an accepted push named in `settled` (default: the lib state's)
 * @param {() => number} [deps.now] - a monotonic clock, in milliseconds (default `performance.now`: a wall clock set back would stop the pushes)
 * @param {(message: string) => void} [deps.log] - the sink for the line a refused push leaves
 * @returns {{ run(): void, stop(): void }}
 */
export function createPush({
	push,
	container,
	changes = changesOf,
	complete = completeNow,
	enqueue,
	acknowledge = acknowledgeHolds,
	now = () => performance.now(),
	log = defaultLog
}) {
	let stopped = false;
	let queued = false;
	let backoffUntil = 0;
	let last = null;

	/** One push of the container of now. A refusal or a throw is logged, and the set stays unpushed until after the backoff. */
	async function send() {
		const seen = changes();
		try {
			const sent = container();
			await push(sent);
			// The server ended the holds the push named with it: they are done here too. A refused push leaves them named for the next one.
			acknowledge(sent.settled ?? []);
			last = seen;
			backoffUntil = 0;
			// catch-exempt: the push was refused or failed — logged; the set stays unpushed and is sent again after the backoff
		} catch (err) {
			backoffUntil = now() + RETRY_MS;
			log(
				`the push of the compiled zones was refused or failed; it is sent again after ${RETRY_MS / 1000} s: ${err?.message ?? String(err)}`
			);
		}
	}

	/** The queued job: the checks of run() again, because an activation may have ended while it waited behind a pass. */
	async function job() {
		try {
			if (stopped || !complete() || changes() === last) return;
			await send();
		} finally {
			queued = false;
		}
	}

	return {
		run() {
			if (stopped || queued || (backoffUntil !== 0 && now() < backoffUntil) || !complete() || changes() === last) return;
			queued = true;
			void enqueue(job);
		},
		stop() {
			stopped = true;
		}
	};
}
