/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones-join-58.test.vitest.mjs
 *	@Date: 2026-12-25T00:00:00-08:00 (1798185600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T00:00:00-08:00 (1798185600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Where the record indexes (CLDMV/digby#58) meet the damaged rows (CLDMV/digby#120): `zones.get` looks a zone
 * up by its index and still shows one the index can't hold.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN, SOA, startHost } from "./helpers/holds-host.mjs";

const GOOD = "good.example.com.";

let h;
beforeAll(async () => {
	h = await startHost();
}, 300_000);
afterAll(() => h?.t.close());

describe("zones.get by the index", () => {
	it("row J5: a zone whose key can't be read is shown under its name, with its records", async () => {
		const made = await h.set({ name: GOOD, kind: "primary", soa: SOA, defaultTtl: 3600 });
		await h.set({ zone: GOOD, name: GOOD, type: 2, records: [{ target: "ns1.example.com." }] });
		await h.barrier();
		const db = h.t.storage.raw;
		const found = db.prepare("SELECT data FROM store__records WHERE record_type = 'zone' AND id = ?").get(made.record.id);
		db.prepare("UPDATE store__records SET data = ? WHERE record_type = 'zone' AND id = ?").run(JSON.stringify({ ...JSON.parse(found.data), key: null }), made.record.id);
		await h.barrier();
		const got = await h.t.actions.act("zones.get", [GOOD], ADMIN);
		expect([got?.id, got?.rrsets.length], "J5").toEqual([made.record.id, 1]);
	}, 120_000);
});
