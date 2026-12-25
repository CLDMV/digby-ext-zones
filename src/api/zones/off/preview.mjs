/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/off/preview.mjs
 *	@Date: 2026-12-25T12:31:17-08:00 (1798230677)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T12:31:17-08:00 (1798230677)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Slothlet leaf — exposed at `self.zones.off.preview({ zone })`: what the editor says before it switches a zone off
 * (CLDMV/digby#13, digby#66). A read: nothing is written. A zone that is not stored answers null. A leaf and not part of the
 * save, because a save can't return a warning, and it would come too late.
 */

import { self } from "@cldmv/rummage/runtime";
import { foldKey } from "../../../lib/compiler.mjs";
import { offWarningOf } from "../../../lib/off.mjs";
import { requireZoneName, toAnswer } from "../../../lib/records.mjs";

/**
 * @param {{ zone: string }} what - the zone's name; anything else is refused `invalid-request` on the `zone` field
 * @returns {Promise<{ zone: string, warnings: Array<{ code: "ZONE_SWITCHED_OFF", reason: string, above: string|null, seconds: number|null, message: string }> }|null>}
 */
export default async function preview(what) {
	const { zone } = what ?? {};
	requireZoneName(zone);
	try {
		const key = foldKey(zone);
		const row = (await self.host.records.find("zone", { key }))[0] ?? null;
		if (!row) return null;
		const rows = await self.host.records.find("rrset", { zone: key });
		const privateRanges = await self.host.settings.get("privateRanges");
		const warning = await offWarningOf(row, rows, privateRanges, {
			zones: () => self.host.records.query("zone"),
			rrsetsOf: (of) => self.host.records.find("rrset", { zone: of })
		});
		return { zone: row.name, warnings: [warning] };
	} catch (err) {
		// The read command's answer boundary, as in `zones.visibility`: a refusal becomes an answer, a fault stays one.
		throw toAnswer(err);
	}
}
