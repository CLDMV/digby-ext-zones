/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/ip.mjs
 *	@Date: 2026-12-22T00:00:00-08:00 (1797926400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T00:00:00-08:00 (1797926400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A pure IP-literal check for the zone compiler (CLDMV/digby#62). `node:net` is on the network audit's
 * refused list, so `ipFamily` answers 4, 6 or 0 the way `isIP` does, with no import. It takes no zone id: `%` is
 * refused here as well (the forwarder check refuses it before this is called).
 */

/**
 * Is `text` a dotted-quad IPv4 literal: four decimal octets 0-255, no leading zeros, nothing else?
 * @param {string} text
 * @returns {boolean}
 */
function isV4(text) {
	const parts = text.split(".");
	if (parts.length !== 4) return false;
	for (const part of parts) {
		if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return false;
		if (Number(part) > 255) return false;
	}
	return true;
}

/**
 * Is `text` an IPv6 literal: 1-4 hex digits per group, at most one `::`, an optional dotted IPv4 tail standing for
 * the last two groups, eight groups in all (`::` stands for one or more zero groups)?
 * @param {string} text
 * @returns {boolean}
 */
function isV6(text) {
	if (!text.includes(":") || /[^0-9a-fA-F:.]/.test(text)) return false;
	let body = text;
	let groups = 0;
	if (text.includes(".")) {
		const at = text.lastIndexOf(":");
		if (!isV4(text.slice(at + 1))) return false;
		groups = 2;
		// Keep the colon that ends the head, so `::1.2.3.4` leaves `::` and `1::1.2.3.4` leaves `1::`.
		body = text.slice(0, at + 1);
		if (!body.endsWith("::")) body = body.slice(0, -1);
	}
	const halves = body.split("::");
	if (halves.length > 2) return false;
	const sides = halves.map((side) => (side === "" ? [] : side.split(":")));
	for (const side of sides) {
		for (const group of side) if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return false;
		groups += side.length;
	}
	return halves.length === 2 ? groups <= 7 : groups === 8;
}

/**
 * The IP family of a literal: 4, 6, or 0 when it is neither.
 * @param {unknown} text
 * @returns {0|4|6}
 */
export function ipFamily(text) {
	if (typeof text !== "string" || text.length === 0 || text.includes("%")) return 0;
	if (isV4(text)) return 4;
	return isV6(text) ? 6 : 0;
}
