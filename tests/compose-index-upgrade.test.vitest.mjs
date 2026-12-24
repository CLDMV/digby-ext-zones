/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-index-upgrade.test.vitest.mjs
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
 * @fileoverview A database made before the record indexes (CLDMV/digby#58): it opens, gets the indexes and finds its
 * old rows; one with no record store yet takes them when the store arrives, on a later start or later in the same one
 * (CLDMV/rummage#1440).
 */

import { afterAll, describe, expect, it } from "vitest";
import { install } from "@cldmv/rummage/storage";
import { scratchDir } from "@cldmv/rummage/testing";
import { rmSync } from "node:fs";
import path from "node:path";
import { copyPackage, compose, indexedBy, indexesOf, plans, seed, shape, sqliteDir, root, INDEX, MIGRATION_NAME, ZONE, ZONE_ROWS } from "./helpers/index-host.mjs";

const before = copyPackage({ before: true });
const after = copyPackage();
const scratch = [before.base, after.base];
const dataDir = () => {
	const dir = scratchDir("zones-index-data-");
	scratch.push(dir);
	return dir;
};
afterAll(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** Compose, run `fn`, close: one host is open at a time. */
async function booted(dir, store, storage, fn) {
	const t = await compose(dir, store, { storage: { dir: storage } });
	try {
		return await fn(t);
	} finally {
		await t.close();
	}
}
const applied = (raw) => raw.prepare("SELECT name FROM _migrations WHERE name = ?").all(MIGRATION_NAME).length;
const names = Object.values(INDEX).sort();

describe("a database made before the record indexes (CLDMV/digby#58)", () => {
	it("opens, gets the indexes, and finds and updates its old records through them", async () => {
		const storage = dataDir();
		const old = await booted(before.dir, "sqlite", storage, async (t) => {
			await seed(t);
			expect(indexesOf(t.storage.raw)).toEqual([]);
			const got = await t.api.zones.get(ZONE);
			return { zone: got.id, rrsets: got.rrsets.map((r) => r.id) };
		});
		await booted(after.dir, "sqlite", storage, async (t) => {
			const raw = t.storage.raw;
			expect(indexesOf(raw)).toEqual(names);
			let got;
			expect(indexedBy(await plans(raw, async () => (got = await t.api.zones.get(ZONE))))).toEqual([INDEX.zoneKey, INDEX.rrsetZone].sort());
			expect([got.id, got.rrsets.map((r) => r.id)]).toEqual([old.zone, old.rrsets]);
			expect(got.rrsets.map(shape)).toEqual(ZONE_ROWS);
			const set = await t.api.zones.record.set({ zone: ZONE, name: `www.${ZONE}`, type: 1, records: ["10.0.10.50"] });
			expect(set.record.id).toBe(old.rrsets[1]);
		});
		// Back to the version before, which declares nothing, and forward again: the indexes stay and nothing is applied twice.
		for (const dir of [before.dir, after.dir]) {
			await booted(dir, "sqlite", storage, async (t) => {
				expect(t.init.errors).toEqual([]);
				expect([indexesOf(t.storage.raw), applied(t.storage.raw)]).toEqual([names, 1]);
				expect((await t.api.zones.get(ZONE)).rrsets.map((r) => r.id)).toEqual(old.rrsets);
				const last = dir === before.dir ? 51 : 52;
				await t.api.zones.record.set({ zone: ZONE, name: `www.${ZONE}`, type: 1, records: [`10.0.10.${last}`] });
				expect((await t.api.zones.get(ZONE)).rrsets[1].records).toEqual([`10.0.10.${last}`]);
			});
		}
	}, 300_000);

	it("with no record store yet, waits without an error and takes the indexes on the first start that has it", async () => {
		const storage = dataDir();
		await booted(before.dir, null, storage, () => {});
		await booted(after.dir, null, storage, (t) => {
			expect(t.init.errors).toEqual([]);
			expect(applied(t.storage.raw)).toBe(0);
		});
		await booted(after.dir, "sqlite", storage, async (t) => {
			expect(t.init.errors).toEqual([]);
			expect(applied(t.storage.raw)).toBe(1);
			expect(indexesOf(t.storage.raw)).toEqual(names);
			await seed(t);
			expect((await t.api.zones.get(ZONE)).rrsets.map(shape)).toEqual(ZONE_ROWS);
		});
	}, 300_000);

	// The order of packages: this package's migration runs first, the store's tables are created after it, and rummage
	// looks once more. Composed hosts always order rummage's own driver first, so this drives the storage service.
	it("run before the store in the same start, its migration waits and is applied after the store's", async () => {
		const storage = await install({ dir: dataDir() });
		try {
			expect(await storage.registerExtensionMigrations("digby.zones", path.join(root, "sql", "migrations"))).toBe(0);
			await storage.registerExtensionMigrations("store-driver-sqlite", path.join(sqliteDir, "sql", "migrations"));
			expect(await storage.waiting.apply()).toEqual({ applied: [{ extId: "digby.zones", count: 1 }], waiting: [], failed: [] });
			expect(indexesOf(storage.raw)).toEqual(names);
		} finally {
			storage.close();
		}
	});
});
