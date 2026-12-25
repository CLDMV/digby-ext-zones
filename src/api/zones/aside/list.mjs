/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/aside/list.mjs
 *	@Date: 2026-12-23T21:57:51-08:00 (1798091871)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T21:57:51-08:00 (1798091871)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Slothlet leaf — exposed at `self.zones.aside.list({ zone })`: the stored records the last compile set aside
 * (CLDMV/digby#77), each with its reason, of one zone or without `zone` of all. It shows names and values, so it is not
 * published to peers and whoever may read the zone's records may read it, as with `zones.get`.
 */

import { asideRows } from "../../../lib/aside-state.mjs";

/**
 * @param {{ zone?: string }} [query] - one zone by name, in any spelling
 * @returns {Promise<object[]>} `{ zone, id, owner, type, view, source, code, message, field, where, beside? }`, sorted by zone
 *   and `id`; `[]` for a zone that isn't known. A name that can't be parsed throws, as with `zones.get`. Without `zone`, the
 *   stored zones and records whose name can't be read follow, with `zone: null`, `lost` and `stored`
 */
export default async function list({ zone } = {}) {
	return asideRows(zone);
}
