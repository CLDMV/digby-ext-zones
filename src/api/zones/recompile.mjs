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
 * this package's own work, like the scheduler job it shares the code with.
 */

import { self } from "@cldmv/rummage/runtime";
import { compileAll } from "../../lib/compile-run.mjs";

/**
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, message?: string }>>}
 */
export default async function recompile() {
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
