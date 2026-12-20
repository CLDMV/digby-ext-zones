/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/compile.mjs
 *	@Date: 2026-11-25T14:22:25-08:00 (1795645345)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:46-08:00 (1797808186)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

import { answer } from "@cldmv/rummage/answer";
import { compileZone } from "../../lib/compiler.mjs";

/**
 * Slothlet leaf — exposed at `self.zones.compile`: compile a zone value and its rrsets into the frozen per-variant
 * snapshot. A thin leaf over the lib (`src/lib/compiler.mjs`); the wire codec reaches it only through the seam,
 * which holds the surface the root leaf captured at `activate()`. Called before activate, it refuses with
 * `ZoneError WIRE_NOT_READY`. The published surface takes the caller's `privateRanges` (the CIDR strings); the
 * compile pass's parsed `privateTable` is its own internal option, refused here.
 *
 * @param {object} zone - the zone value
 * @param {object[]} rrsets - the zone's rrset values or stored rows
 * @param {object|null} previous - the previous snapshot, or null
 * @param {{ now?: Date|number, preview?: boolean, privateRanges?: string[] }} [options] - `privateRanges` is the
 *   CIDR-string form every caller uses; the pass's parsed `privateTable` is its own internal option, refused here
 *   so the published surface stays the caller's (the Z2 r1 review's nit)
 * @returns {object} the frozen snapshot
 */
export default function compile(zone, rrsets, previous, options = {}) {
	if (options && options.privateTable !== undefined) {
		throw answer("invalid-request", "privateTable is the compile pass's internal form — pass privateRanges (the CIDR strings) instead", { field: "privateTable" });
	}
	return compileZone(zone, rrsets, previous, options);
}
