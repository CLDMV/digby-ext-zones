/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/import/parse.mjs
 *	@Date: 2026-11-30T08:37:44-08:00 (1796056664)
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
 * Slothlet leaf — exposed at `self.zones.import.parse`: parse a master file (RFC 1035) into a zone value and its
 * rrsets, pure and unpersisted (the persisting import is `self.zones.import.file`, digby#14). A thin leaf over the lib
 * (`src/lib/reader.mjs`); the wire codec reaches it only through the seam, which holds the surface the root leaf
 * captured at `activate()`. Called before activate, it refuses with `ZoneError WIRE_NOT_READY`.
 */
export { parseZoneFile as default } from "../../../lib/reader.mjs";
