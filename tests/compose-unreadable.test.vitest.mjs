/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-unreadable.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#120 over the composed host: stored rows rewritten past the rules, and every leaf that goes
 * through all stored rows.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SOA, startHost } from "./helpers/holds-host.mjs";

const GOOD = "good.example.com.";
const BAD = "bad.example.com.";
const LONG = `${"a".repeat(64)}.example.com.`;

let h;
beforeAll(async () => {
	h = await startHost();
}, 300_000);
afterAll(() => h?.t.close());
beforeEach(async () => {
	h.reset();
	h.t.storage.raw.prepare("DELETE FROM store__records WHERE record_type IN ('rrset', 'zone')").run();
	await h.barrier();
}, 120_000);

/** Change a stored row past the validate leaf. */
function rewrite(type, id, patch) {
	const db = h.t.storage.raw;
	const found = db.prepare("SELECT data FROM store__records WHERE record_type = ? AND id = ?").get(type, id);
	db.prepare("UPDATE store__records SET data = ? WHERE record_type = ? AND id = ?").run(JSON.stringify({ ...JSON.parse(found.data), ...patch }), type, id);
}
const zone = async (name) => {
	const made = await h.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 });
	await h.set({ zone: name, name, type: 2, records: [{ target: "ns1.example.com." }] });
	return made.record.id;
};
const save = async (name, host, extra = {}) => (await h.set({ zone: name, name: `${host}.${name}`, type: 16, records: ['"text"'], ...extra })).record.id;

describe("stored rows that can't be read", () => {
	it("row C1: records without a readable zone: the good zone gets a new version and every read answers", async () => {
		await zone(GOOD);
		// The first is a name server: the page's state asks of one whether it stands at its zone's name.
		const ids = [await save(GOOD, "u0", { type: 2, records: [{ target: "ns1.example.com." }] }), await save(GOOD, "u1"), await save(GOOD, "u2")];
		await h.barrier();
		rewrite("rrset", ids[0], { zone: null });
		rewrite("rrset", ids[1], { zone: 5 });
		rewrite("rrset", ids[2], { zone: LONG });
		await save(GOOD, "new");
		const results = await h.barrier();
		expect(results.find((r) => r.zone === GOOD), "C1 the good zone").toMatchObject({ ok: true });
		expect((await h.t.api.zones.list()).map((row) => row.name), "C1 zones.list").toEqual([GOOD]);
		expect((await h.t.api.zones.get(GOOD)).rrsets.length, "C1 zones.get has the readable records").toBe(2);
		const listed = await h.t.api.zones.aside.list();
		expect(listed.map((row) => row.id).sort(), "C1 listed").toEqual([...ids].sort());
		const state = await h.t.api.zones.aside.state();
		expect(state.rows.map((row) => [row.lost, row.zone]).sort(), "C1 the page's rows").toEqual(
			[
				["record", "5"],
				["record", LONG],
				["record", "null"]
			].sort()
		);
		expect(await h.t.api.zones.aside.list({ zone: GOOD }), "C1 they are no record of the good zone").toEqual([]);
	}, 120_000);

	it("row C2: a zone without a readable name: the others compile and the reads that go through all rows answer", async () => {
		// The bad zone first, so a search by name meets it before the good one.
		const id = await zone(BAD);
		await save(BAD, "t", { view: "lan" });
		await zone(GOOD);
		await save(GOOD, "t", { view: "lan" });
		await h.barrier();
		rewrite("zone", id, { name: LONG });
		const results = await h.barrier();
		expect(results.find((r) => r.zone === GOOD), "C2 the good zone").toMatchObject({ ok: true });
		expect((await h.t.api.zones.list()).map((row) => row.name), "C2 zones.list").toEqual([GOOD]);
		expect((await h.t.api.zones.get(GOOD)).name, "C2 zones.get").toBe(GOOD);
		expect(await h.t.api.zones.view.references(), "C2 view.references").toEqual([{ view: "lan", zones: [GOOD], forwards: [] }]);
		const plan = await h.t.api.zones.view.resolve({ view: "lan", dryRun: true });
		expect(plan.missing, "C2 view.resolve").toEqual([GOOD]);
		expect(
			(await h.t.api.zones.aside.list()).map((row) => [row.lost, row.stored]),
			"C2 listed"
		).toEqual([["zone", LONG]]);
		// Its records are left-overs by the zone list, and may be that zone's: they stay.
		expect(h.t.storage.raw.prepare("SELECT COUNT(*) AS n FROM store__records WHERE record_type = 'rrset' AND deleted_at IS NULL AND json_extract(data, '$.zone') = ?").get(BAD).n, "C2 its records").toBe(2);
	}, 120_000);
});
