/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/import/file.mjs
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
 * Slothlet leaf — exposed at `self.zones.import.file(text, options)`: import a master file into the validated
 * zone/rrset store — the pure parse is `self.zones.import.parse` (digby#14). The write is ONE action: every record
 * write inside the leaf call joins the caller's action and commits all or none when the host's atomic actions run
 * with transactions on (the digby app does; with them off the pre-check makes a refusal very unlikely, but a store
 * fault partway can leave a partial zone). The lib (`src/lib/import.mjs`) owns the logic; this leaf validates the
 * option shapes and wires the store accessors. Not published: the host's surface (the operator's tool, digby#14).
 */

import { recordsOfZone } from "../../../lib/state.mjs";
import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { foldKey, zoneByKey } from "../../../lib/compiler.mjs";
import { importZoneFile } from "../../../lib/import.mjs";
import { toIoAnswer } from "../../../lib/records.mjs";

/**
 * @param {string} text - the master file
 * @param {{ name?: string, mode?: "create"|"replace", dryRun?: boolean }} [options]
 * @returns {Promise<{ zone: string, mode: string, dryRun: boolean, fileSerial: number|null, plan: { zone: string, create: number, update: number, remove: number, unchanged: number, sourced: number }, warnings: Array<object>, check?: object }>}
 *   the import's result; `check` rides only a dryRun
 */
export default async function file(text, options = {}) {
	if (typeof text !== "string" || text.length === 0) {
		throw answer("invalid-request", "the import takes the master file's text", { field: "text" });
	}
	const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
	if (opts.mode !== undefined && opts.mode !== "create" && opts.mode !== "replace") {
		throw answer("invalid-request", `mode ${JSON.stringify(opts.mode)} is neither "create" nor "replace"`, { field: "mode" });
	}
	if (opts.dryRun !== undefined && typeof opts.dryRun !== "boolean") {
		throw answer("invalid-request", "dryRun is a boolean", { field: "dryRun" });
	}
	if (opts.name !== undefined && (typeof opts.name !== "string" || opts.name.length === 0)) {
		throw answer("invalid-request", "name is the zone the file states", { field: "name" });
	}
	if (opts.views !== undefined) {
		// The option is gone (CLDMV/digby#64): a stale caller is refused, not silently ignored.
		throw answer("invalid-request", "views is gone — every zone exists in every view", { field: "views" });
	}
	// The stored record behind the zone the import reads, for the write's `base` (CLDMV/digby#120).
	let found = null;
	let records = null;
	try {
		return await importZoneFile(text, opts, {
			zoneOf: async (name) => (found = zoneByKey(await self.host.records.find("zone", { key: foldKey(name) })))?.zone ?? null,
			storedOf: () => found?.stored ?? null,
			rrsetsOf: async (name) => {
				records = await recordsOfZone(foldKey(name), self.host.records);
				return records.readable;
			},
			storedRow: (id) => records?.stored.get(id) ?? null,
			unreadOf: () => records?.damaged,
			privateRanges: () => self.host.settings.get("privateRanges"),
			apply: (mutation) => self.host.records.apply(mutation)
		});
	} catch (err) {
		// The io leaves' answer boundary: a ZoneError refusal becomes an answer (its fields riding along); a store
		// fault propagates as the fault it is.
		throw toIoAnswer(err);
	}
}
