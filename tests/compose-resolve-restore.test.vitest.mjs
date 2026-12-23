/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-resolve-restore.test.vitest.mjs
 */

/**
 * @fileoverview view.resolve after a backup restore (CLDMV/digby#15): a restore puts rows back at an earlier version
 * number, so a row edited again after it has the version the admin saw with other content, and a write to a restored
 * row is set aside by the store unless it says what it read. The suite composes the real boot over the real sqlite
 * store, with a copy of the package tree that adds two probe leaves (snapshot and restore through the store's own
 * backup surface). The view being removed is "lan"; its records go to "office".
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
const FORWARD = "rf.example.net.";

/** A copy of this package's tree (real files, so the caller's identity is this package) plus the two probe leaves. */
function writeFixture(base) {
	const dir = path.join(base, "zones");
	mkdirSync(dir, { recursive: true });
	for (const name of readdirSync(root)) if (!["tmp", "tests", ".git", "node_modules"].includes(name)) cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
	symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
	mkdirSync(path.join(dir, "src", "api", "zones", "probe"), { recursive: true });
	const leaf = (body) => `import { self } from "@cldmv/rummage/runtime";\nexport default async function leaf(arg) { ${body} }\n`;
	writeFileSync(path.join(dir, "src/api/zones/probe/snapshot.mjs"), leaf("return self.store.backup.partition.run({ destDir: arg });"));
	writeFileSync(path.join(dir, "src/api/zones/probe/restore.mjs"), leaf("return self.store.backup.partition.restore(arg);"));
	return dir;
}

let t, data, fixture;
const call = (leaf, input) => t.actions.act(`zones.${leaf}`, [input], ADMIN);
const live = (type) =>
	t.storage.raw
		.prepare("SELECT id, row_version, data FROM store__records WHERE record_type = ? AND deleted_at IS NULL")
		.all(type)
		.map((r) => ({ ...JSON.parse(r.data), id: r.id, rowVersion: r.row_version }));
/** The zone's tagged rows as "view name type records", sorted. */
const state = (zone) =>
	live("rrset")
		.filter((row) => row.zone === zone && row.view)
		.map((row) => `${row.view} ${row.name.slice(0, -zone.length - 1)} ${row.type} ${[...row.records].sort().join(",")}`)
		.sort();
const listOf = (name) => live("zone").find((z) => z.name === name).forward.views;
const snapshot = () => t.api.zones.probe.snapshot(path.join(data, "default", "backups"));
const restore = (snap) => t.api.zones.probe.restore(snap.path);
const put = async (zone, view, last) => {
	const res = await call("record.set", { zone, name: `www.${zone}`, type: 1, view, records: last.map((n) => ({ address: `10.0.10.${n}` })) });
	expect(res.status).toBe("applied");
};
const forward = (views) => call("record.set", { name: FORWARD, kind: "forward", forward: { to: ["10.0.10.53:5353"], views } });
const primary = async (zone) => {
	await call("record.set", { name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
	await call("record.set", { zone, name: zone, type: 2, records: [{ target: `ns1.${zone}` }] });
};
const outcome = (run) =>
	run.then(
		(value) => ({ is: value.status, value }),
		(err) => ({ is: err?.code ?? String(err), err })
	);
const toOffice = (zone) => ({ view: "lan", resolutions: { [zone]: { replace: "office" } } });
const chosen = async (zone, choice) => {
	const input = toOffice(zone);
	const [c] = (await call("view.resolve", input)).conflicts;
	return { ...input, conflicts: [{ zone, owner: c.owner, type: c.type, source: c.source, choice, existing: c.existing, moved: c.moved, merge: c.merge }] };
};
const clear = async () => {
	for (const row of live("rrset").filter((r) => r.view === "lan")) await call("record.remove", { id: row.id });
	if (live("zone").some((z) => z.name === FORWARD)) await forward(["guest"]);
};

describe("view.resolve after a backup restore", () => {
	beforeAll(async () => {
		data = scratchDir("zones-restore-data-");
		fixture = scratchDir("zones-restore-fixture-");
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
	afterEach(clear);
	afterAll(async () => {
		await t?.close();
		rmSync(data, { recursive: true, force: true });
		rmSync(fixture, { recursive: true, force: true });
	});

	// The row is back at the version number the admin saw, with other content: only its content tells them apart.
	for (const [choice, side] of [["keep", "lan"], ["merge", "lan"], ["overwrite", "office"]]) {
		it(`${choice}: a row edited to the same version after a restore is asked about — nothing written`, async () => {
			const zone = `restore-${choice}.example.`;
			await primary(zone);
			await put(zone, "office", [1]);
			await put(zone, "lan", [2]);
			const snap = await snapshot();
			await put(zone, side, [2, 3]);
			const input = await chosen(zone, choice);
			const seen = live("rrset").find((r) => r.zone === zone && r.view === side);
			await restore(snap);
			await put(zone, side, [2, 7]);
			const now = live("rrset").find((r) => r.zone === zone && r.view === side);
			expect([now.id, now.rowVersion]).toEqual([seen.id, seen.rowVersion]);
			const out = await outcome(call("view.resolve", input));
			expect({ is: out.is, changed: out.value?.conflicts?.map((c) => c.changed), after: state(zone) }).toEqual({
				is: "conflicts",
				changed: [true],
				after: side === "lan" ? ["lan www 1 10.0.10.2,10.0.10.7", "office www 1 10.0.10.1"] : ["lan www 1 10.0.10.2", "office www 1 10.0.10.2,10.0.10.7"]
			});
		});
	}

	it("a plain move and a list change after a restore go through, every write sending the row it read", async () => {
		const zone = "rplain.example.";
		await primary(zone);
		await put(zone, "lan", [2]);
		await forward(["lan", "guest"]);
		const snap = await snapshot();
		await put(zone, "lan", [2, 3]);
		await forward(["lan", "office"]);
		await restore(snap);
		await put(zone, "lan", [2, 7]);
		await forward(["lan", "guest"]);
		const out = await outcome(call("view.resolve", { view: "lan", resolutions: { [zone]: { replace: "office" }, [FORWARD]: { replace: "office" } } }));
		expect({ is: out.is, after: state(zone), list: listOf(FORWARD) }).toEqual({ is: "resolved", after: ["office www 1 10.0.10.2,10.0.10.7"], list: ["office", "guest"] });
	});
});
