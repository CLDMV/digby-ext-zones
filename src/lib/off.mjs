/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/off.mjs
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
 * @fileoverview The warning before a zone is switched off (CLDMV/digby#13, digby#66). A switched-off zone is answered as if it
 * weren't there, so whoever switches it off is told where its names are looked up then. Worked out from what is stored alone:
 * no DNS question is asked, which would send the name.
 */

import { TYPE } from "./codec.mjs";
import { answersItself, below, foldKey, isTtl, readZoneRows, ttlOf, zoneKeyOfRow } from "./compiler.mjs";
import { visibilityNow } from "./privacy.mjs";
import { recordsOfZone } from "./state.mjs";
import { rowOwnerKey, rrsetValueOf, zoneValueOf } from "./records.mjs";

/**
 * The closest enabled stored zone above a name. A damaged zone stands under its key; one with no readable name or key is left out.
 * @param {string} key - the name, folded
 * @param {object[]} zones - the zone rows as `readZoneRows` gives them
 * @returns {object|null}
 */
function closestAbove(key, zones) {
	let found = null;
	for (const zone of zones) {
		if (zone.disabled !== true && below(key, zoneKeyOfRow(zone)) && (found === null || below(zoneKeyOfRow(zone), zoneKeyOfRow(found)))) found = zone;
	}
	return found;
}

/**
 * What the zone above delegates of a zone: NS records at a name at, below or between, never at its own name, in any view.
 * (At a wildcard name the compiler refuses them.) A row whose name can't be read is served nowhere, so it hands nothing on.
 * @param {string} key - the zone's name, folded
 * @param {string} aboveKey - the name of the zone above, folded
 * @param {object[]} rows - the rrset rows of the zone above
 * @returns {"all"|"part"|null} `"all"`: every name of the zone; `"part"`: only names below it
 */
function delegationOf(key, aboveKey, rows) {
	let found = null;
	for (const row of rows) {
		if (row.type !== TYPE.NS) continue;
		const stored = rowOwnerKey(row);
		if (stored === null) continue;
		const owner = stored.slice(aboveKey.length + 1);
		if (!below(owner, aboveKey)) continue;
		if (owner === key || below(key, owner)) return "all";
		if (below(owner, key)) found = "part";
	}
	return found;
}

/** The longest time a device may keep what it has of this zone, in seconds, or null when the times aren't ours. */
function longestKept(zone, rows) {
	if (!answersItself(zone.kind)) return null;
	const times = [ttlOf(zone), ...rows.map((row) => row.ttl)].filter((ttl) => typeof ttl === "number" && isTtl(ttl));
	return times.length > 0 ? times.reduce((longest, ttl) => Math.max(longest, ttl)) : null;
}

/** A time in the largest unit that fits, rounded up. */
function duration(seconds) {
	const units = [
		[86400, "day"],
		[3600, "hour"],
		[60, "minute"],
		[1, "second"]
	];
	const [size, unit] = units.find(([size]) => seconds >= size) ?? units.at(-1);
	const count = Math.ceil(seconds / size);
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** A zone's name as a message shows it: without the dot at the end. The root is nothing but that dot. */
const shown = (name) => (name === "." ? name : name.slice(0, -1));

/** The first line that fits. */
function reasonOf(key, above, delegation, isPrivate) {
	if (key === ".") return "ROOT";
	if (above !== null && answersItself(above.kind) && delegation === null) return "HOSTED";
	if (key === "arpa." || below(key, "arpa.")) return "LOCAL";
	if (delegation !== null) return "DELEGATED";
	if (above !== null) return "FORWARD";
	return isPrivate ? "PRIVATE" : "PUBLIC";
}

/** The reasons that name the zone above. */
const NAMES_ABOVE = new Set(["HOSTED", "DELEGATED", "FORWARD"]);

/** Where the names go then, per reason; `from` is how the zone above is called. */
const TEXT = {
	ROOT: () =>
		"Names that aren't in one of your other zones are then looked up on the internet, also names that only exist at home. Names under home.arpa and the names of private addresses stay inside.",
	HOSTED: ({ from }) => `Digby then answers these names from ${from}. What isn't there doesn't exist for your devices.`,
	LOCAL: () =>
		"Names under home.arpa and the names of private addresses are never looked up on the internet. Until you switch the zone on again, your devices are told that they don't exist. Any other names in this zone, for example those of public addresses, are then looked up elsewhere, usually on the internet.",
	DELEGATED: ({ from, delegation }) =>
		`${from[0].toUpperCase()}${from.slice(1)} hands these names, or some of them, to other name servers, and Digby then asks those. If they are on the internet, names that only exist at home leave your network that way. If they are Digby itself, nobody answers these names until you switch the zone on again.${delegation === "part" ? ` All others are answered from ${from}.` : ""}`,
	FORWARD: ({ from, above }) =>
		`These names are then sent to ${above.name === "." ? "the servers you chose for all other names" : `the servers of ${from}`}. If those are on the internet, names that only exist at home leave your network that way.`,
	PRIVATE: ({ zone }) =>
		`These names are then looked up on the internet. Names that only exist at home, like nas.${shown(zone.name)}, leave your network that way, and your devices are usually told that they don't exist.`,
	PUBLIC: () =>
		"Your devices then get what the internet says about these names, for example the public website. Names you only entered here are looked up there too, and usually don't exist for your devices."
};

/**
 * The warning from what is known of the zone.
 * @param {object} args
 * @param {object} args.zone - the zone value
 * @param {object[]} args.records - its rrset rows
 * @param {object|null} args.above - the closest enabled stored zone above it
 * @param {object[]} args.aboveRecords - that zone's rrset rows
 * @param {boolean} args.isPrivate
 * @returns {{ code: "ZONE_SWITCHED_OFF", reason: string, above: string|null, seconds: number|null, message: string }}
 */
function offWarning({ zone, records, above, aboveRecords, isPrivate }) {
	const key = foldKey(zone.name);
	const delegation = above !== null && answersItself(above.kind) ? delegationOf(key, zoneKeyOfRow(above), aboveRecords) : null;
	const reason = reasonOf(key, above, delegation, isPrivate);
	const from = above === null ? null : above.name === "." ? "your root zone" : `your zone ${shown(above.name)}`;
	const seconds = longestKept(zone, records);
	const kept = seconds === null ? " for a while" : `, for up to ${duration(seconds)}`;
	const message = `${TEXT[reason]({ zone, above, delegation, from })} Devices keep the addresses they already have${kept}. After you switch the zone on again, they can take about a minute to notice.`;
	return { code: "ZONE_SWITCHED_OFF", reason, above: NAMES_ABOVE.has(reason) ? above.name : null, seconds, message };
}

/**
 * The two reads the warning needs, over a leaf's own records.
 * @param {object} records - `self.host.records`
 * @returns {{ zones: () => Promise<object[]>, rrsetsOf: (key: string) => Promise<object[]> }} every stored zone row, and one zone's rrset
 *   rows as `recordsOfZone` reads them
 */
export function storeOf(records) {
	return { zones: () => records.query("zone"), rrsetsOf: async (key) => (await recordsOfZone(key, records)).readable };
}

/**
 * The warning for a stored zone: what `zones.off.preview` and the check of a switched-off zone answer.
 * @param {object} row - the zone record
 * @param {object[]} rows - its rrset rows
 * @param {string[]} ranges - the raw `privateRanges` setting
 * @param {ReturnType<typeof storeOf>} store
 * @returns {Promise<ReturnType<typeof offWarning>>}
 */
export async function offWarningOf(row, rows, ranges, store) {
	const zone = zoneValueOf(row);
	const above = closestAbove(foldKey(row.name), readZoneRows(await store.zones()).readable);
	const aboveRecords = above !== null && answersItself(above.kind) ? await store.rrsetsOf(zoneKeyOfRow(above)) : [];
	// Null, where nobody can say (a refused zone, an address that can't be read), counts as private: it may be.
	const isPrivate = visibilityNow(zone, rows.map((record) => rrsetValueOf(record)), ranges) !== "all";
	return offWarning({ zone, records: rows, above, aboveRecords, isPrivate });
}
