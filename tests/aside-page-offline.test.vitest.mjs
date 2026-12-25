/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/aside-page-offline.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#77, slice 2b, rows N1 and N14: the page opened on a device that is offline and holds nothing.
 * A file of its own: the renderer must never have read the state.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TEXT, cards, notices, shows, startRig } from "./helpers/page-rig.mjs";

const zone = "n1.example.com.";

let rig;
beforeAll(async () => {
	rig = await startRig();
	await rig.zone(zone);
	await rig.bad(zone);
	await rig.pass();
	rig.r.setOnline(false);
}, 300_000);
afterEach(() => rig.closeAll());
afterAll(() => rig?.stop());

describe("opened offline with nothing held", () => {
	it("row N1: the page says the list can't be read, not that no record is set aside", async () => {
		const page = await rig.open();
		await shows(page, notices, [TEXT.unread], "N1 text on top");
		expect(cards(page), "N1 cards").toEqual([]);
	}, 120_000);

	it("row N14: back online, the list appears", async () => {
		const page = await rig.open();
		await shows(page, notices, [TEXT.unread], "N14 while offline");
		rig.r.setOnline(true);
		await shows(page, (at) => cards(at).map((card) => card.fields.Name), [`t.${zone}`], "N14 the list after coming back");
		await shows(page, notices, [TEXT.broken(1)], "N14 text on top");
	}, 120_000);
});
