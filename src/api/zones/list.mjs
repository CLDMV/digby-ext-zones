/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/list.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
 * Slothlet leaf — exposed at `self.zones.list`: every stored zone record, sorted by name (case-insensitive, the DNS
 * way). The zone tree's data. The records are this package's own partition — the identity-scoped read
 * `self.host.records.query` grants its declaring extension — and a zone record is its fields plus `id`, `rowVersion`
 * and the server-written `serial`, plus `aside`, the number of its records set aside, when there is one (digby#77).
 */

import { self } from "@cldmv/rummage/runtime";
import { foldKey, readZoneRows } from "../../lib/compiler.mjs";
import { asideCount, safeText } from "../../lib/aside-state.mjs";

export default async function list() {
	// A zone whose stored name can't be read is listed under its key, with that name in `damaged`; with no readable key only `zones.aside` has it (CLDMV/digby#120).
	const { readable, damaged } = readZoneRows(await self.host.records.query("zone"));
	return readable
		.sort((a, b) => foldKey(a.name).localeCompare(foldKey(b.name)))
		.map((row) => {
			const aside = asideCount(row.name, row.id);
			const hurt = damaged.get(row.id);
			return aside > 0 || hurt ? { ...row, ...(aside > 0 ? { aside } : {}), ...(hurt ? { damaged: safeText(hurt.name) } : {}) } : row;
		});
}
