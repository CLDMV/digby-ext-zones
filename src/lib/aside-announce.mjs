/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/aside-announce.mjs
 *	@Date: 2026-12-24T00:00:00-08:00 (1798099200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-24T00:00:00-08:00 (1798099200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Telling devices that the list of set-aside records changed (CLDMV/digby#77). The announcement carries no
 * content: a device that shows the list reads it again. The 250 ms job calls `run`, which returns at once. It announces
 * when the state's `version` isn't the one last announced. A version counts as announced once the call has succeeded
 * and the job's action it was made in has committed (an announcement made in an action goes out at its commit), so one
 * that fails, or is rolled back with its action, is sent again.
 */

import { asideStatus } from "./aside-state.mjs";
import { defaultLog } from "./compile-run.mjs";

/** How long a failed announcement waits before the next one. */
const RETRY_MS = 5000;

/**
 * @param {object} deps
 * @param {() => unknown} deps.announce - tells the devices
 * @param {(fn: () => void) => boolean} [deps.afterCommit] - `self.host.actions.afterCommit`; false outside an action
 * @param {() => number} [deps.version] - the state's version now
 * @param {() => number} [deps.now]
 * @param {(message: string) => void} [deps.log]
 * @returns {{ run(): void, stop(): void }}
 */
export function createAsideAnnounce({ announce, afterCommit, version = () => asideStatus().version, now = () => performance.now(), log = defaultLog }) {
	/** The version last announced; none after start, so the first one always goes out. */
	let announced = null;
	let busy = false;
	let stopped = false;
	let retryAt = 0;

	return {
		run() {
			if (stopped || busy) return;
			const sending = version();
			if (sending === announced || now() < retryAt) return;
			busy = true;
			let sent = false;
			let committed = false;
			const count = () => {
				if (sent && committed) announced = sending;
			};
			// Asked for before the call, in the same turn: an action that has ended takes no callback.
			const inAction =
				afterCommit?.(() => {
					committed = true;
					count();
				}) === true;
			if (!inAction) committed = true;
			// Settled, not caught: a failed announcement is data here (a throw where it is called is a rejection too).
			void Promise.allSettled([Promise.resolve().then(() => announce())]).then(([outcome]) => {
				busy = false;
				if (outcome.status === "rejected") {
					retryAt = now() + RETRY_MS;
					log(`devices could not be told that the list of set-aside records changed; it is tried again after ${RETRY_MS / 1000} s: ${outcome.reason?.message ?? String(outcome.reason)}`);
					return;
				}
				sent = true;
				count();
			});
		},
		stop() {
			stopped = true;
		}
	};
}
