/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-bad-record.test.vitest.mjs
 *	@Date: 2026-12-23T20:08:40-08:00 (1798085320)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T20:08:40-08:00 (1798085320)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77 in the app: records that a content rule now refuses can be removed, on sqlite with transactions on.
 * A stored record becomes a refused one the way a stricter rule leaves it: a record that is fine today is saved, then its stored
 * row is rewritten straight in the store, past the validate leaf.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { UUID } from "@cldmv/rummage/uuid";
import { createRequire } from "node:module";
import path from "node:path";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const pkg = (name) => path.join(rummageDir, "packages", name);
const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
const A = 1;
const NS = 2;
const TXT = 16;

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [pkg("rummage-ext-store"), pkg("rummage-ext-store-driver-sqlite")],
		store: "sqlite",
		app: "digby",
		actions: { transactions: true, effects: true, queue: true }
	});
}, 300_000);
afterAll(() => t?.close());

/** Save one rrset the ordinary way; returns its id. */
const save = async (zone, name, type, records, view) => {
	const res = await t.api.zones.record.set({ zone, name, type, ...(view ? { view } : {}), records });
	expect(res.status).toBe("applied");
	return res.record.id;
};

/** A primary zone with its apex NS. */
const primary = async (zone) => {
	const res = await t.api.zones.record.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
	expect(res.status).toBe("applied");
	return save(zone, zone, NS, ["ns1.example.com."]);
};

/** The stored row of a live rrset, or undefined. */
const stored = (id) => {
	const found = t.storage.raw.prepare("SELECT data, row_version, deleted_at FROM store__records WHERE record_type = 'rrset' AND id = ?").get(id);
	return found && found.deleted_at === null ? { id, rowVersion: found.row_version, ...JSON.parse(found.data) } : undefined;
};

/** Rewrite a stored rrset past the validate leaf, its derived key with it. */
const rewrite = (id, patch) => {
	const { id: _id, rowVersion: _rowVersion, ...data } = stored(id);
	const next = { ...data, ...patch };
	next.key = `${next.owner}|${next.type}|${JSON.stringify(next.view ?? null)}|${next.source}`;
	t.storage.raw.prepare("UPDATE store__records SET data = ? WHERE record_type = 'rrset' AND id = ?").run(JSON.stringify(next), id);
};

/** A zone holding two NS records at a wildcard, one untagged and one tagged (`lan`): refused by today's rules. */
const withTwoBad = async (zone, view = "lan") => {
	await primary(zone);
	const ids = { untagged: await save(zone, `*.${zone}`, TXT, ['"seed"']), tagged: await save(zone, `*.${zone}`, TXT, ['"seed"'], view) };
	for (const id of Object.values(ids)) rewrite(id, { type: NS, records: ["ns1.example.com."] });
	return ids;
};

/** What the compile pass says of one zone: `null` when it compiles, else the refusal's code. */
const compiled = async (zone) => {
	const entry = (await t.api.zones.recompile()).find((result) => result.zone === zone);
	return entry.ok ? null : entry.code;
};

const remove = (id) => t.api.zones.record.remove({ id, type: "rrset" });
const orders = [
	["untagged", "tagged"],
	["tagged", "untagged"]
];

describe("two refused records at one name", () => {
	for (const [n, [first, second]] of orders.entries()) {
		it(`are deleted, ${first} first`, async () => {
			const zone = `delete${n}.example.com.`;
			const ids = await withTwoBad(zone);
			expect(await compiled(zone)).toBe("BAD_WILDCARD");
			await remove(ids[first]);
			expect(stored(ids[first])).toBeUndefined();
			expect(await compiled(zone)).toBe("BAD_WILDCARD");
			await remove(ids[second]);
			expect(stored(ids[second])).toBeUndefined();
			expect(await compiled(zone)).toBeNull();
		});

		it(`are renamed away, ${first} first`, async () => {
			const zone = `rename${n}.example.com.`;
			const ids = await withTwoBad(zone);
			await t.api.zones.record.set({ id: ids[first], type: NS, name: `gw.${zone}` });
			expect(stored(ids[first]).name).toBe(`gw.${zone}`);
			expect(await compiled(zone)).toBe("BAD_WILDCARD");
			await t.api.zones.record.set({ id: ids[second], type: NS, name: `gw.${zone}` });
			expect(await compiled(zone)).toBeNull();
		});

		it(`are deleted in one batch, ${first} first`, async () => {
			const zone = `batch${n}.example.com.`;
			const ids = await withTwoBad(zone);
			const items = [first, second].map((which) => ({ op: "delete", id: ids[which], ifRevision: stored(ids[which]).rowVersion }));
			await t.as(ADMIN).invoke("records.apply", { opId: UUID.TB().toString(), recordType: "rrset", op: "batch", items });
			expect([stored(ids.untagged), stored(ids.tagged)]).toEqual([undefined, undefined]);
			expect(await compiled(zone)).toBeNull();
		});
	}

	it("are refused a new name that is refused too, and a change of view", async () => {
		const zone = "stay.example.com.";
		const ids = await withTwoBad(zone);
		await expect(t.api.zones.record.set({ id: ids.untagged, type: NS, name: `*.sub.${zone}` })).rejects.toMatchObject({ code: "BAD_WILDCARD" });
		await expect(t.api.zones.record.set({ id: ids.tagged, type: NS, view: "guest" })).rejects.toMatchObject({ code: "BAD_WILDCARD" });
		expect([stored(ids.untagged).name, stored(ids.tagged).view]).toEqual([`*.${zone}`, "lan"]);
	});
});

