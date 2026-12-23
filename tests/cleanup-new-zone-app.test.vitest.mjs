/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/cleanup-new-zone-app.test.vitest.mjs
 *	@Date: 2026-12-23T12:00:00-08:00 (1798056000)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T12:00:00-08:00 (1798056000)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#84, the clean-up of a compile pass in the way the app runs it: the sqlite store, transactions
 * on, and the pass fired through the scheduler tick (`digby-ext-zones.compile.changed`). The tick runs as its own
 * transactional action, whose write gate refuses its first write when anything was committed after its first read
 * (`action-conflict`: "the action read data that changed before its first write"), so a change that lands between the
 * pass's reads and its first delete leaves the delete undone, and the next pass starts again from fresh reads.
 *
 * Each row holds the pass right before its first tombstone (the store's `applyMutation` of an rrset delete), makes a
 * change through the store's own writers, lets the pass go on, and checks that nothing was wrongly deleted, that the log
 * names the conflict, and that the next pass (a full `recompile`) puts the state right. The change is a zone saved with
 * its records, a zone imported, a left-over changed by a backup restore, and a backup restore that brings the removed
 * zone back with the same record ids and revisions. The last two are the cases `ifRevision` cannot see.
 *
 * The pass is held before it has written anything: a pass that has written holds the write gate, and the change would
 * wait for it. Each row has its own host, so one row's retry backoff and dirty zones never reach the next.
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
const SOA = { mname: "ns1.example.net.", rname: "host.example.net.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
const CHANGED = "digby-ext-zones.compile.changed";
const GONE = "gone.example.com.";
const NEW = "new.example.com.";

/**
 * The pass, as the app fires it: the scheduler's tick, which runs as its own action. The proof script's break runs it
 * outside an action instead (`ZONES84_OUTSIDE=1`: `recompile`), to show that the rows below need the action.
 */
const runPass = (t) => (process.env.ZONES84_OUTSIDE === "1" ? t.api.zones.recompile() : t.scheduler.run(CHANGED));

/** A copy of this package's tree (real files, so the caller's identity is this package) plus probe leaves for the backup surface. */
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

const lines = [];
let warn;
beforeAll(() => {
	warn = console.warn;
	console.warn = (message) => lines.push(String(message));
});
afterAll(() => {
	console.warn = warn;
});

/** A host of its own (sqlite, transactions on) with the helpers the rows use, torn down afterwards. */
async function withHost(body) {
	const data = scratchDir("zones84-data-");
	const fixture = scratchDir("zones84-fixture-");
	const t = await composeTestHost({
		ext: writeFixture(fixture),
		packages: [pkg("rummage-ext-store"), pkg("rummage-ext-store-driver-sqlite")],
		store: "sqlite",
		app: "digby",
		storage: { dir: data },
		surfaces: { store: { backup: ["@cldmv/digby-ext-zones"] } },
		actions: { observe: true, transactions: true, effects: true }
	});
	const h = {
		t,
		act: (leaf, ...input) => t.actions.act(`zones.${leaf}`, input, ADMIN),
		live: (type) =>
			t.storage.raw
				.prepare("SELECT id, row_version, data FROM store__records WHERE record_type = ? AND deleted_at IS NULL")
				.all(type)
				.map((r) => ({ ...JSON.parse(r.data), id: r.id, rowVersion: r.row_version })),
		snapshot: () => t.api.zones.probe.snapshot(path.join(data, "default", "backups")),
		restore: (snap) => t.api.zones.probe.restore(snap.path)
	};
	h.rrsets = (zone) => h.live("rrset").filter((r) => r.zone === zone);
	h.zone = (name) => h.live("zone").find((z) => z.name === name);
	h.primary = async (zone) => {
		await h.act("record.set", { name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
		await h.act("record.set", { zone, name: zone, type: 2, records: [{ target: "ns1.example.net." }] });
		await h.act("record.set", { zone, name: `www.${zone}`, type: 1, records: [{ address: "10.0.10.1" }] });
	};
	h.drop = (zone) => h.act("record.remove", { id: h.zone(zone).id, type: "zone" });
	/** Wait out the tick's quiet window and fire it: the boot state and every earlier change are served. */
	h.settle = async () => {
		await new Promise((resolve) => setTimeout(resolve, 350));
		await runPass(t);
	};
	try {
		return await body(h);
	} finally {
		await t.close();
		rmSync(data, { recursive: true, force: true });
		rmSync(fixture, { recursive: true, force: true });
	}
}

/**
 * Fire the pass through the tick and hold it right before its first rrset tombstone; `during` runs while it is held (the
 * store's other writers are free: the pass has written nothing, so it holds no gate); then the pass goes on.
 */
async function heldTick(h, during) {
	await new Promise((resolve) => setTimeout(resolve, 350)); // the tick's quiet window
	lines.length = 0;
	const state = { used: false, reached: Promise.withResolvers(), go: Promise.withResolvers() };
	const hold = (repository) =>
		new Proxy(repository, {
			get(target, key) {
				const member = Reflect.get(target, key, target);
				if (typeof member !== "function") return member;
				return (...args) => {
					const [mutation] = args;
					if (state.used || key !== "applyMutation" || mutation?.op !== "delete" || mutation?.recordType !== "rrset") return member.apply(target, args);
					state.used = true;
					state.reached.resolve();
					return state.go.promise.then(() => member.apply(target, args));
				};
			}
		});
	const off = h.t.fault("store.partition", { answer: (partition) => ({ ...partition, repository: hold(partition.repository) }) });
	try {
		const run = runPass(h.t).then(
			(value) => ({ value }),
			(error) => ({ error })
		);
		// The pass is held at its first delete, not finished: the check that keeps a red row honest.
		expect(await Promise.race([state.reached.promise.then(() => "held"), run.then(() => "finished")])).toBe("held");
		await during();
		state.go.resolve();
		const out = await run;
		expect(out.error).toBeUndefined();
	} finally {
		state.go.resolve();
		off();
	}
}

/** The log names the action's conflict: the delete did not happen in this pass. */
const conflictLogged = () => expect(lines.join("\n")).toMatch(/changed before its first write/);

const fileText = (zone) =>
	`$ORIGIN ${zone}\n$TTL 3600\n@ IN SOA ns1.example.net. host.example.net. 5 7200 900 1209600 3600\n@ IN NS ns1.example.net.\nwww IN A 10.0.10.1\n`;

describe("the clean-up as the app runs it: sqlite, transactions on, the pass through the scheduler tick (CLDMV/digby#84)", () => {
	it("a zone saved between the pass's reads and its first delete: its records stay, nothing is deleted, the next pass removes the left-overs and compiles the zone", async () => {
		await withHost(async (h) => {
			await h.settle();
			await h.primary(GONE);
			await h.settle();
			await h.drop(GONE);
			expect(h.rrsets(GONE)).toHaveLength(2);
			await heldTick(h, async () => {
				await h.primary(NEW);
				// The save finished while the pass is held, and the left-overs are still there.
				expect(h.rrsets(NEW)).toHaveLength(2);
				expect(h.rrsets(GONE)).toHaveLength(2);
			});
			conflictLogged();
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length }).toEqual({ new: 2, left: 2 });
			await h.t.api.zones.recompile();
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length, serial: Number.isInteger(h.zone(NEW).serial) }).toEqual({ new: 2, left: 0, serial: true });
		});
	}, 180_000);

	it("a zone imported between the pass's reads and its first delete: everything of the import stays, the next pass removes the left-overs", async () => {
		await withHost(async (h) => {
			await h.settle();
			await h.primary(GONE);
			await h.settle();
			await h.drop(GONE);
			await heldTick(h, async () => {
				await h.act("import.file", fileText(NEW), { mode: "create" });
				expect(h.rrsets(NEW)).toHaveLength(2);
			});
			conflictLogged();
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length }).toEqual({ new: 2, left: 2 });
			await h.t.api.zones.recompile();
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length }).toEqual({ new: 2, left: 0 });
		});
	}, 180_000);

	it("a left-over changed between the pass's reads and its first delete (a backup restore puts an older state of it back): this pass does not delete it, the next pass reads it again and removes it", async () => {
		await withHost(async (h) => {
			await h.settle();
			await h.primary(GONE);
			await h.settle();
			const first = await h.snapshot(); // the zone stored, its records at their first revision
			await h.drop(GONE);
			const removed = await h.snapshot(); // the zone removed, its records still there as they were
			await h.restore(first); // the zone is back,
			await h.act("record.set", { zone: GONE, name: `www.${GONE}`, type: 1, records: [{ address: "10.0.10.9" }] }); // a record is edited,
			await h.drop(GONE); // and the zone is removed again: the left-over carries the edit
			const www = () => h.rrsets(GONE).find((r) => r.type === 1);
			expect(www().records).toEqual(["10.0.10.9"]);
			await heldTick(h, async () => {
				await h.restore(removed); // the zone stays removed; the record is back as it was before the edit
				expect(www().records).toEqual(["10.0.10.1"]);
			});
			conflictLogged();
			expect({ left: h.rrsets(GONE).length, address: www()?.records }).toEqual({ left: 2, address: ["10.0.10.1"] });
			await h.t.api.zones.recompile();
			expect(h.rrsets(GONE)).toHaveLength(0);
		});
	}, 240_000);

	it("a backup restore that brings the removed zone back with its records and the same revisions: the zone and its records stay, the next pass compiles it", async () => {
		await withHost(async (h) => {
			await h.settle();
			await h.primary(GONE);
			await h.settle();
			const snap = await h.snapshot();
			await h.drop(GONE);
			expect(h.zone(GONE)).toBeUndefined();
			await heldTick(h, async () => {
				await h.restore(snap);
				expect(h.zone(GONE)).toBeDefined();
			});
			conflictLogged();
			expect({ zone: h.zone(GONE) !== undefined, records: h.rrsets(GONE).length }).toEqual({ zone: true, records: 2 });
			await h.t.api.zones.recompile();
			expect({ zone: h.zone(GONE) !== undefined, records: h.rrsets(GONE).length, serial: Number.isInteger(h.zone(GONE).serial) }).toEqual({ zone: true, records: 2, serial: true });
		});
	}, 240_000);
});
