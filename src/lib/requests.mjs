/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/requests.mjs
 *	@Date: 2026-12-23T12:00:00-08:00 (1798056000)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T12:00:00-08:00 (1798056000)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The requests for a full compile pass (CLDMV/digby#85, #73, #92). `recompile` does not run the pass itself: it asks
 * the 250 ms job for one and waits for the answer. The job runs as this package's own work, with no caller, and never beside a tick.
 *
 * One object per activation, made by `activate`. `ask` is what the `recompile` leaf calls, `waiting` and `run` what the job calls,
 * `stop` what `deactivate` calls.
 */

import { answer } from "@cldmv/rummage/answer";

/** The 250 ms job: it runs the tick, or the pass the waiting requests asked for. */
export const CHANGED_JOB = "digby-ext-zones.compile.changed";

/** How many runs `ask` starts for one request. What is still waiting then is taken by the job's own timer. */
const STARTS = 3;

/** @param {unknown} [cause] - why the job could not be started */
const notReady = (cause) => answer("NOT_READY", "Digby is still starting. Try again in a few seconds.", { cause });

/**
 * @param {object} deps
 * @param {() => Promise<unknown>} deps.pass - starts one full pass, answering its results
 * @returns {{ ask(start: () => Promise<unknown>): Promise<unknown>, waiting(): boolean, run(): Promise<unknown>, stop(): void }}
 */
export function createRequests({ pass }) {
	let waiting = [];
	let stopped = false;
	const untaken = (request) => waiting.includes(request);

	/**
	 * Start the job until it has taken the request, `STARTS` times at most. A run can end without taking it (it was already under way, or it ran the tick in
	 * its last attempt after two conflicts), so it is started again. Only `stop` and a start that is rejected (no such job) refuse it.
	 * After `STARTS` runs it starts no more: the request stays on the list and the job's timer (every 250 ms) takes it. A job whose runs
	 * keep failing at once would otherwise be started in an endless loop that never lets the event loop go on.
	 * The first `start` is called before the first `await`.
	 */
	async function drive(request, start) {
		for (let starts = 0; starts < STARTS && untaken(request); starts++) {
			// Settled, not caught: a start that fails is data here (a throw where it is called is a rejection too).
			const [run] = await Promise.allSettled([new Promise((resolve) => resolve(start()))]);
			if (run.status === "rejected" && untaken(request)) {
				waiting = waiting.filter((other) => other !== request);
				request.reject(notReady(run.reason));
			}
		}
	}

	return {
		/**
		 * Ask for a full pass and wait for its results. The answer comes from the request, never from the job's run, which can end
		 * first (at its deadline).
		 * @param {() => Promise<unknown>} start - starts the job
		 */
		ask(start) {
			if (stopped) return Promise.reject(notReady());
			const request = Promise.withResolvers();
			waiting.push(request);
			void drive(request, start);
			return request.promise;
		},
		waiting: () => waiting.length > 0,
		/** Take every waiting request and answer them all with one pass. The answer never rejects, so the job never fails for it. */
		run() {
			const taken = waiting;
			waiting = [];
			const done = new Promise((resolve) => resolve(pass()));
			for (const request of taken) request.resolve(done);
			return Promise.allSettled([done]);
		},
		/** This activation is over: the requests no pass has taken are refused, and so is every later one. */
		stop() {
			stopped = true;
			for (const request of waiting) request.reject(notReady());
			waiting = [];
		}
	};
}

let active = null;

/**
 * Put in place what `activate` made. The object before it is stopped, should its `deactivate` not have come that far.
 * @param {ReturnType<typeof createRequests>} requests
 */
export function setRequests(requests) {
	active?.stop();
	active = requests;
}

/** `deactivate`: the object in place stops, and refuses every later request until the next `activate` sets a new one. */
export function stopRequests() {
	active?.stop();
}

/**
 * Ask the activation in place for a full pass (see {@link createRequests}). Before the first `activate` it is refused `NOT_READY`.
 * @param {() => Promise<unknown>} start - starts the job
 * @returns {Promise<unknown>}
 */
export function ask(start) {
	return active ? active.ask(start) : Promise.reject(notReady());
}
