/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/record/remove.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
 * Slothlet leaf — exposed at `self.zones.record.remove({ id, type, revision })`: tombstone one record of the validated zone/rrset
 * store by id. Nothing is ever hard-deleted — the store keeps the tombstone and its history (rummage's record history,
 * actions.md). A zone remove does not cascade: its rrset records stay until their own removes (the plan puts a zone
 * delete behind a request; the cascade rides that decision).
 *
 * `revision` (CLDMV/digby#125) is optional: the `rowVersion` the caller got with the record. A record changed since is
 * not removed: `conflict` (field `revision`) with `current` (what counts as changed is `src/lib/revision.mjs`). The store
 * deletes whatever version a delete names, so the leaf compares itself, in the action the delete runs in.
 */

import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { given, requireKnown, requireUnchanged } from "../../../lib/revision.mjs";

/**
 * @param {{ id: string, type?: "rrset" | "zone", revision?: number }} what - the record's id; `type` defaults to
 *   `"rrset"`; `revision` is the version of the record the remove is based on
 * @returns {Promise<{ status: string, record: object|null }>} the framework's apply outcome — `tombstoned`, or `noop`
 *   for a record that was already gone
 */
export default async function remove(what = {}) {
	requireKnown(what, ["id", "type", "revision"]);
	const { id, type = "rrset", revision } = what;
	if (type !== "rrset" && type !== "zone") {
		throw answer("invalid-request", `a record remove names its type ("rrset" or "zone"), got ${JSON.stringify(type)}`, { field: "type" });
	}
	if (typeof id !== "string" || id.length === 0) {
		throw answer("invalid-request", "a record remove names the record's id", { field: "id" });
	}
	const seen = given(revision, { least: 1 });
	if (seen !== null) {
		const row = await self.host.records.get(type, id);
		// Already gone is what the caller wanted: nothing to compare, the delete answers noop.
		if (row && row.deletedAt == null) await requireUnchanged(type, row, seen, (kind, key, filter) => self.host.records.history.list(kind, key, filter));
	}
	return self.host.records.apply({ recordType: type, op: "delete", id });
}
