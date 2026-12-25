/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/aside-page-refused.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#77, slice 2b, row P5: the first read of the state is refused. A file of its own: the renderer
 * must never have read the state.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMAND, TEXT, cards, notices, shows, startRig } from "./helpers/page-rig.mjs";

let rig;
beforeAll(async () => {
	rig = await startRig();
	await rig.pass();
}, 300_000);
afterAll(() => rig?.stop());

describe("the first read refused", () => {
	it("row P5: the page says the list can't be read, not that no record is set aside", async () => {
		let asked = 0;
		rig.r.stub(COMMAND, () => {
			asked++;
			throw Object.assign(new Error("refused"), { code: "PERMISSION_DENIED" });
		});
		const page = await rig.open();
		await shows(page, notices, [TEXT.unread], "P5 text on top");
		expect(asked, "P5 the read was asked for").toBeGreaterThan(0);
		expect(cards(page), "P5 cards").toEqual([]);
	}, 120_000);
});
