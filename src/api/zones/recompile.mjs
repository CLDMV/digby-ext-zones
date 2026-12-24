/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/recompile.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T22:50:00-08:00 (1798008600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Slothlet leaf — exposed at `self.zones.recompile()`: run the persisted compile pass now — every stored zone compiled
 * from its rrset records, the snapshots recorded, and the serial the compiler computed (`nextSerial`) written back onto
 * each zone record whose content changed. The root leaf's debounce tick on `data:changed` runs the same pass; this leaf is
 * the explicit trigger (and the test seam that fires it deterministically). Not peer-published: the compile runs as
 * this package's own work.
 *
 * The pass runs in the 250 ms job, not here (CLDMV/digby#85, #73, #92): the leaf asks for it (src/lib/requests.mjs) and waits for
 * its results. So it saves serials whoever asked, never sees what the caller's action has not saved, and never runs beside that job's tick.
 * An action that has already written, or holds the database, is refused `RECOMPILE_AFTER_WRITE`: the pass would wait for it. An
 * action can't save anything after `recompile()` (`io-sealed`).
 */

import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { compileAll } from "../../lib/compile-run.mjs";
import { ZoneErrorCode } from "../../lib/errors.mjs";
import { ask, CHANGED_JOB } from "../../lib/requests.mjs";

/**
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, message?: string }>>}
 */
export default async function recompile() {
	// Only the stub host of tests/zones/recompile-settings-fault.test.vitest.mjs has no scheduler; a real host always has one.
	if (!self.host.scheduler) {
		return compileAll({
			query: (type) => self.host.records.query(type),
			apply: (mutation) => self.host.records.apply(mutation),
			// The leaf runs as this extension (an identity-scoped read, like check and visibility): the same
			// `privateRanges` table the tick compiles with.
			readSetting: (name) => self.host.settings.get(name),
			// Held until the action commits when one is open (see compileAll); `false` outside one, and the line is written at once.
			afterCommit: (fn) => self.host.actions?.afterCommit?.(fn) === true
		});
	}
	// WHO MAY COMPILE NOW. The pass has no caller, so this is the only check there is. A signed-in person must be an administrator
	// and not read-only. A call over an AI connection (MCP) is refused until the gateway has permission settings for each key
	// (CLDMV/rummage#757). `admin.write` knows no other kind of key: REST keys, once there are any, need their own refusal or setting
	// here (CLDMV/digby#102). With no caller (the host itself) it is allowed.
	if (self.host.caller()) await self.host.admin.write("zones.recompile");
	if (self.host.storage.writing()) {
		throw answer(ZoneErrorCode.RECOMPILE_AFTER_WRITE, "This action has already saved something or holds the database. Save first, then compile.");
	}
	const runJob = self.host.scheduler.run;
	// `outside` pauses the caller's deadline while it waits, and refuses a write the caller starts meanwhile.
	return self.host.actions.outside(() => ask(() => runJob(CHANGED_JOB)));
}
