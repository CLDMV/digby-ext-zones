/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/check.mjs
 *	@Date: 2026-11-30T08:48:38-08:00 (1796057318)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:46-08:00 (1797808186)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Slothlet leaf — exposed at `self.zones.check(name)`: check one stored zone — every compiler refusal reported per
 * owner group, the four warnings beside them (`src/lib/check.mjs` is the lib; the rules are the compiler's). A
 * switched-off zone also carries the warning `zones.off.preview` gives, last (`src/lib/off.mjs`). A zone
 * that is not stored answers `null` (a getter, not a command). Not published: the host's surface, like the record
 * leaves (digby#14).
 */

import { recordsOfZone } from "../../lib/state.mjs";
import { self } from "@cldmv/rummage/runtime";
import { foldKey, zoneByKey } from "../../lib/compiler.mjs";
import { checkZone } from "../../lib/check.mjs";
import { offWarningOf, storeOf } from "../../lib/off.mjs";
import { rrsetValueOf, zoneValueOf } from "../../lib/records.mjs";

/**
 * @param {string} name - the zone's name
 * @returns {Promise<{ zone: string, ok: boolean, errors: Array<{ code: string, owner?: string, type?: number, view?: string|null, message: string }>, warnings: Array<...> }|null>} the check result, or null when the zone is not stored
 */
export default async function check(name) {
	if (typeof name !== "string" || name.length === 0) return null;
	const key = foldKey(name);
	const found = zoneByKey(await self.host.records.find("zone", { key }));
	if (!found) return null;
	const { readable: rows, damaged } = await recordsOfZone(key, self.host.records);
	// The raw `privateRanges` setting — the leaf runs as this extension (an identity-scoped read), the table the
	// check's warnings and the visibility report derive from.
	const privateRanges = await self.host.settings.get("privateRanges");
	const result = checkZone(zoneValueOf(found.zone), rows.map((row) => ({ ...rrsetValueOf(row), id: row.id })), {
		privateRanges,
		damaged: found.damaged ? found.stored : null,
		unread: rows.filter((row) => damaged.has(row.id)).map((row) => [row, damaged.get(row.id)])
	});
	if (found.zone.disabled !== true) return result;
	const warning = await offWarningOf(found.zone, rows, privateRanges, storeOf(self.host.records));
	return { ...result, warnings: [...result.warnings, warning] };
}
