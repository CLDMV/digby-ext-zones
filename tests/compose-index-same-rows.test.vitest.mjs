/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-index-same-rows.test.vitest.mjs
 *	@Date: 2026-12-24T01:30:00-08:00 (1798104600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-24T01:30:00-08:00 (1798104600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The lookups answer the same rows on the memory and the sqlite driver (CLDMV/digby#58): names in any
 * case, a value nothing holds, a removed record, a removed zone, and `zones.get` for a known and an unknown zone.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { copyPackage, compose, seed, shape, EMPTY, OTHER, ZONE, ZONE_ROWS } from "./helpers/index-host.mjs";

describe.each(["memory", "sqlite"])("the record lookups on %s (CLDMV/digby#58)", (store) => {
	let pkg, t;
	beforeAll(async () => {
		pkg = copyPackage();
		t = await compose(pkg.dir, store);
		await seed(t);
	}, 300_000);
	afterAll(async () => {
		await t?.close();
		rmSync(pkg.base, { recursive: true, force: true });
	});

	it("find answers the rows of the value asked for, in creation order, and nothing for a value no live record holds", async () => {
		const find = async (type, where) => (await t.api.zones.probe.find(type, where)).map((r) => (type === "zone" ? r.name : shape(r)));
		expect(await find("zone", { key: OTHER })).toEqual([OTHER]);
		expect(await find("rrset", { zone: ZONE })).toEqual(ZONE_ROWS);
		expect(await find("rrset", { owner: `${ZONE}|www.${ZONE}` })).toEqual([`www.${ZONE} 1 10.0.10.9`]);
		expect(await find("rrset", { key: `${ZONE}|www.${ZONE}|1|null|manual` })).toEqual([`www.${ZONE} 1 10.0.10.9`]);
		expect(await find("rrset", { zone: EMPTY })).toEqual([]);
		expect(await find("rrset", { zone: "nothing.example.com." })).toEqual([]);
		// The removed record.
		expect(await find("rrset", { key: `${ZONE}|gone.${ZONE}|1|null|manual` })).toEqual([]);
		expect(await find("rrset", { owner: `${ZONE}|gone.${ZONE}` })).toEqual([]);
		// A dot inside a label, under two spellings: one record, and not the record whose name has that dot between labels.
		await t.api.zones.record.set({ zone: OTHER, name: `A\\.B.${OTHER}`, type: 1, records: ["10.0.10.60"] });
		await t.api.zones.record.set({ zone: OTHER, name: `\\065\\.b.${OTHER}`, type: 1, records: ["10.0.10.61"] });
		await t.api.zones.record.set({ zone: OTHER, name: `a.b.${OTHER}`, type: 1, records: ["10.0.10.62"] });
		const held = async (where) => (await t.api.zones.probe.find("rrset", where)).map((r) => r.records.join(","));
		expect(await held({ owner: `${OTHER}|a\\.b.${OTHER}` })).toEqual(["10.0.10.61"]);
		expect(await held({ key: `${OTHER}|a\\.b.${OTHER}|1|null|manual` })).toEqual(["10.0.10.61"]);
		expect(await held({ owner: `${OTHER}|a.b.${OTHER}` })).toEqual(["10.0.10.62"]);
	});

	it("zones.get answers a zone by any spelling with its own rrsets, and null for one that is not stored", async () => {
		const got = await t.api.zones.get("IDX.EXAMPLE.COM.");
		expect(got.name).toBe(ZONE);
		expect(got.rrsets.map(shape)).toEqual(ZONE_ROWS);
		expect((await t.api.zones.get(EMPTY)).rrsets).toEqual([]);
		expect(await t.api.zones.get("ghost.example.com.")).toBeNull();
		expect(await t.api.zones.get("")).toBeNull();
		// A removed zone is not found.
		const empty = await t.api.zones.get(EMPTY);
		await t.api.zones.record.remove({ id: empty.id, type: "zone" });
		expect(await t.api.zones.get(EMPTY)).toBeNull();
		expect(await t.api.zones.probe.find("zone", { key: EMPTY })).toEqual([]);
	});
});
