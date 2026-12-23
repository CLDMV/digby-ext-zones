/**
 * @fileoverview digby#74: after a backup restore, a record, a zone, or a zone file import in replace mode keeps taking
 * edits. The store marks the revisions a restore removed as superseded, and a later update that reuses one needs the
 * row as it was read (`base`) next to `ifRevision`. The suite composes the real boot over the real sqlite store, with
 * a copy of the package tree that adds two probe leaves (snapshot and restore through the store's own backup
 * surface, and a raw apply for the stale-copy rows). A real clash, an update from an old copy of the row, is still refused.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost, scratchDir } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import { cpSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const pkg = (name) => path.join(rummageDir, "packages", name);
const root = fileURLToPath(new URL("..", import.meta.url));
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };

/** A copy of this package's `src` (real files, so the caller's identity is this package) plus `src/api/zones/probe/*` leaves. */
function writeFixture(base) {
	const dir = path.join(base, "zones");
	mkdirSync(dir, { recursive: true });
	for (const name of readdirSync(root)) if (!["tmp", "tests", ".git", "node_modules"].includes(name)) cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
	symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
	mkdirSync(path.join(dir, "src", "api", "zones", "probe"), { recursive: true });
	const leaf = (body) => `import { self } from "@cldmv/rummage/runtime";\nexport default async function leaf(arg) { ${body} }\n`;
	writeFileSync(path.join(dir, "src/api/zones/probe/snapshot.mjs"), leaf("return self.store.backup.partition.run({ destDir: arg });"));
	writeFileSync(path.join(dir, "src/api/zones/probe/restore.mjs"), leaf("return self.store.backup.partition.restore(arg);"));
	writeFileSync(path.join(dir, "src/api/zones/probe/apply.mjs"), leaf("return self.host.records.apply(arg);"));
	return dir;
}

let t, data, fixture;
const act = (leaf, ...input) => t.actions.act(`zones.${leaf}`, input, ADMIN);
const live = (type) =>
	t.storage.raw.prepare("SELECT id, row_version, data FROM store__records WHERE record_type = ? AND deleted_at IS NULL").all(type).map((r) => ({ ...JSON.parse(r.data), id: r.id, rowVersion: r.row_version }));
const rowOf = (zone) => live("rrset").find((r) => r.zone === zone && r.type === 1);
const zoneOf = (name) => live("zone").find((z) => z.name === name);
const snapshot = () => t.api.zones.probe.snapshot(path.join(data, "default", "backups"));
const restore = (snap) => t.api.zones.probe.restore(snap.path);
const outcome = (p) => p.then((r) => ({ status: r.status }), (e) => ({ code: e?.code ?? String(e) }));
const put = (zone, last, more = {}) => act("record.set", { zone, name: `www.${zone}`, type: 1, records: [{ address: `10.0.10.${last}` }], ...more });
const zoneSet = (fields) => act("record.set", fields);
const primary = async (zone, defaultTtl = 3600) => {
	await zoneSet({ name: zone, kind: "primary", soa: SOA, defaultTtl });
	await act("record.set", { zone, name: zone, type: 2, records: [{ target: `ns1.${zone}` }] });
};
const fileText = (zone, ttl, last) =>
	`$ORIGIN ${zone}\n$TTL ${ttl}\n@ IN SOA ns1.${zone} host.${zone} 5 7200 900 1209600 3600\n@ IN NS ns1.${zone}\nwww IN A 10.0.10.${last}\n`;

beforeAll(async () => {
	data = scratchDir("zones74-data-");
	fixture = scratchDir("zones74-fixture-");
	t = await composeTestHost({
		ext: writeFixture(fixture),
		packages: [pkg("rummage-ext-store"), pkg("rummage-ext-store-driver-sqlite")],
		store: "sqlite",
		app: "digby",
		storage: { dir: data },
		surfaces: { store: { backup: ["@cldmv/digby-ext-zones"] } },
		actions: { observe: true, transactions: true, effects: true }
	});
}, 300_000);
afterAll(async () => {
	await t?.close();
	rmSync(data, { recursive: true, force: true });
	rmSync(fixture, { recursive: true, force: true });
});

describe("digby#74: edits after a backup restore", () => {
	it("a record takes four edits after a restore", async () => {
		const zone = "rec.example."; await primary(zone); await put(zone, 1);
		const snap = await snapshot(); await put(zone, 2); await put(zone, 3); await restore(snap);
		const outs = [];
		for (const n of [4, 5, 6, 7]) outs.push(await outcome(put(zone, n)));
		expect(outs).toEqual([{ status: "applied" }, { status: "applied" }, { status: "applied" }, { status: "applied" }]);
		expect(rowOf(zone).records).toEqual(["10.0.10.7"]);
	});

	it("a zone's settings take four edits after a restore", async () => {
		const zone = "zset.example."; await primary(zone, 3600);
		const snap = await snapshot(); await zoneSet({ name: zone, defaultTtl: 1800 }); await zoneSet({ name: zone, defaultTtl: 900 }); await restore(snap);
		const outs = [];
		for (const ttl of [600, 700, 800, 900]) outs.push(await outcome(zoneSet({ name: zone, defaultTtl: ttl })));
		expect(outs).toEqual([{ status: "applied" }, { status: "applied" }, { status: "applied" }, { status: "applied" }]);
		expect(zoneOf(zone).defaultTtl).toBe(900);
	});

	it("a replace import takes four runs after a restore", async () => {
		const zone = "imp.example.";
		await act("import.file", fileText(zone, 3600, 1), { mode: "create" });
		const snap = await snapshot();
		await act("import.file", fileText(zone, 1800, 2), { mode: "replace" }); await act("import.file", fileText(zone, 900, 3), { mode: "replace" });
		await restore(snap);
		const outs = [];
		for (const [ttl, n] of [[600, 4], [700, 5], [800, 6], [900, 7]]) outs.push(await outcome(act("import.file", fileText(zone, ttl, n), { mode: "replace" })));
		expect(outs.map((o) => o.code ?? "ok")).toEqual(["ok", "ok", "ok", "ok"]);
		expect(rowOf(zone).records).toEqual(["10.0.10.7"]);
		expect(zoneOf(zone).defaultTtl).toBe(900);
	});

	it("the store still refuses an update from an old copy of the row (ifRevision and base), before and after a restore", async () => {
		const zone = "stale.example."; await primary(zone); await put(zone, 1);
		const old = rowOf(zone); await put(zone, 2);
		const stale = (row) => outcome(t.api.zones.probe.apply({ recordType: "rrset", op: "update", id: row.id, fields: { ...row, records: [{ address: "10.0.10.99" }] }, ifRevision: row.rowVersion, base: row }));
		expect(await stale(old)).toEqual({ code: "conflict" });
		const snap = await snapshot(); await put(zone, 3); const taken = rowOf(zone); await put(zone, 4); await restore(snap);
		await put(zone, 5);
		expect(rowOf(zone).rowVersion).toBe(taken.rowVersion); // the same number, other content
		expect(await stale(taken)).toEqual({ code: "conflict" });
		expect(rowOf(zone).records).toEqual(["10.0.10.5"]);
	});
});
