/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/export/zone.mjs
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

/**
 * Slothlet leaf — exposed at `self.zones.export.zone`: export a zone value and its rrsets as one master file. A thin
 * leaf over the lib (`src/lib/export.mjs`); the wire codec reaches it only through the seam, which holds the surface the
 * root leaf captured at `activate()`. Called before activate, it refuses with `ZoneError WIRE_NOT_READY`.
 */
export { exportZone as default } from "../../../lib/export.mjs";
