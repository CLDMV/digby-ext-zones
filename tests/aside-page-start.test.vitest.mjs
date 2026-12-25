/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/aside-page-start.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#77, slice 2b, row P6: the page opened before the first pass has run. A file of its own: the
 * pass queue is held before the host starts.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEXT, cards, notices, shows, startRig, waitFor } from "./helpers/page-rig.mjs";

let rig;
beforeAll(async () => {
	rig = await startRig({ held: true });
}, 300_000);
afterAll(() => rig?.stop());

describe("before the first pass", () => {
	it("row P6: the page says Digby is still checking, and after the pass that no record is set aside", async () => {
		const page = await rig.open();
		await shows(page, notices, [TEXT.checking], "P6 before the first pass");
		expect(cards(page), "P6 cards").toEqual([]);
		// The state before the pass has gone out to the devices, so only a change of it is announced from here on.
		await waitFor(() => rig.pushed() > 0);
		expect(rig.pushed(), "P6 announced before the first pass").toBeGreaterThan(0);
		rig.release();
		await shows(page, notices, [TEXT.none], "P6 after the first pass");
	}, 120_000);
});
