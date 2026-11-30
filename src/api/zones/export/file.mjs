/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/api/zones/export/file.mjs
 *	@Date: 2026-11-30T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	@Last modified time: 2026-11-30T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Slothlet leaf — exposed at `self.zones.export.file(name, { view })`: one zone as a master file, rendered from its
 * LAST GOOD COMPILED SNAPSHOT — what the server serves now, which can lag a fresh write by the compile tick's debounce
 * (digby#14, R5; the stored-records export the first design sketched is gone: it would re-import sourced data as the
 * operator's own, and the snapshot is the one state the compiler already merged). A zone that is not stored answers
 * `null` (a getter, not a command). Not published: the host's surface.
 */

import { self } from "@cldmv/rummage/runtime";
import { foldKey } from "../../../lib/compiler.mjs";
import { exportSnapshot } from "../../../lib/export.mjs";
import { snapshotOf } from "../../../lib/state.mjs";
import { ZoneErrorCode, refuse } from "../../../lib/errors.mjs";
import { toIoAnswer } from "../../../lib/records.mjs";

/**
 * @param {string} name - the zone's name
 * @param {{ view?: string }} [options] - the view to export; defaults to the zone's only view, or `"all"` for a
 *   viewless zone — several views and no view refuses `VIEW_REQUIRED`
 * @returns {Promise<string|null>} the master file, with a trailing newline; null when the zone is not stored
 */
export default async function file(name, options = {}) {
	if (typeof name !== "string" || name.length === 0) return null;
	try {
		return await exportFile(name, options?.view);
	} catch (err) {
		// The io leaves' answer boundary: a ZoneError refusal becomes an answer (its fields riding along); a store
		// fault propagates as the fault it is.
		throw toIoAnswer(err);
	}
}

/**
 * The export itself — the refusals are the leaf's own judgment, thrown as ZoneErrors the boundary converts.
 * @param {string} name
 * @param {string|undefined} view
 * @returns {Promise<string>}
 */
async function exportFile(name, view) {
	const key = foldKey(name);
	const zone = (await self.host.records.find("zone", { key }))[0] ?? null;
	if (!zone) return null;
	if (zone.kind === "forward" || zone.kind === "stub") {
		refuse(ZoneErrorCode.KIND_HAS_NO_DATA, `a ${zone.kind} zone carries no record content to export — its forwarding shape lives on the zone value`, { zone: zone.name, field: "kind" });
	}
	if (zone.disabled === true) {
		refuse(ZoneErrorCode.ZONE_DISABLED, `zone "${zone.name}" is disabled and serves nothing to export`, { zone: zone.name });
	}
	const snapshot = snapshotOf(name);
	if (!snapshot) {
		refuse(ZoneErrorCode.NOT_COMPILED, `zone "${zone.name}" has no compiled snapshot yet — run self.zones.recompile`, { zone: zone.name, field: "name" });
	}
	const views = Object.keys(snapshot.views ?? {});
	let chosen = view ?? null;
	if (chosen === null) {
		// A viewless zone's snapshot has exactly one entry (the implicit "all"); a zone with several views — one of
		// them literally NAMED "all" among them — is still several: it refuses VIEW_REQUIRED like any other (M1).
		if (views.length === 1) chosen = views[0];
		else {
			refuse(ZoneErrorCode.VIEW_REQUIRED, `zone "${zone.name}" has ${views.length} views (${views.join(", ")}); pass the view to export`, { zone: zone.name, field: "view" });
		}
	}
	if (!views.includes(chosen)) {
		refuse(ZoneErrorCode.BAD_VIEW, `view "${chosen}" is not one of zone "${zone.name}"'s views (${views.join(", ")})`, { zone: zone.name, view: chosen, field: "view" });
	}
	return exportSnapshot(snapshot, { view: chosen });
}
