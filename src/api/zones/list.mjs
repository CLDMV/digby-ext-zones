/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/api/zones/list.mjs
 *	@Date: 2026-11-29T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Slothlet leaf — exposed at `self.zones.list`: every stored zone record, sorted by name (case-insensitive, the DNS
 * way). The zone tree's data. The records are this package's own partition — the identity-scoped read
 * `self.host.records.query` grants its declaring extension — and a zone record is its fields plus `id`, `rowVersion`
 * and the server-written `serial`.
 */

import { self } from "@cldmv/rummage/runtime";
import { foldKey } from "../../lib/compiler.mjs";

export default async function list() {
	const rows = await self.host.records.query("zone");
	return rows.sort((a, b) => (foldKey(a.name) < foldKey(b.name) ? -1 : foldKey(a.name) > foldKey(b.name) ? 1 : 0));
}
