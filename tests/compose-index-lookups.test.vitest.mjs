/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-index-lookups.test.vitest.mjs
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
 * @fileoverview The lookups on the composed sqlite host (CLDMV/digby#58): each one reads through its index, every
 * write path stores text or nothing in the declared fields, a wrong type is refused with a readable answer, and a
 * database without the indexes shows rummage's error, never "no records".
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UUID } from "@cldmv/rummage/uuid";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { writeMachinesStandin, removeMachinesStandin } from "./helpers/machines-standin.mjs";
import { copyPackage, compose, indexedBy, indexesOf, plans, seed, soa, shape, storeDir, sqliteDir, root, ADA, INDEX, MIGRATION_NAME, OTHER, OWNER, ZONE, ZONE_ROWS } from "./helpers/index-host.mjs";

const machinesDir = writeMachinesStandin();
let pkg, t;
beforeAll(async () => {
	pkg = copyPackage();
	t = await compose(pkg.dir, "sqlite", { packages: [storeDir, sqliteDir, machinesDir], surfaces: { store: { backup: [OWNER] } } });
	await seed(t);
}, 300_000);
afterAll(async () => {
	await t?.close();
	rmSync(pkg.base, { recursive: true, force: true });
	removeMachinesStandin(machinesDir);
});

const apply = (mutation) => t.as(ADA).invoke("records.apply", { opId: UUID.TB().toString(), ...mutation });
const settle = (p) =>
	p.then(
		(value) => ({ ok: true, value }),
		(err) => ({ ok: false, code: err?.code ?? null, message: String(err?.message ?? err) })
	);
const rows = () => t.storage.raw.prepare("SELECT id, record_type, data, deleted_at, json_type(data, '$.key') AS k, json_type(data, '$.owner') AS o, json_type(data, '$.zone') AS z FROM store__records ORDER BY id").all();
/** Run `sql` while no transaction is open: inside one of the compile tick's, a rollback would take it back. */
async function outside(raw, sql) {
	while (raw.inTransaction()) await new Promise(setImmediate);
	raw.exec(sql);
}
const www = () => rows().find((r) => r.record_type === "rrset" && JSON.parse(r.data).key === `${ZONE}|www.${ZONE}|1|null|manual`);

