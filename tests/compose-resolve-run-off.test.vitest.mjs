/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-resolve-run-off.test.vitest.mjs
 */

/**
 * @fileoverview view.resolve with transactions OFF (CLDMV/digby#15): a real run is refused before it reads or writes
 * anything, because a run that stops partway could not be undone. The dry run still answers. Fixtures: RFC names and
 * documentation ranges only.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, sqliteDir], store: "sqlite", app: "digby", actions: { transactions: false } });
}, 300_000);
afterAll(() => t?.close());

const rows = async (type) => {
	const out = [];
	for (const row of t.storage.raw.prepare(`SELECT id, row_version, data, created_at, deleted_at FROM store__records WHERE record_type = ?`).all(type)) {
		if (row.deleted_at !== null) continue;
		out.push({ id: row.id, rowVersion: row.row_version, ...JSON.parse(row.data) });
	}
	return out;
};
const rr = async (zone, name, type, view, records, extra = {}) => {
	const res = await t.api.zones.record.set({ zone, name, type, ...(view ? { view } : {}), records, ...extra });
	expect(res.status).toBe("applied");
	return res;
};
const primary = async (name) => {
	expect((await t.api.zones.record.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 })).status).toBe("applied");
	await rr(name, name, NS, null, [{ target: `ns1.${name}` }]);
};

describe("view.resolve — transactions off", () => {
	it("a real run is refused, inside an action or not, and writes nothing; the dry run still answers", async () => {
		await primary("off.example.");
		await rr("off.example.", "www.off.example.", A, "qa", [{ address: "10.0.10.5" }]);
		const input = { view: "qa", resolutions: { "off.example.": { replace: "qa2" } } };
		const admin = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
		expect((await t.api.zones.view.resolve({ ...input, dryRun: true })).zones[0]).toMatchObject({ zone: "off.example.", rrsets: 1 });
		await expect(t.api.zones.view.resolve(input)).rejects.toMatchObject({ code: "NEEDS_TRANSACTION" });
		await expect(t.actions.act("zones.view.resolve", [input], admin)).rejects.toMatchObject({ code: "NEEDS_TRANSACTION" });
		expect((await rows("rrset")).filter((row) => row.zone === "off.example." && row.view).map((row) => row.view)).toEqual(["qa"]);
	});
});
