/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/record/history.mjs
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
 * Slothlet leaf — exposed at `self.zones.record.history(id, { type, limit })`: one record's history, newest first,
 * through `self.host.records.history.list` — the framework's record history the UI's drawer reads (every state a write
 * left the record in, kept by the store in the write's own transaction). A thin leaf: the history itself is the
 * framework's, this package's own types only.
 */

import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";

/**
 * @param {string} id - the record's id
 * @param {{ type?: "rrset" | "zone", limit?: number }} [opts] - `type` defaults to `"rrset"`; `limit` keeps the newest entries
 * @returns {Promise<Array<{ versionId: string, rowVersion: number|null, op: string, at: number, by: string|null, deviceId: string|null, actionId: string|null, deletedAt: number|null, record: object }>>}
 */
export default async function history(id, { type = "rrset", limit } = {}) {
	if (type !== "rrset" && type !== "zone") {
		throw answer("invalid-request", `a record's history names its type ("rrset" or "zone"), got ${JSON.stringify(type)}`, { field: "type" });
	}
	if (typeof id !== "string" || id.length === 0) {
		throw answer("invalid-request", "a record's history names its id", { field: "id" });
	}
	return self.host.records.history.list(type, id, Number.isInteger(limit) && limit > 0 ? { limit } : undefined);
}