describe("a name that was fine and would not be afterwards", () => {
	it("is refused a delete and a rename, and stays as it was", async () => {
		const zone = "fine.example.com.";
		const apex = await primary(zone);
		await save(zone, zone, NS, ["ns1.example.com."], "lan");
		await expect(remove(apex)).rejects.toMatchObject({ code: "APEX_NS_TAGGED_ONLY" });
		await expect(t.api.zones.record.set({ id: apex, type: NS, name: `gw.${zone}` })).rejects.toMatchObject({ code: "APEX_NS_TAGGED_ONLY" });
		expect(stored(apex).name).toBe(zone);
		expect(await compiled(zone)).toBeNull();
	});
});

describe("a replace import", () => {
	it("removes two refused records of one name, one after the other", async () => {
		const zone = "import.example.com.";
		await primary(zone);
		const ids = [await save(zone, `*.${zone}`, TXT, ['"seed"']), await save(zone, `*.${zone}`, A, ["10.0.10.1"])];
		rewrite(ids[0], { type: NS, records: ["ns1.example.com."] });
		rewrite(ids[1], { ttl: -1 });
		const file = [`$ORIGIN ${zone}`, "$TTL 3600", "@ IN SOA ns1.example.com. hostmaster.example.com. 5 7200 900 1209600 3600", "@ IN NS ns1.example.com.", ""].join("\n");
		const res = await t.actions.act("zones.import.file", [file, { name: zone, mode: "replace" }], ADMIN);
		expect(res.plan).toMatchObject({ zone: "noop", remove: 2 });
		expect(ids.map(stored)).toEqual([undefined, undefined]);
		expect(await compiled(zone)).toBeNull();
	});
});

describe("a view removal", () => {
	const resolveIn = (input) => t.actions.act("zones.view.resolve", [input], ADMIN);

	it("drops a refused record from a name that keeps a refused one", async () => {
		const zone = "drop.example.com.";
		const ids = await withTwoBad(zone, "gone");
		const { rows, forward, refusals } = (await t.api.zones.view.resolve({ view: "gone", resolutions: { [zone]: { drop: true } }, dryRun: true })).zones.find((z) => z.zone === zone);
		expect(refusals).toEqual([]);
		expect((await resolveIn({ view: "gone", resolutions: { [zone]: { drop: true, rows, forward } } })).status).toBe("resolved");
		expect(stored(ids.tagged)).toBeUndefined();
		expect(stored(ids.untagged)).toBeDefined();
		expect(await compiled(zone)).toBe("BAD_WILDCARD");
	});

	it("is refused a replace, as before", async () => {
		const zone = "replace.example.com.";
		await primary(zone);
		const ids = { one: await save(zone, `*.${zone}`, TXT, ['"seed"'], "office") };
		rewrite(ids.one, { type: NS, records: ["ns1.example.com."] });
		const plan = await t.api.zones.view.resolve({ view: "office", resolutions: { [zone]: { replace: "guest" } }, dryRun: true });
		expect(plan.zones.find((z) => z.zone === zone).refusals).toEqual([expect.objectContaining({ code: "BAD_WILDCARD" })]);
		await expect(resolveIn({ view: "office", resolutions: { [zone]: { replace: "guest" } } })).rejects.toMatchObject({ code: "BAD_WILDCARD" });
		expect(stored(ids.one).view).toBe("office");
	});
});
