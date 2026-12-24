/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/index-host.mjs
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
 * @fileoverview What the record-index suites share (CLDMV/digby#58): a copy of this package that adds probe leaves,
 * `zones.probe.find(type, where)` (this package's own `records.find`) and `zones.probe.snapshot` / `restore` (the
 * store's backup surface), optionally as the package was BEFORE the indexes;
 * the composed host over it; the records both drivers are compared on; and the sqlite statements and plans a call runs.
 */

import { composeTestHost, scratchDir } from "@cldmv/rummage/testing";
import { storeIndexName } from "@cldmv/rummage/storage";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { cpSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { expect } from "vitest";
import manifest from "../../rummage.manifest.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
export const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
export const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
export const root = fileURLToPath(new URL("../..", import.meta.url));

export const OWNER = "@cldmv/digby-ext-zones";
export const MIGRATION_NAME = "20261224000000_record_indexes";
export const INDEX = {
	zoneKey: storeIndexName(OWNER, "zone", ["key"]),
	rrsetKey: storeIndexName(OWNER, "rrset", ["key"]),
	rrsetOwner: storeIndexName(OWNER, "rrset", ["owner"]),
	rrsetZone: storeIndexName(OWNER, "rrset", ["zone"])
};
export const ADA = { sub: "p_ada", email: "ada@example.com", deviceId: "d_ada", isAdmin: true, roles: [] };

export const ZONE = "idx.example.com.";
export const OTHER = "other.example.net.";
export const EMPTY = "empty.example.org.";
export const soa = (zone) => ({ mname: `ns1.${zone}`, rname: `host.${zone}`, serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 });

/**
 * A copy of this package's tree (real files, so the caller's identity is this package) with the probe leaves.
 * `before: true` is the package as it was before the indexes: no `fields`, no `indexes`, no migration.
 * @returns {{ base: string, dir: string }} `base` is the scratch folder to remove
 */
export function copyPackage({ before = false } = {}) {
	const base = scratchDir("zones-index-pkg-");
	const dir = path.join(base, "zones");
	mkdirSync(dir, { recursive: true });
	for (const name of readdirSync(root)) if (!["tmp", "tests", ".git", "node_modules"].includes(name)) cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
	symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
	mkdirSync(path.join(dir, "src", "api", "zones", "probe"), { recursive: true });
	const leaf = (name, params, call) => writeFileSync(path.join(dir, "src/api/zones/probe", `${name}.mjs`), `import { self } from "@cldmv/rummage/runtime";\nexport default async function ${name}(${params}) {\n\treturn ${call};\n}\n`);
	leaf("find", "type, where", "self.host.records.find(type, where)");
	leaf("snapshot", "destDir", "self.store.backup.partition.run({ destDir })");
	leaf("restore", "file", "self.store.backup.partition.restore(file)");
	if (before) {
		const records = Object.fromEntries(Object.entries(manifest.records).map(([type, { fields, indexes, ...rest }]) => [type, rest]));
		writeFileSync(path.join(dir, "rummage.manifest.mjs"), `export default ${JSON.stringify({ ...manifest, records })};\n`);
		rmSync(path.join(dir, "sql", "migrations", MIGRATION_NAME), { recursive: true, force: true });
	}
	return { base, dir };
}

/** The composed host over a package copy, the digby app's action posture. `store` is "sqlite", "memory" or null. */
export async function compose(dir, store, extra = {}) {
	const packages = store === "sqlite" ? [storeDir, sqliteDir] : store === "memory" ? [storeDir] : [];
	// A host with no store has no database to run an action in.
	return composeTestHost({ ext: dir, packages, store, app: "digby", ...(store ? { actions: { observe: true, transactions: true, effects: true } } : {}), ...extra });
}

/** The records the suites compare: two zones with rrsets (one rrset removed, one written twice under two spellings), one empty zone. */
export async function seed(t) {
	const set = (mutation) => t.api.zones.record.set(mutation);
	const a = (zone, name, last) => set({ zone, name: `${name}.${zone}`, type: 1, records: [`10.0.10.${last}`] });
	for (const zone of [ZONE, OTHER, EMPTY]) await set({ name: zone, kind: "primary", soa: soa(zone), defaultTtl: 3600 });
	for (const zone of [ZONE, OTHER]) {
		await set({ zone, name: zone, type: 2, records: [{ target: `ns1.${zone}` }] });
		await a(zone, "www", 1);
		await a(zone, "ns1", 2);
	}
	await a(ZONE, "mail", 3);
	const gone = await a(ZONE, "gone", 4);
	await t.api.zones.record.remove({ id: gone.record.id });
	// The same rrset under another spelling: an update of the one row.
	await set({ zone: "IDX.Example.COM.", name: "WWW.idx.example.com.", type: 1, records: ["10.0.10.9"] });
}

/** An rrset row as the comparisons read it. */
export const shape = (row) => `${row.name.toLowerCase()} ${row.type} ${row.records.join(",")}`;

/** The idx zone's live rrsets after {@link seed}, in the order they were created. */
export const ZONE_ROWS = [`${ZONE} 2 ns1.${ZONE}`, `www.${ZONE} 1 10.0.10.9`, `ns1.${ZONE} 1 10.0.10.2`, `mail.${ZONE} 1 10.0.10.3`];

/** The index names present in the host database. */
export const indexesOf = (raw) =>
	raw
		.prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
		.all()
		.map((r) => r.name)
		.filter((name) => name.startsWith("idx_store_cldmv_digby_ext_zones_"))
		.sort();

/**
 * The statements `fn` itself runs on the records table, each with its query plan. The compile tick runs on its own timer
 * in the same host, so a statement counts only when it comes from `fn`'s own async chain.
 */
export async function plans(raw, fn) {
	const chain = new AsyncLocalStorage();
	const real = raw.prepare;
	const calls = [];
	raw.prepare = (sql) => {
		const stmt = real.call(raw, sql);
		for (const method of ["all", "get", "run"]) {
			const run = stmt[method];
			if (typeof run === "function") stmt[method] = (...params) => (chain.getStore() && calls.push({ sql, params }), run.apply(stmt, params));
		}
		return stmt;
	};
	try {
		await chain.run(true, fn);
	} finally {
		raw.prepare = real;
	}
	return calls
		.filter((c) => /^\s*select\b/i.test(c.sql) && c.sql.includes("store__records"))
		.map((c) => ({
			sql: c.sql,
			plan: raw
				.prepare(`EXPLAIN QUERY PLAN ${c.sql}`)
				.all(...c.params)
				.map((r) => r.detail)
				.join(" | ")
		}));
}

/** Every field lookup among `calls` reads through one of the declared indexes; returns the names used. */
export function indexedBy(calls) {
	const lookups = calls.filter((c) => c.sql.includes("json_extract("));
	expect(lookups.length, "no field lookup reached the database").toBeGreaterThan(0);
	const used = new Set();
	for (const { plan } of lookups) {
		expect(plan).not.toMatch(/\bSCAN store__records\b/);
		const name = Object.values(INDEX).find((n) => plan.includes(`USING INDEX ${n}`));
		expect(name, plan).toBeDefined();
		used.add(name);
	}
	return [...used].sort();
}
