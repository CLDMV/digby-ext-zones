/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/page-fixture.mjs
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
 * @fileoverview The two set-aside records that rows P9 look at, and the cards a page shows for them: the same for an
 * administrator and for a user who may only read, so both halves of the row compare with this.
 */

import { REASON } from "./page-rig.mjs";

export const ZONE = "p9.example.com.";

/** Store a zone with two bad records and run a pass over it. */
export async function twoBadRecords(rig) {
	await rig.zone(ZONE);
	await rig.bad(ZONE, `a.${ZONE}`, { view: "lan" });
	await rig.bad(ZONE, `b.${ZONE}`);
	await rig.pass();
}

/** What a card shows apart from its `Details`. */
export const withoutDetails = ({ title, fields }) => {
	const { Details, ...rest } = fields;
	return { title, fields: rest };
};

export const EXPECTED = [
	{ title: REASON.ttl, fields: { Name: `a.${ZONE}`, Type: "TXT", Zone: ZONE, For: "only: lan" } },
	{ title: REASON.ttl, fields: { Name: `b.${ZONE}`, Type: "TXT", Zone: ZONE, For: "all devices" } }
];
