/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/aside-page-readonly.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#77, slice 2b, row P9, the other half: a user who may only read sees the same cards as an
 * administrator, and no button. A file of its own: one process composes one renderer, for one identity.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testKeyIdentity } from "@cldmv/rummage/automation";
import { cards, shows, startRig } from "./helpers/page-rig.mjs";
import { EXPECTED, twoBadRecords, withoutDetails } from "./helpers/page-fixture.mjs";

let rig;
beforeAll(async () => {
	rig = await startRig({ identity: testKeyIdentity() });
	await twoBadRecords(rig);
}, 300_000);
afterAll(() => rig?.stop());

describe("a user who may only read", () => {
	it("row P9: sees the same cards as an administrator, and no button", async () => {
		const page = await rig.open();
		await shows(page, (at) => cards(at).map(withoutDetails), EXPECTED, "P9 cards for a reader");
		expect(page.querySelectorAll('button, [role="button"]').length, "P9 no button for a reader").toBe(0);
	}, 120_000);
});
