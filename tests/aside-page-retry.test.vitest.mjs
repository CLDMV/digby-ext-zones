/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/aside-page-retry.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#77, slice 2b, row N13: the first read of the state fails while the device is online. A file of
 * its own: the renderer must never have read the state, and no pass may announce a change after it.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMAND, TEXT, cards, notices, shows, startRig } from "./helpers/page-rig.mjs";

const zone = "n13.example.com.";

let rig;
beforeAll(async () => {
	rig = await startRig();
	await rig.zone(zone);
	await rig.bad(zone);
	await rig.pass();
	// Nothing may be on its way to the device any more: an announcement would have the state read again by itself.
	await rig.announced();
	await rig.h.quiet();
}, 300_000);
afterAll(() => rig?.stop());

describe("the first read failed", () => {
	it("row N13: the read is tried again and the list appears without opening the page anew", async () => {
		let failed = 0;
		const off = rig.r.stub(COMMAND, () => {
			failed++;
			off();
			throw new Error("the read failed");
		});
		const page = await rig.open();
		await shows(page, (at) => cards(at).map((card) => card.fields.Name), [`t.${zone}`], "N13 the list after the read was tried again");
		await shows(page, notices, [TEXT.broken(1)], "N13 text on top");
		expect(failed, "N13 the first read failed").toBe(1);
	}, 120_000);
});
