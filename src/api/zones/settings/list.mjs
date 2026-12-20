/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/settings/list.mjs
 *	@Date: 2026-10-31T21:58:46-07:00 (1793509126)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:47-08:00 (1797808187)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

import { protectedList } from "@cldmv/rummage/storage";
import { settings } from "../../../../sql/settings.mjs";

/**
 * Slothlet leaf — exposed at ext.<app>.zones.settings.list
 * (siblings reach it as self.settings.list).
 * Returns { key: { ...descriptor, current } } for every setting the
 * caller has read access to. Private settings the caller can't read
 * are silently omitted from the listing.
 */

// The leaf's own function node (see settings/get.mjs): a single top-level expression reads 0/0 in the suite's
// coverage however it is loaded (V8 reports the executed top-level range; the pipeline attributes nothing to the
// file). Same contract, same calls — a body of its own to attribute.
const list = protectedList(settings);

export default function settingsList() {
	return list();
}
