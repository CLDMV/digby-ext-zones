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
import { AsyncLocalStorage } from "node:async_hooks";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const pkg = (name) => path.join(rummageDir, "packages", name);
const root = fileURLToPath(new URL("..", import.meta.url));
const SOA = { mname: "ns1.example.net.", rname: "host.example.net.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
const CHANGED = "digby-ext-zones.compile.changed";
const GONE = "gone.example.com.";
const NEW = "new.example.com.";

/** The scheduler's tick: one pass, as its own transactional action (what the app runs). */
const tick = (t) => t.scheduler.run(CHANGED);
/** The break (`ZONES84_OUTSIDE=1`): the same pass outside an action, through `recompile`, to show the rows need the action. */
const OUTSIDE = process.env.ZONES84_OUTSIDE === "1";
/** Marks the calls of the pass a row started itself, so a hold catches only those and never the host's own timer. */
const mine = new AsyncLocalStorage();
const DEADLINE = 15_000;
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `done()` until it is true or the deadline passes; `step()` runs between the checks (it fires the tick). */
async function until(done, step, what) {
	const end = Date.now() + DEADLINE;
	while (!(await done())) {
		if (Date.now() > end) throw new Error(`${what}: not reached within ${DEADLINE} ms`);
		await step();
		await nap(25);
	}
}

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
	/** Fire the tick until the zone's serial is stored (the pass compiled it): a conflict of the host's own bookkeeping only delays it. */
	h.settle = async (zone) => {
		await until(
			() => Number.isInteger(h.zone(zone)?.serial),
			() => tick(t).catch(() => {}),
			`the serial of ${zone}`
		);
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
 * Hold the first rrset tombstone of the pass, THEN run `due()` (the last write, which makes the pass due), then fire the
 * pass until the hold is reached. Putting the hold in place first means the host's own timer cannot clean up before it. In
 * an action, the tick is fired again and again (the quiet window of the job has to pass; the host's timer may start the
 * pass as well, it is the same job and the same kind of action). In the break the pass is `recompile`, started right after
 * `due()` and the only call the hold catches. `during()` runs while the pass is held (the store's writers are free, the
 * pass has written nothing and holds no gate); then the pass goes on and ends.
 */
async function heldTick(h, due, during) {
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
					if (OUTSIDE && mine.getStore() !== true) return member.apply(target, args);
					state.used = true;
					state.reached.resolve();
					return state.go.promise.then(() => member.apply(target, args));
				};
			}
		});
	const off = h.t.fault("store.partition", { answer: (partition) => ({ ...partition, repository: hold(partition.repository) }) });
	const runs = [];
	const fire = () => runs.push((OUTSIDE ? mine.run(true, () => h.t.api.zones.recompile()) : tick(h.t)).then((value) => ({ value }), (error) => ({ error })));
	try {
		await due();
		fire();
		let reached = false;
		state.reached.promise.then(() => (reached = true));
		await until(
			() => reached,
			() => (OUTSIDE ? undefined : fire()),
			"the pass held at its first delete"
		);
		await during();
		// The host's own timer may have started the held pass: a tick fired while it runs waits for exactly that pass.
		if (!OUTSIDE) fire();
		state.go.resolve();
		for (const out of await Promise.all(runs)) expect(out.error).toBeUndefined();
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
	// Every row: the zone GONE is stored and compiled, then removed by the last write, which makes its records left-overs
	// and the pass due. The hold is in place before that write (`heldTick`), so the host's own timer cannot clean up first.
	const dropGone = (h) => async () => {
		await h.drop(GONE);
		expect(h.rrsets(GONE)).toHaveLength(2);
	};
	const state = (h, zone) => ({ zone: h.zone(zone) !== undefined, records: h.rrsets(zone).length });

	it("a zone saved between the pass's reads and its first delete: its records stay, nothing is deleted, and the scheduler's own retry removes the left-overs and compiles the zone", async () => {
		await withHost(async (h) => {
			await h.primary(GONE);
			await h.settle(GONE);
			await heldTick(h, dropGone(h), async () => {
				await h.primary(NEW);
				// The save finished while the pass is held, and the left-overs are still there.
				expect(h.rrsets(NEW)).toHaveLength(2);
				expect(h.rrsets(GONE)).toHaveLength(2);
			});
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length }).toEqual({ new: 2, left: 2 });
			conflictLogged();
			// The recovery is the app's own: the zone stayed dirty, and the tick (not `recompile`) retries it after its backoff.
			await until(
				() => h.rrsets(GONE).length === 0 && Number.isInteger(h.zone(NEW)?.serial),
				() => tick(h.t).catch(() => {}),
				"the retry of the scheduler removes the left-overs and compiles the new zone"
			);
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length }).toEqual({ new: 2, left: 0 });
		});
	}, 180_000);

	it("a zone imported between the pass's reads and its first delete: everything of the import stays, the next pass removes the left-overs", async () => {
		await withHost(async (h) => {
			await h.primary(GONE);
			await h.settle(GONE);
			await heldTick(h, dropGone(h), async () => {
				await h.act("import.file", fileText(NEW), { mode: "create" });
				expect(h.rrsets(NEW)).toHaveLength(2);
			});
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length }).toEqual({ new: 2, left: 2 });
			conflictLogged();
			await h.t.api.zones.recompile();
			expect({ new: h.rrsets(NEW).length, left: h.rrsets(GONE).length }).toEqual({ new: 2, left: 0 });
		});
	}, 180_000);

	it("a left-over changed between the pass's reads and its first delete (a backup restore puts an older state of it back): this pass does not delete it, the next pass reads it again and removes it", async () => {
		await withHost(async (h) => {
			await h.primary(GONE);
			await h.settle(GONE);
			const first = await h.snapshot(); // the zone stored, its records at their first revision
			// The zone removed, its records still there as they were. The host's timer may clean up before the snapshot is taken:
			// both left-overs still stored after it means the snapshot has them, otherwise the setup starts again.
			let removed = null;
			const removedWithLeftOvers = async () => {
				await h.drop(GONE);
				const snap = await h.snapshot();
				if (h.rrsets(GONE).length === 2) removed = snap;
				else await h.restore(first);
			};
			await until(() => removed !== null, removedWithLeftOvers, "a snapshot with the zone removed and both left-overs");
			await h.restore(first); // the zone is back,
			await h.act("record.set", { zone: GONE, name: `www.${GONE}`, type: 1, records: [{ address: "10.0.10.9" }] }); // a record is edited,
			const www = () => h.rrsets(GONE).find((r) => r.type === 1);
			await heldTick(h, dropGone(h), async () => {
				// The zone is removed again: the left-over carries the edit.
				expect(www().records).toEqual(["10.0.10.9"]);
				await h.restore(removed); // the zone stays removed; the record is back as it was before the edit
				expect(www().records).toEqual(["10.0.10.1"]);
			});
			expect({ left: h.rrsets(GONE).length, address: www()?.records }).toEqual({ left: 2, address: ["10.0.10.1"] });
			conflictLogged();
			await h.t.api.zones.recompile();
			expect(h.rrsets(GONE)).toHaveLength(0);
		});
	}, 240_000);

	it("a backup restore that brings the removed zone back with its records and the same revisions: the zone and its records stay, the next pass compiles it", async () => {
		await withHost(async (h) => {
			await h.primary(GONE);
			await h.settle(GONE);
			const snap = await h.snapshot();
			await heldTick(
				h,
				async () => {
					await h.drop(GONE);
					expect(h.zone(GONE)).toBeUndefined();
				},
				async () => {
					await h.restore(snap);
					expect(h.zone(GONE)).toBeDefined();
				}
			);
			// The records first: outside an action they are gone here, and this is the difference the break shows.
			expect(state(h, GONE)).toEqual({ zone: true, records: 2 });
			conflictLogged();
			expect(await h.t.api.zones.recompile()).toContainEqual(expect.objectContaining({ zone: GONE, ok: true }));
			expect(state(h, GONE)).toEqual({ zone: true, records: 2 });
		});
	}, 240_000);
});
