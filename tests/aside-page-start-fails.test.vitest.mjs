/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/aside-page-start-fails.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#77, slice 2b, row N6: the first pass fails, the next one works. A file of its own: the pass
 * queue is held before the host starts.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asideStatus } from "../src/lib/aside-state.mjs";
import { TEXT, notices, shows, startRig, waitFor } from "./helpers/page-rig.mjs";

let rig;
beforeAll(async () => {
	rig = await startRig({ held: true });
}, 300_000);
afterAll(() => rig?.stop());

describe("the first pass fails", () => {
	it("row N6: the page says the zones couldn't be checked, and after the next pass that no record is set aside", async () => {
		const page = await rig.open();
		await shows(page, notices, [TEXT.checking], "N6 before the first pass");
		await waitFor(() => rig.pushed() > 0);
		expect(rig.pushed(), "N6 announced before the first pass").toBeGreaterThan(0);
		rig.h.ctl.failRead = () => true;
		const failedShown = shows(page, notices, [TEXT.checkFailed], "N6 after the failed pass");
		rig.release();
		await waitFor(() => asideStatus().failing);
		rig.h.ctl.failRead = null;
		await failedShown;
		// The tick tries again 5 s after the failure.
		await shows(page, notices, [TEXT.none], "N6 after the next pass");
	}, 120_000);
});
