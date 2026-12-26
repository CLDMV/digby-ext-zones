/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/get.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
 * Slothlet leaf — exposed at `self.zones.get(name)`: one stored zone record by name (case-insensitive), with the
 * rrset records stored in it attached under `rrsets` — the zone view's one read. A zone that is not stored answers
 * `null` (a getter, not a command).
 */

import { self } from "@cldmv/rummage/runtime";
import { foldKey, readZoneRows } from "../../lib/compiler.mjs";
import { asideCount, safeText } from "../../lib/aside-state.mjs";
import { recordsOfZone } from "../../lib/state.mjs";

/**
 * @param {string} name - the zone's name
 * @returns {Promise<object|null>} the zone record (fields, `id`, `rowVersion`, `serial`) with `rrsets` attached (and `aside`, the number of records set aside,
 *   when there is one), or null
 */
export default async function get(name) {
	if (typeof name !== "string" || name.length === 0) return null;
	const key = foldKey(name);
	// By the index on `key`. A stored zone without a readable key stands under its name (CLDMV/digby#120) and isn't in that
	// index, so only a name the index gives nothing for reads every zone.
	let found = readZoneRows(await self.host.records.find("zone", { key }));
	if (found.readable.length === 0) found = readZoneRows(await self.host.records.query("zone"));
	const zone = found.readable.find((z) => foldKey(z.name) === key) ?? null;
	if (!zone) return null;
	const rrsets = (await recordsOfZone(key, self.host.records)).readable;
	const aside = asideCount(zone.name, zone.id);
	// A damaged zone stands under its key; `damaged` is the name as it is stored, made safe to show (CLDMV/digby#120).
	const hurt = found.damaged.get(zone.id);
	return { ...zone, rrsets, ...(aside > 0 ? { aside } : {}), ...(hurt ? { damaged: safeText(hurt.name) } : {}) };
}
