/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/privacy.mjs
 *	@Date: 2026-12-23T00:00:00-08:00 (1798012800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T00:00:00-08:00 (1798012800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview What the push needs to know about a zone's privacy (CLDMV/digby#13, section 4.6): a zone's effective
 * visibility as it stands now, whether a zone that has no usable version is hidden, and whether an older version goes
 * to the LAN only. The server is told less when anything is unclear: a hidden zone is absent for clients outside the
 * LAN, and an unknown one is reported as `false` (hiding a zone that is really public would hand its names to the
 * parent) or, for a disabled zone, as `true`.
 */

import { visibilityDetail } from "./compiler.mjs";
import { classifyPassError } from "./compile-run.mjs";

/**
 * The zone's effective visibility from what is stored now: `"all"`, `"private"`, or null when no one can say: the zone
 * itself is refused, or an address of a record that is set aside can't be read and no public one is known
 * (CLDMV/digby#77). A fault propagates. With `detail` it answers what `visibilityDetail` does (the
 * visibility and the addresses it came from), or null in the same case: the privacy switch (section 4.7) reads an
 * owner's addresses through it.
 * @param {object} zoneValue - the zone value (`zoneValueOf` of the row)
 * @param {object[]} rrsets - the zone's rrset rows
 * @param {string[]} ranges - the raw `privateRanges` setting
 * @param {boolean} [detail] - answer the visibility with its address summary
 * @param {{ strict?: boolean }} [how] - `strict`: a refused record answers null too (see `visibilityDetail`)
 * @returns {"all"|"private"|null|{ visibility: object, addresses: object[] }}
 * @throws anything `classifyPassError` calls a fault
 */
export function visibilityNow(zoneValue, rrsets, ranges, detail = false, how) {
	try {
		const found = visibilityDetail(zoneValue, rrsets, ranges, how);
		if (found.visibility.reason === "AUTO_UNKNOWN") return null;
		return detail ? found : found.visibility.effective;
		// catch-exempt: the compiler refuses the zone's content — its visibility is unknown, and the caller is told so, never a guess; anything classifyPassError calls a fault propagates
	} catch (err) {
		if (classifyPassError(err) === "fault") throw err;
		return null;
	}
}

/**
 * The view list of a zone value, as something two values can be compared by: `"*"`, a sorted copy of the names, or null
 * for a kind that has none.
 * @param {object} zoneValue
 * @returns {string|string[]|null}
 */
export function viewsOf(zoneValue) {
	const list = zoneValue.kind === "forward" ? zoneValue.forward?.views : zoneValue.kind === "stub" ? zoneValue.secondary?.views : undefined;
	// A value that is not a list (data written past the record rules) never equals a real list.
	if (!Array.isArray(list)) return null;
	if (list.length === 1 && list[0] === "*") return "*";
	return [...list].sort();
}

/**
 * The settings a zone is compiled under, as they stand beside its snapshot.
 * @param {object} row - the zone record
 * @param {object} zoneValue - its zone value
 * @param {string[]} ranges - the raw `privateRanges` setting
 * @returns {{ id: string, kind: string, visibility: string, privateAddresses: string, views: string|string[]|null, ranges: string }}
 */
export function compiledUnder(row, zoneValue, ranges) {
	return {
		id: row.id,
		kind: zoneValue.kind,
		visibility: zoneValue.visibility ?? "auto",
		privateAddresses: zoneValue.privateAddresses ?? "local",
		views: viewsOf(zoneValue),
		ranges: JSON.stringify(ranges)
	};
}

/**
 * Whether two view lists are the same list.
 * @param {string|string[]|null|undefined} a
 * @param {string|string[]|null|undefined} b
 * @returns {boolean}
 */
export function sameViews(a, b) {
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Whether a zone that has no usable version is hidden from clients outside the LAN (section 4.6), the first line that
 * fits counting. A fault in `now` propagates.
 * @param {object} args
 * @param {string} args.id - the zone record's id: a snapshot of another zone of the same name is not trusted
 * @param {object} args.zoneValue - the zone value now
 * @param {object[]} args.rrsets - the zone's rrset rows
 * @param {string[]} args.ranges - the raw `privateRanges` setting
 * @param {object|null} args.snapshot - the snapshot held, or null
 * @param {object|null} args.meta - what that snapshot was compiled under, or null
 * @param {(zoneValue: object, rrsets: object[], ranges: string[]) => "all"|"private"|null} [args.now] - {@link visibilityNow}
 * @returns {boolean}
 */
export function hiddenOf({ id, zoneValue, rrsets, ranges, snapshot, meta, now = visibilityNow }) {
	if (zoneValue.visibility === "private") return true;
	if (zoneValue.visibility === "all") return false;
	if (zoneValue.privateAddresses === "everyone") return false;
	const effective = now(zoneValue, rrsets, ranges);
	if (effective !== null) return effective === "private";
	const settled =
		meta !== null &&
		meta.id === id &&
		meta.kind === zoneValue.kind &&
		meta.visibility === (zoneValue.visibility ?? "auto") &&
		meta.privateAddresses === (zoneValue.privateAddresses ?? "local") &&
		meta.ranges === JSON.stringify(ranges);
	const held = snapshot?.visibility?.effective;
	if (settled && (held === "all" || held === "private")) return held === "private";
	return zoneValue.disabled === true;
}

/**
 * Whether the older version goes to LAN clients only (section 4.6), the first line that fits counting. A fault in `now`
 * propagates.
 * @param {object} args
 * @param {object} args.zoneValue - the zone value now
 * @param {object[]} args.rrsets - the zone's rrset rows
 * @param {string[]} args.ranges - the raw `privateRanges` setting
 * @param {object} args.snapshot - the older version
 * @param {object} args.meta - what it was compiled under
 * @param {boolean} args.lan - whether it is LAN-only already
 * @param {(zoneValue: object, rrsets: object[], ranges: string[]) => "all"|"private"|null} [args.now] - {@link visibilityNow}
 * @returns {boolean}
 */
export function lanOf({ zoneValue, rrsets, ranges, snapshot, meta, lan, now = visibilityNow }) {
	const here = compiledUnder({ id: meta.id }, zoneValue, ranges);
	if (meta.visibility !== here.visibility || meta.privateAddresses !== here.privateAddresses || meta.ranges !== here.ranges) return true;
	const effective = now(zoneValue, rrsets, ranges);
	if (effective === null) return lan;
	return snapshot.visibility?.effective === "all" && effective === "private";
}
