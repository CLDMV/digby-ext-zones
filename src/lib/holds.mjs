/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/holds.mjs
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
 * @fileoverview The privacy switch (CLDMV/digby#13, section 4.7): when a save changes what a client outside the LAN may see
 * of a zone, the server is told before the record is written, so that no reply made from the moment the save returns uses the
 * old version for those clients. This file holds steps 1, 5 and 6 of that section: the zone's `validate` leaf asks for the hold
 * (`zoneWrite`), the rrset leaf does the same for a record write that turns an automatic zone private (`recordWrite`), the
 * commit callback marks the hold as committed and its zone as due now, the rollback callback releases it, and `expire` counts
 * a hold that was neither committed nor released after 15 minutes as committed.
 *
 * Everything here uses what `activate` captured (the server's `hold` and `release`, the host's `afterCommit` and `onRollback`)
 * and the numbers and zone names it was given, never `self`: the callbacks run after the call that made them. With nothing
 * captured, {@link activeHolds} answers null and the two `validate` leaves do what they did before.
 */

import { answer } from "@cldmv/rummage/answer";
import { createAddresses } from "./addresses.mjs";
import { defaultLog } from "./compile-run.mjs";
import { foldKey, forwardVisibility, zoneKeyOfRow } from "./compiler.mjs";
import { parsePrivateRanges } from "./private.mjs";
import { sameViews, viewsOf } from "./privacy.mjs";
import { zoneValueOf } from "./records.mjs";
import { commitHold, expireHolds, forgetHold, nextHoldNumber, placeHold } from "./state.mjs";

/** A hold that was neither committed nor released after this long counts as committed: the longest action takes 600 s (section 4.7). */
export const COMMITTED_AFTER = 15 * 60 * 1000;

/** What this activation captured, or null. */
let active = null;

/**
 * Put in place what `activate` made, or take it away with null (`deactivate`).
 * @param {ReturnType<typeof createHolds>|null} holds
 * @returns {void}
 */
export function setHolds(holds) {
	active = holds;
}

/**
 * `deactivate`: the holds in place stop, and refuse every save that needs a hold until the next `activate` sets a new object.
 * @returns {void}
 */
export function stopHolds() {
	active?.stop();
}

/**
 * What the `validate` leaves ask for holds, or null when nothing was captured (a unit test of the leaves, a host without the server).
 * @returns {ReturnType<typeof createHolds>|null}
 */
export function activeHolds() {
	return active;
}

/**
 * The refusal the save gets when the server refuses a hold.
 * @param {unknown} err
 * @returns {unknown} the answer to throw, or the error as it is when it isn't one of the server's refusals
 */
function refused(err) {
	if (err?.code === "BAD_HOLD" || err?.code === "HOLD_ENDED")
		return answer("NOT_READY", "Digby is still starting. Try again in a few seconds.");
	return err;
}

/**
 * Which value of a zone update counts, and for whom (section 4.7, first two rows of the table). The view list and the kind first:
 * their hold is for everyone, whatever else changed with them.
 * @param {object} before - the zone record as it stands
 * @param {object} after - the record with the write applied
 * @param {(name: string) => Promise<unknown>} readSetting
 * @returns {Promise<{ everyone: boolean, field: string }|null>}
 */
async function changeOf(before, after, readSetting) {
	const was = zoneValueOf(before);
	const now = zoneValueOf(after);
	if (was.kind !== now.kind) return { everyone: true, field: "kind" };
	if (!sameViews(viewsOf(was), viewsOf(now))) return { everyone: true, field: now.kind === "stub" ? "secondary.views" : "forward.views" };
	if (was.visibility !== now.visibility) return { everyone: false, field: "visibility" };
	if (was.privateAddresses !== now.privateAddresses) return { everyone: false, field: "privateAddresses" };
	if (now.kind !== "forward" && now.kind !== "stub") return null;
	// An automatic forward or stub zone turns private when its targets do: they are what its visibility derives from.
	const key = now.kind === "forward" ? "forward" : "secondary";
	const field = now.kind === "forward" ? "to" : "primaries";
	if (JSON.stringify(was[key]?.[field] ?? null) === JSON.stringify(now[key]?.[field] ?? null)) return null;
	const table = parsePrivateRanges((await readSetting("privateRanges")) ?? []).table;
	const effectiveBefore = forwardVisibility(was, table).effective;
	const effectiveAfter = forwardVisibility(now, table).effective;
	return effectiveAfter === "private" && effectiveBefore !== "private" ? { everyone: false, field: `${key}.${field}` } : null;
}

/**
 * Make the holds of one activation.
 * @param {object} deps
 * @param {string} deps.activation - this activation's id
 * @param {(args: { zone: string, activation: string, number: number, everyone: boolean }) => Promise<unknown>} deps.hold - the server's `snapshot.zones.hold`, captured at activate
 * @param {(args: { activation: string, number: number }) => Promise<unknown>} deps.release - the server's `snapshot.zones.release`, captured at activate
 * @param {(fn: () => void) => boolean} deps.afterCommit - `self.host.actions.afterCommit`, captured at activate: false outside a transactional action
 * @param {(fn: () => unknown) => boolean} deps.onRollback - `self.host.actions.onRollback`, captured at activate: false outside a transactional action
 * @param {(zone: string) => void} deps.due - makes a zone (folded) due now for the next tick
 * @param {(name: string) => Promise<unknown>} deps.readSetting - the captured own-settings read
 * @param {() => number} [deps.now] - a monotonic clock, in milliseconds (default `performance.now`)
 * @param {(message: string) => void} [deps.log] - the sink for the lines about a failed release and a save without a transaction
 * @returns {{ zoneWrite(args: object): Promise<void>, recordWrite(args: object): Promise<void>, expire(): void, stop(): void, addresses: ReturnType<typeof createAddresses> }}
 */
export function createHolds({
	activation,
	hold,
	release,
	afterCommit,
	onRollback,
	due,
	readSetting,
	now = () => performance.now(),
	log = defaultLog
}) {
	const addresses = createAddresses({ readSetting });

	/** Set by `stop`: this activation is over, and no save that needs a hold passes. */
	let stopped = false;

	/** Step 5: the save committed. The hold counts as committed, and its zone is compiled by the next job. */
	function commit(number) {
		notTaken.delete(number); // a caller that caught the refusal and committed anyway: the number is not a refusal's any more
		const zone = commitHold(number);
		if (zone !== null) due(zone);
	}

	/** The holds the server refused with one of its own refusals: it took nothing, so the rollback of the save has nothing to release. */
	const notTaken = new Set();

	/** Step 6: the save rolled back. Nothing was written, so the old version serves everyone again. */
	async function undo(number) {
		if (notTaken.delete(number)) return;
		try {
			await release({ activation, number });
			forgetHold(number);
			// catch-exempt: the release failed — logged; the hold counts as committed and its zone is due, so the next pass and the push after it end the hold
		} catch (err) {
			log(
				`the release of hold ${number} failed; it counts as committed and its zone is compiled by the next pass: ${err?.message ?? String(err)}`
			);
			commit(number);
		}
	}

	/**
	 * Step 1: the hold, asked for before the write. The callbacks of steps 5 and 6 are registered and the server is asked in one go, with no
	 * `await` between them.
	 * @param {{ zone: string, everyone: boolean, field: string, needed: boolean }} what - `needed`: a save that can't be held is refused
	 * @returns {Promise<void>}
	 */
	async function place({ zone, everyone, field, needed }) {
		// Stopped (zones is being switched off, or on again and not activated yet): refused first of all, before anything is registered or asked.
		if (stopped) throw answer("NOT_READY", "Digby is still starting. Try again in a few seconds.");
		const number = nextHoldNumber();
		const committing = afterCommit(() => commit(number));
		const rollingBack = onRollback(() => undo(number));
		if (committing !== true || rollingBack !== true) {
			// Outside a transactional action nothing says when the save is done, so no hold could end (section 4.7, "what it can't do").
			if (needed) throw answer("NO_TRANSACTION", "A privacy change needs a transaction, and this save ran without one.", { field });
			log(
				`a save that ${field === "name" ? "creates a zone" : "turns a zone private"} ran without a transaction, so the old version of "${zone}" stays in use until the next compile`
			);
			return;
		}
		placeHold({ number, zone, everyone, since: now() });
		try {
			await hold({ zone, activation, number, everyone });
		} catch (err) {
			// The refusal always goes on: the save is refused. Only the server's own refusals say it took nothing: the hold is forgotten
			// and the rollback of the save has nothing to release. After any other failure the server may have taken the hold, so the entry
			// stays: the rollback releases it (a release that works forgets it, one that fails commits it), a commit of the save makes it
			// committed and its zone due, and after 15 minutes `expire` counts it as committed.
			if (err?.code === "BAD_HOLD" || err?.code === "HOLD_ENDED") {
				forgetHold(number);
				notTaken.add(number);
			}
			throw refused(err);
		}
	}

	return {
		addresses,

		/**
		 * This activation is over (`deactivate`): from now on a save that needs a hold, or creates a zone, is refused `NOT_READY`, with nothing
		 * asked of the server. The object stays in place until the next `activate` puts a new one there, so the old version can't go on being
		 * served for a zone that turned private while zones was being switched off or on. `null` (nothing captured) stays "accept": no fresh
		 * copy of the leaves can meet the older server with nothing remembered, since rummage fixes the extension set at `init`
		 * (core.mjs:583), an update restarts the host (docs/updater.md, "Switch"), and switching zones off and on mounts the same files
		 * (core.mjs:1768-1773), whose plain imports (this file, with `active`) load once per process (docs/testing.md, "Sequential hosts").
		 */
		stop() {
			stopped = true;
		},

		/**
		 * A zone write the `validate` leaf has accepted (section 4.7): a creation holds for everyone; an update holds when it changes a
		 * value that counts. A delete holds nothing.
		 * @param {{ mutation: object, current: object|null, fields: object|undefined }} args - `fields`: what the lib rules normalized
		 * @returns {Promise<void>}
		 */
		async zoneWrite({ mutation, current, fields }) {
			if (mutation?.op === "delete" || fields === undefined) return;
			const after = { ...current, ...fields };
			const from = current ? zoneKeyOfRow(current) : null;
			const zone = fields.name === undefined && from !== null ? from : foldKey(after.name);
			// A row that stood under no name, or under another one (CLDMV/digby#120), becomes this zone now, like one that is created.
			if (from === null || zone !== from) return place({ zone, everyone: true, field: "name", needed: false });
			const change = await changeOf(current, after, readSetting);
			if (change !== null) await place({ zone, ...change, needed: true });
		},

		/**
		 * A record write the rrset `validate` leaf has accepted: it holds when the write turns an automatic zone private.
		 * @param {object} args - see {@link createAddresses}
		 * @returns {Promise<void>}
		 */
		async recordWrite(args) {
			if (!(await addresses.turns(args))) return;
			await place({ zone: args.zoneKey, everyone: false, field: "records", needed: false });
		},

		/** Called by the 250 ms job: holds that were neither committed nor released after 15 minutes count as committed, and their zones are due. */
		expire() {
			for (const zone of expireHolds(now(), COMMITTED_AFTER)) due(zone);
		}
	};
}
