/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/view/references.mjs
 *	@Date: 2026-12-01T04:46:57-08:00 (1796129217)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:47-08:00 (1797808187)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Slothlet leaf — exposed at `ext.<app>.zones.view.references` (CLDMV/digby#15 §11.1): the read-only
 * in-use report views' `remove` flow and views' own `check` read. One entry per distinct view name that any rrset
 * tag or view-list entry (`forward.views`, or a stub's `secondary.views` — the M6 amendment) carries, with the
 * stored zones whose rrsets carry it (the records of a deleted zone, which stay until the next compile pass, are not a use) and the forward or stub zones whose list
 * names it (§3.4 — a view referenced only by a forward zone is in use). Built from zones' own `query("zone")` and
 * `query("rrset")`; nothing written, nothing compiled. The manifest opens it to `@cldmv/digby-ext-views` alone —
 * `callers: { "view.references": [...] }`, the entry relative to this package's own mount (the slug), so it opens
 * `zones.view.references` — and it is not in `public`.
 */

import { self } from "@cldmv/rummage/runtime";
import { foldKey, readZoneRows, readRecordRows } from "../../../lib/compiler.mjs";

/** Is this stored value a view name the report lists? `null` (view-null rrsets) and the literal `*` (if it ever
 * appears) are not view names. */
function isViewName(tag) {
	return typeof tag === "string" && tag.length > 0 && tag !== "*";
}

/**
 * @returns {Promise<Array<{ view: string, zones: string[], forwards: string[] }>>} one entry per distinct
 *   referenced view name; `zones` lists the stored zone names with rrsets tagged with it and `forwards` the forward or
 *   stub zone names whose view list names it, both sorted by `foldKey`
 */
export default async function references() {
	const { readable: zoneRows } = readZoneRows(await self.host.records.query("zone"));
	const rrsetRows = readRecordRows(await self.host.records.query("rrset")).readable;

	// The rrset row's `zone` is the folded key; the report answers zone NAMES, of the zones that are stored.
	const nameOf = new Map();
	for (const row of zoneRows) {
		if (row && typeof row.key === "string") nameOf.set(row.key, row.name);
	}

	/** view name → { zones: Set<name>, forwards: Set<name> }. */
	const byView = new Map();
	const entryOf = (view) => {
		let entry = byView.get(view);
		if (entry === undefined) {
			entry = { zones: new Set(), forwards: new Set() };
			byView.set(view, entry);
		}
		return entry;
	};

	for (const row of rrsetRows) {
		if (!isViewName(row?.view)) continue;
		const key = typeof row?.zone === "string" ? row.zone : "";
		// A record whose zone is no longer stored is a left-over of a removed zone: the next compile pass tombstones it, and
		// `view.resolve` (which plans per stored zone) never touches it, so it does not count as a use of the view.
		const zoneName = nameOf.get(key);
		if (zoneName === undefined) continue;
		entryOf(row.view).zones.add(zoneName);
	}
	for (const row of zoneRows) {
		// The M6 amendment: a forward zone's `forward.views` and a stub zone's `secondary.views` both name views —
		// a view referenced only by a zone's list is in use. `*` is not a name (isViewName skips it).
		const views = row?.kind === "stub" ? row?.secondary?.views : row?.forward?.views;
		if (!Array.isArray(views)) continue;
		for (const view of views) {
			if (!isViewName(view)) continue;
			entryOf(view).forwards.add(row.name);
		}
	}

	return [...byView.entries()]
		.map(([view, entry]) => ({
			view,
			zones: [...entry.zones].sort((a, b) => (foldKey(a) < foldKey(b) ? -1 : foldKey(a) > foldKey(b) ? 1 : 0)),
			forwards: [...entry.forwards].sort((a, b) => (foldKey(a) < foldKey(b) ? -1 : foldKey(a) > foldKey(b) ? 1 : 0))
		}))
		.sort((a, b) => (a.view < b.view ? -1 : a.view > b.view ? 1 : 0));
}
