/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/removed-views.mjs
 *	@Date: 2026-12-23T16:08:10-08:00 (1798070890)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T16:08:10-08:00 (1798070890)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The refusal of a save that names a view that has been removed (CLDMV/digby#76). A removal and a save can
 * run at once: when the removal commits first, a record or zone list saved a moment later would carry a view that no longer
 * exists. The two `validate` leaves ask views, inside the save's own action, which of the view names the write ADDS have been
 * removed, and refuse the save when one has. The call joins the save's action, so a removal that commits between the check and
 * the save's first write makes the write start again, and the second check refuses.
 *
 * Only names a write adds are asked about, so a record already left in a removed view can still be edited, moved out or
 * deleted. A name that never existed is not asked about here: views answers only for names it once had. With views not
 * installed or switched off there is no leaf and the save goes on as before. A leaf that fails fails the save: nothing here
 * catches, so a failed check is never taken as "not removed".
 */

import { answer } from "@cldmv/rummage/answer";
import { ZoneErrorCode } from "./errors.mjs";

/**
 * The view names a record write adds: its `view` when it is set and differs from the stored record's.
 * @param {object|undefined} fields - what the rules normalized (`undefined` for a delete)
 * @param {object|null} current - the record as it stands
 * @returns {Array<{ field: string, names: string[] }>}
 */
export function viewsAddedByRecord(fields, current) {
	const view = fields?.view;
	if (typeof view !== "string" || view.length === 0) return [];
	return !current || current.view !== view ? [{ field: "view", names: [view] }] : [];
}

/**
 * The view names a zone write adds to its lists: the entries of `forward.views` and `secondary.views` the stored list does not
 * have. `*` is not a name.
 * @param {object|undefined} fields - what the rules normalized (`undefined` for a delete)
 * @param {object|null} current - the zone as it stands
 * @returns {Array<{ field: string, names: string[] }>}
 */
export function viewsAddedByZone(fields, current) {
	const out = [];
	for (const block of ["forward", "secondary"]) {
		const list = fields?.[block]?.views;
		if (!Array.isArray(list)) continue;
		const stored = Array.isArray(current?.[block]?.views) ? current[block].views : [];
		const names = list.filter((name) => typeof name === "string" && name !== "*" && !stored.includes(name));
		if (names.length > 0) out.push({ field: `${block}.views`, names });
	}
	return out;
}

/** `"lan"`, `"lan" and "office"`, `"a", "b" and "c"`. */
function listed(names) {
	const quoted = names.map((name) => `"${name}"`);
	return quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
}

/**
 * Refuse the write when one of the names it adds has been removed.
 * @param {((names: string[]) => Promise<string[]>)|undefined} removed - views' `removed` leaf (`self.views?.removed`), undefined when views is not composed
 * @param {Array<{ field: string, names: string[] }>} added - what {@link viewsAddedByRecord} or {@link viewsAddedByZone} returned
 * @returns {Promise<void>}
 * @throws an answer `VIEW_REMOVED` naming the first field with a removed name; whatever the leaf throws, unchanged
 */
export async function refuseRemovedViews(removed, added) {
	if (typeof removed !== "function" || added.length === 0) return;
	const answered = await removed([...new Set(added.flatMap((entry) => entry.names))]);
	// An answer that is not a list is a failed check, never "nothing removed".
	if (!Array.isArray(answered)) throw new TypeError("views.removed answered something other than a list of names");
	const gone = new Set(answered);
	for (const { field, names } of added) {
		const hit = names.filter((name) => gone.has(name));
		if (hit.length === 0) continue;
		const message =
			hit.length === 1
				? `The view ${listed(hit)} no longer exists. Choose another view and save again.`
				: `The views ${listed(hit)} no longer exist. Choose another view and save again.`;
		throw answer(ZoneErrorCode.VIEW_REMOVED, message, { field });
	}
}
