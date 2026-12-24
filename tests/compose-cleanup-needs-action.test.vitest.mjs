/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-cleanup-needs-action.test.vitest.mjs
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
 * @fileoverview Why the clean-up of a requested pass is an action of its own (CLDMV/digby#85). A probe leaf of the row's copy of the
 * package runs the compile pass with the zones' record functions, outside every action, and the pass is held at its first delete while
 * a restore brings the removed zone back. Row 23 describes harm on purpose: if it ever turns red by itself, the store has gained a
 * protection and the row can go.
 */

import { describe, expect, it } from "vitest";
import { outcome, withHost } from "./helpers/recompile-host.mjs";

const GONE = "gone.example.com.";

/** Remove the zone, hold the probe pass at its first delete, restore it, let the pass end. Answers what is stored then. */
async function restoreAtFirstDelete(h, withItem) {
	await h.ready(GONE);
	const records = h.rrsets(GONE).length;
	const snap = await h.snapshot();
	await h.drop(GONE);
	const gate = h.firstDelete();
	const run = outcome(h.t.api.zones.probe.cleanup(withItem));
	await gate.reached;
	await h.restore(snap);
	gate.go();
	expect((await run).error).toBeUndefined();
	return { records, after: { zone: h.zone(GONE) !== undefined, records: h.rrsets(GONE).length } };
}

describe("the clean-up needs an action of its own", () => {
	it("row 23: with no action of its own it deletes the records a restore has just brought back", () =>
		withHost({}, async (h) => {
			const { after } = await restoreAtFirstDelete(h, false);
			expect(after, "R23: the restored records are gone").toEqual({ zone: true, records: 0 });
		}), 120_000);

	it("row 24: with an action of its own the restored zone and records stay", () =>
		withHost({}, async (h) => {
			const { records, after } = await restoreAtFirstDelete(h, true);
			expect(after, "R24: the restored records stay").toEqual({ zone: true, records });
		}), 120_000);
});