describe("the record lookups on sqlite (CLDMV/digby#58)", () => {
	it("each lookup reads through its index, and zones.get reads no record type whole", async () => {
		const raw = t.storage.raw;
		const find = (type, where) => plans(raw, () => t.api.zones.probe.find(type, where));
		expect(indexedBy(await find("zone", { key: ZONE }))).toEqual([INDEX.zoneKey]);
		expect(indexedBy(await find("rrset", { key: `${ZONE}|www.${ZONE}|1|null|manual` }))).toEqual([INDEX.rrsetKey]);
		expect(indexedBy(await find("rrset", { owner: `${ZONE}|www.${ZONE}` }))).toEqual([INDEX.rrsetOwner]);
		expect(indexedBy(await find("rrset", { zone: ZONE }))).toEqual([INDEX.rrsetZone]);

		// A pass that ran while the seed's removed rrset still stood leaves its id to be asked for once; the pass after it doesn't.
		await t.api.zones.recompile();
		const got = await plans(raw, () => t.api.zones.get(ZONE));
		expect(indexedBy(got)).toEqual([INDEX.zoneKey, INDEX.rrsetZone].sort());
		expect(got.filter((c) => !c.sql.includes("json_extract("))).toEqual([]);

		const set = await plans(raw, () => t.api.zones.record.set({ zone: ZONE, name: `www.${ZONE}`, type: 1, records: ["10.0.10.9"] }));
		expect(indexedBy(set)).toEqual(expect.arrayContaining([INDEX.zoneKey, INDEX.rrsetKey, INDEX.rrsetOwner]));
	});

	it("every write path stores text or nothing in key, owner and zone", async () => {
		// A zone and an rrset changed by hand, a file imported and then replaced, a sourced row, the compile pass's serial,
		// and a backup restored.
		await t.api.zones.record.set({ name: OTHER, kind: "primary", defaultTtl: 7200 });
		const file = (last) =>
			["$ORIGIN filed.example.com.", "$TTL 300", "@ SOA ns1.filed.example.com. host.filed.example.com. 1 7200 900 1209600 300", "@ NS ns1.filed.example.com.", `ns1 A 10.0.10.${last}`].join("\n") + "\n";
		await t.api.zones.import.file(file(20), { name: "filed.example.com." });
		await t.api.zones.import.file(file(21), { mode: "replace" });
		const sourced = await t.api.machines.apply({ recordType: "rrset", op: "create", id: UUID.TB().toString(), fields: { zone: ZONE, name: `box.${ZONE}`, type: 1, view: null, ttl: null, records: ["10.0.10.30"], comment: null, source: "machines" } });
		expect(sourced.status).toBe("applied");
		await t.api.zones.recompile();

		const snapshot = await t.api.zones.probe.snapshot(path.join(t.dataDir, "default", "backups"));
		// The live rows: what a restore leaves of a row made after the snapshot is the store's business.
		const live = () => rows().flatMap((r) => (r.deleted_at == null ? [r.id] : []));
		const held = live();
		await t.api.zones.record.set({ zone: ZONE, name: `after.${ZONE}`, type: 1, records: ["10.0.10.31"] });
		await t.api.zones.record.remove({ id: www().id });
		await t.api.zones.probe.restore(snapshot.path);
		expect(live()).toEqual(held);

		const stored = rows();
		expect(stored.some((r) => r.deleted_at != null)).toBe(true);
		expect(stored.some((r) => r.record_type === "zone" && Number.isInteger(JSON.parse(r.data).serial))).toBe(true);
		for (const row of stored) {
			expect([row.record_type, row.k, row.o, row.z], row.data).toEqual(row.record_type === "zone" ? ["zone", "text", null, null] : ["rrset", "text", "text", "text"]);
		}
	});

	it("a value of the wrong type in zone is refused with a readable answer, and one sent as key or owner is replaced", async () => {
		const before = rows().length;
		const row = www();
		const badCreate = await settle(apply({ recordType: "rrset", op: "create", id: UUID.TB().toString(), fields: { zone: 5, name: `n.${ZONE}`, type: 1, records: ["10.0.10.40"] } }));
		expect([badCreate.ok, badCreate.code]).toEqual([false, "BAD_OWNER"]);
		expect(badCreate.message).toMatch(/an rrset names its zone/);
		const badUpdate = await settle(apply({ recordType: "rrset", op: "update", id: row.id, fields: { zone: 5 } }));
		expect([badUpdate.ok, badUpdate.code]).toEqual([false, "BAD_OWNER"]);
		expect(badUpdate.message).toMatch(/does not parse as an absolute name/);
		const badSet = await settle(t.api.zones.record.set({ zone: 5, name: `n.${ZONE}`, type: 1, records: ["10.0.10.40"] }));
		expect([badSet.ok, badSet.code]).toEqual([false, "BAD_OWNER"]);
		expect(rows()).toHaveLength(before);

		const taken = async (mutation) => expect(["applied", "noop"]).toContain((await apply(mutation)).status);
		await taken({ recordType: "rrset", op: "update", id: row.id, fields: { key: 5, owner: 5 } });
		const zone = rows().find((r) => r.record_type === "zone" && JSON.parse(r.data).key === ZONE);
		await taken({ recordType: "zone", op: "update", id: zone.id, fields: { key: 5, disabled: false } });
		expect(JSON.parse(www().data)).toMatchObject({ key: `${ZONE}|www.${ZONE}|1|null|manual`, owner: `${ZONE}|www.${ZONE}`, zone: ZONE });
		expect(rows().find((r) => r.id === zone.id).k).toBe("text");
	});

	// Last: it takes the indexes away.
	it("without the indexes every read and write that looks a record up shows the error, never an empty answer", async () => {
		const raw = t.storage.raw;
		const listed = (await t.api.zones.get(ZONE)).rrsets.map(shape);
		await outside(
			raw,
			Object.values(INDEX)
				.map((name) => `DROP INDEX IF EXISTS ${name};`)
				.join("\n")
		);
		// The compile tick may still write a zone's serial and fingerprint; everything else must stand.
		const kept = () =>
			rows().map((r) => {
				const { serial, fingerprint, ...data } = JSON.parse(r.data);
				return [r.id, r.deleted_at == null, data];
			});
		const before = kept();
		const text = ["$ORIGIN late.example.com.", "$TTL 300", "@ SOA ns1.late.example.com. host.late.example.com. 1 7200 900 1209600 300", "@ NS ns1.late.example.com."].join("\n") + "\n";
		const attempts = {
			get: () => t.api.zones.get(ZONE),
			check: () => t.api.zones.check(ZONE),
			export: () => t.api.zones.export.file(ZONE),
			visibility: () => t.api.zones.visibility({ zone: ZONE, change: { op: "set", rrset: { zone: ZONE, name: `n.${ZONE}`, type: 1, records: ["10.0.10.41"] } } }),
			import: () => t.api.zones.import.file(text, { name: "late.example.com.", dryRun: true }),
			setZone: () => t.api.zones.record.set({ name: "late.example.com.", kind: "primary", soa: soa("late.example.com."), defaultTtl: 3600 }),
			setRrset: () => t.api.zones.record.set({ zone: ZONE, name: `n.${ZONE}`, type: 1, records: ["10.0.10.41"] }),
			apply: () => apply({ recordType: "rrset", op: "create", id: UUID.TB().toString(), fields: { zone: ZONE, name: `n.${ZONE}`, type: 1, records: ["10.0.10.41"] } })
		};
		for (const [what, run] of Object.entries(attempts)) {
			const outcome = await settle(run());
			expect(outcome.ok, what).toBe(false);
			expect(outcome.message, what).toMatch(/expected index 'idx_store_cldmv_digby_ext_zones_/);
		}
		expect(kept()).toEqual(before);

		// The migration run again over the rows already there: the same answers.
		await outside(raw, readFileSync(path.join(root, "sql", "migrations", MIGRATION_NAME, "migration.sql"), "utf8"));
		expect(indexesOf(raw)).toEqual(Object.values(INDEX).sort());
		expect((await t.api.zones.get(ZONE)).rrsets.map(shape)).toEqual(listed);
		expect(listed.slice(0, 4)).toEqual(ZONE_ROWS);
		expect((await attempts.setRrset()).status).toBe("applied");
	});
});
