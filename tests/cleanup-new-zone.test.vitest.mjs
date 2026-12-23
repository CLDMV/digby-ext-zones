/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/cleanup-new-zone.test.vitest.mjs
 *	@Date: 2026-12-23T10:13:00-08:00 (1798049580)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T10:13:00-08:00 (1798049580)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#84: the clean-up at the end of a compile pass must not delete the records of a zone that was
 * saved while the pass was running. The pass reads the zone list, then the private-range setting, then the records
 * (`src/lib/compile-run.mjs`); records whose zone is not in the first list are taken for left-overs of a removed zone
 * and tombstoned. A zone saved with its records between the reads loses them.
 *
 * Every row that holds a pass checks, before it lets the pass go on, that the pass is really held at the named read
 * (the reads made so far), that the save has finished, and that the records exist and nothing has been deleted yet.
 * A row can then only be red because the records were deleted afterwards, not because the setup failed.
 *
 * Part 1 runs the pass over an in-memory store with a gate the test controls. Part 2 runs it through a real
 * `self.zones.recompile()` on the composed host and the real store; the gate sits on the store's repository, right
 * after the zone read resolved, or right before the records read starts.
 */

// The real codec for the lib rows (the composed rows boot their own).
import "./helpers/real-wire.mjs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import path from "node:path";
import { composeTestHost } from "@cldmv/rummage/testing";
import { compileAll } from "../src/lib/compile-run.mjs";
import { foldKey } from "../src/lib/compiler.mjs";

const NOW = new Date(Date.UTC(2026, 11, 23));
const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;
const OLD = "old.example.com.";
const NEW = "new.example.com.";
const GONE = "gone.example.com.";

const zoneRow = (id, name, over = {}) => ({ id, rowVersion: 1, name, kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, ...over });
const rrsetRow = (id, zone, name, type, records) => ({ id, rowVersion: 1, zone, name, type, view: null, ttl: null, records, comment: null, source: "manual" });
/** The stored rows of a zone with an apex NS and one host, the way the store holds them (presentation strings). */
const rowsOf = (zone, prefix) => [
	rrsetRow(`${prefix}1`, zone, zone, NS, ["ns1.example.net."]),
	rrsetRow(`${prefix}2`, zone, `gw.${zone}`, A, ["10.0.10.5"])
];

/**
 * A store with the pass's three reads and a gate the test controls. `hold(point)` makes the pass wait ONCE: "zone"
 * right after the zone list was read, "setting" right after the setting was read (before the records read). Each read
 * hands out the rows as they are when the read is made, so a save made during the hold shows only in later reads.
 */
function gatedStore({ zones = [], rrsets = [] } = {}) {
	const s = { zones, rrsets, reads: [], applied: [], deleted: [], reviews: [], lines: [], gate: null, failZoneRead: 0, zoneReads: 0 };
	const pause = async (point) => {
		const g = s.gate;
		if (!g || g.point !== point || g.used) return;
		g.used = true;
		g.reached.resolve();
		await g.go.promise;
	};
	s.hold = (point) => (s.gate = { point, used: false, reached: Promise.withResolvers(), go: Promise.withResolvers() });
	s.query = async (type) => {
		s.reads.push(`query ${type}`);
		const rows = (type === "zone" ? s.zones : s.rrsets).map((r) => ({ ...r }));
		if (type === "zone") {
			// The nth zone read (counted from 1) fails when the test asks for it.
			if (++s.zoneReads === s.failZoneRead) throw new Error("the zone store is unavailable");
			await pause("zone");
		}
		return rows;
	};
	s.find = async (type, filter) => {
		s.reads.push(`find ${type} ${filter.zone}`);
		return s.rrsets.filter((r) => foldKey(r.zone) === filter.zone).map((r) => ({ ...r }));
	};
	s.readSetting = async (name) => {
		s.reads.push(`setting ${name}`);
		await pause("setting");
		return [];
	};
	s.apply = async (mutation) => {
		if (mutation.recordType === "rrset" && mutation.op === "delete") await pause("delete");
		s.applied.push(mutation);
		if (mutation.recordType === "rrset" && mutation.op === "delete") {
			const row = s.rrsets.find((r) => r.id === mutation.id);
			// The store's own behaviour for a DELETE (rummage-ext-store repository.mjs): it applies whatever revision the
			// request carries, files a review item for a revision it has left, and answers `tombstoned`. It never answers `conflict`.
			if (row && Number.isInteger(mutation.ifRevision) && row.rowVersion !== mutation.ifRevision) s.reviews.push(mutation.id);
			s.deleted.push(mutation.id);
			s.rrsets = s.rrsets.filter((r) => r.id !== mutation.id);
			return { status: "tombstoned", record: null };
		}
		const row = s.zones.find((z) => z.id === mutation.id);
		if (row && mutation.fields) Object.assign(row, mutation.fields);
		return { status: "applied", record: null };
	};
	/** The ids of a zone's stored rrsets, sorted. */
	s.idsOf = (zone) =>
		s.rrsets
			.filter((r) => r.zone === zone)
			.map((r) => r.id)
			.sort();
	return s;
}

const passOver = (s, extra = {}) =>
	compileAll({ query: s.query, find: s.find, apply: s.apply, readSetting: s.readSetting, options: { now: NOW }, snapshots: new Map(), log: (line) => s.lines.push(line), ...extra });

/**
 * Hold a pass at `point`, save the new zone with its records, check the setup, let the pass go on and answer its
 * result. Every check before the release is what keeps a red row honest.
 * @param {ReturnType<typeof gatedStore>} s
 * @param {"zone"|"setting"} point
 * @param {object} [extra] - options for the pass (`zones`)
 */
async function saveWhileHeld(s, point, extra = {}) {
	const gate = s.hold(point);
	const run = passOver(s, extra);
	try {
		// The pass is held, not finished: the gate was reached before the pass ended.
		expect(await Promise.race([gate.reached.promise.then(() => "held"), run.then(() => "finished", () => "failed")])).toBe("held");
		// It is held at the named read: the reads made so far are exactly the ones before it, the records read has not started.
		expect(s.reads).toEqual(point === "zone" ? ["query zone"] : ["query zone", "setting privateRanges"]);
		// The save, finished before the pass goes on.
		s.zones.push(zoneRow("zn", NEW));
		s.rrsets.push(...rowsOf(NEW, "n"));
		// The records exist at this moment, nothing has been deleted, and the pass is still waiting.
		expect(s.idsOf(NEW)).toEqual(["n1", "n2"]);
		expect(s.deleted).toEqual([]);
		gate.go.resolve();
	} finally {
		// A failing check above must not leave the pass held: the queue is shared by every row of the file.
		gate.go.resolve();
	}
	return run;
}

describe("part 1 — the pass over a store with a gate (CLDMV/digby#84)", () => {
	// A zone that was stored before the pass, and the one that is saved while it is held.
	const fresh = () => gatedStore({ zones: [zoneRow("zo", OLD)], rrsets: rowsOf(OLD, "o") });

	for (const point of ["zone", "setting"]) {
		const after = point === "zone" ? "the zone list is read" : "the setting is read (right before the records read)";

		it(`RED — a full pass held after ${after}: a zone saved with its records keeps them`, async () => {
			const s = fresh();
			await saveWhileHeld(s, point);
			expect({ kept: s.idsOf(NEW), deleted: s.deleted }).toEqual({ kept: ["n1", "n2"], deleted: [] });
		});

		it(`RED — a pass that covers only the new zone (zones: [it]), held after ${after}: its records stay`, async () => {
			const s = fresh();
			await saveWhileHeld(s, point, { zones: [NEW] });
			expect({ kept: s.idsOf(NEW), deleted: s.deleted }).toEqual({ kept: ["n1", "n2"], deleted: [] });
			// The keyed read ran for the zone the pass was asked for.
			expect(s.reads).toContain(`find rrset ${NEW}`);
		});
	}

	it("CONTROL — a pass that covers only another zone leaves the new zone's records alone (the filter keeps the clean-up off them)", async () => {
		const s = fresh();
		await saveWhileHeld(s, "zone", { zones: [OLD] });
		expect({ kept: s.idsOf(NEW), old: s.idsOf(OLD), deleted: s.deleted }).toEqual({ kept: ["n1", "n2"], old: ["o1", "o2"], deleted: [] });
	});

	it("CONTROL — the real left-overs of a deleted zone are removed by a pass that nothing interrupts, the stored zone keeps its records", async () => {
		const s = gatedStore({ zones: [zoneRow("zo", OLD)], rrsets: [...rowsOf(OLD, "o"), ...rowsOf(GONE, "g")] });
		// The left-overs exist before the pass, the zone does not.
		expect(s.idsOf(GONE)).toEqual(["g1", "g2"]);
		expect(s.zones.map((z) => z.name)).toEqual([OLD]);
		await passOver(s);
		expect({ left: s.idsOf(GONE), kept: s.idsOf(OLD), deleted: s.deleted.sort() }).toEqual({ left: [], kept: ["o1", "o2"], deleted: ["g1", "g2"] });
	});

	it("CONTROL — a zone created before the pass keeps its records", async () => {
		const s = gatedStore({ zones: [zoneRow("zo", OLD), zoneRow("zn", NEW)], rrsets: [...rowsOf(OLD, "o"), ...rowsOf(NEW, "n")] });
		expect(s.idsOf(NEW)).toEqual(["n1", "n2"]);
		await passOver(s);
		expect({ kept: s.idsOf(NEW), old: s.idsOf(OLD), deleted: s.deleted }).toEqual({ kept: ["n1", "n2"], old: ["o1", "o2"], deleted: [] });
	});

	it("RED — left-overs go and the new zone's records stay in the same held pass (what the fix has to do; only the left-over half holds today)", async () => {
		const s = gatedStore({ zones: [zoneRow("zo", OLD)], rrsets: [...rowsOf(OLD, "o"), ...rowsOf(GONE, "g")] });
		await saveWhileHeld(s, "zone");
		// The left-overs half holds today; the new zone half is what is red.
		expect({ left: s.idsOf(GONE), kept: s.idsOf(NEW) }).toEqual({ left: [], kept: ["n1", "n2"] });
	});
});

/**
 * Hold a pass at `point`, check that it is held there (the reads made so far are `reads`), run `during`, let the pass go
 * on and answer its result.
 */
async function heldPass(s, point, reads, during, extra = {}) {
	const gate = s.hold(point);
	const run = passOver(s, extra);
	try {
		expect(await Promise.race([gate.reached.promise.then(() => "held"), run.then(() => "finished", () => "failed")])).toBe("held");
		// The reads made when the pass is held; a read after them (the second zone read, when a pass has one) is not checked here.
		expect(s.reads.slice(0, reads.length)).toEqual(reads);
		await during();
	} finally {
		// A failing check above must not leave the pass held: the queue is shared by every row of the file.
		gate.go.resolve();
	}
	return run;
}
const SETTING = "setting privateRanges";

describe("part 1b — the clean-up reads the zone list again (CLDMV/digby#84)", () => {
	const withLeftovers = () => gatedStore({ zones: [zoneRow("zo", OLD)], rrsets: [...rowsOf(OLD, "o"), ...rowsOf(GONE, "g")] });
	const save = (s) => {
		s.zones.push(zoneRow("zn", NEW));
		s.rrsets.push(...rowsOf(NEW, "n"));
		// The save finished: the records exist and nothing has been deleted yet.
		expect(s.idsOf(NEW)).toEqual(["n1", "n2"]);
		expect(s.deleted).toEqual([]);
	};
	const zoneReads = (s) => s.reads.filter((r) => r === "query zone").length;
	const FULL = ["query zone", SETTING, "query rrset"];

	it("a pass with nothing to clean up reads the zone list once", async () => {
		const s = gatedStore({ zones: [zoneRow("zo", OLD)], rrsets: rowsOf(OLD, "o") });
		await passOver(s);
		expect(s.reads).toEqual(["query zone", SETTING, "query rrset"]);
	});

	it("RED — with left-overs the zone list is read again, and the second read starts after the records read", async () => {
		const s = withLeftovers();
		await passOver(s);
		expect(s.reads).toEqual(["query zone", SETTING, "query rrset", "query zone"]);
		expect(s.deleted.sort()).toEqual(["g1", "g2"]);
	});

	it("the zone saved with its records between the second zone read and the first delete: everything stays, the left-overs go", async () => {
		const s = withLeftovers();
		await heldPass(s, "delete", FULL, () => save(s));
		expect({ kept: s.idsOf(NEW), left: s.idsOf(GONE), deleted: s.deleted.sort() }).toEqual({ kept: ["n1", "n2"], left: [], deleted: ["g1", "g2"] });
	});

	it("RED — a pass that covers the new zone and the removed one, held before the records read: the removed zone's records go, the new zone's stay", async () => {
		const s = withLeftovers();
		const out = await heldPass(s, "setting", ["query zone", SETTING], () => save(s), { zones: [NEW, GONE] });
		// The keyed reads come first, the second zone read after them.
		expect(s.reads.at(-1)).toBe("query zone");
		expect(s.reads.filter((r) => r.startsWith("find rrset")).sort()).toEqual([`find rrset ${GONE}`, `find rrset ${NEW}`]);
		expect(zoneReads(s)).toBe(2);
		expect({ kept: s.idsOf(NEW), left: s.idsOf(GONE), deleted: s.deleted.sort() }).toEqual({ kept: ["n1", "n2"], left: [], deleted: ["g1", "g2"] });
		expect(out.filter((r) => r.ok === false)).toEqual([]);
	});

	it("RED — the second zone read fails: nothing is deleted, the pass goes on, the zone is reported as a fault, and the next pass removes the left-overs", async () => {
		const s = withLeftovers();
		s.failZoneRead = 2;
		const out = await passOver(s);
		expect(s.deleted).toEqual([]);
		expect(s.idsOf(GONE)).toEqual(["g1", "g2"]);
		// The rest of the pass went on: the stored zone compiled.
		expect(out.find((r) => r.zone === OLD)).toMatchObject({ ok: true });
		// Reported like a store error of the sweep: a fault for the zone, which the tick keeps dirty.
		expect(out.filter((r) => r.zone === GONE)).toEqual([expect.objectContaining({ ok: false, fault: true, message: "the zone store is unavailable" })]);
		expect(s.lines.join("\n")).toMatch(/could not read the zone list again/);
		// The next pass (the store is back) removes them.
		await passOver(s);
		expect({ left: s.idsOf(GONE), deleted: s.deleted.sort() }).toEqual({ left: [], deleted: ["g1", "g2"] });
	});

	it("RED — the second zone read fails after a zone was saved while the pass was held: nothing of either is deleted", async () => {
		const s = withLeftovers();
		s.failZoneRead = 2;
		const out = await heldPass(s, "zone", ["query zone"], () => save(s));
		expect({ kept: s.idsOf(NEW), left: s.idsOf(GONE), deleted: s.deleted }).toEqual({ kept: ["n1", "n2"], left: ["g1", "g2"], deleted: [] });
		// Every zone that was up for the clean-up is reported, the new one included: it is retried too.
		expect(out.filter((r) => r.fault).map((r) => r.zone).sort()).toEqual([GONE, NEW]);
	});

	it("RED — a pass that covers only some zones: the second zone read fails, nothing is deleted, the zone is reported as a fault", async () => {
		const s = withLeftovers();
		s.failZoneRead = 2;
		const out = await passOver(s, { zones: [GONE] });
		expect({ left: s.idsOf(GONE), deleted: s.deleted }).toEqual({ left: ["g1", "g2"], deleted: [] });
		expect(out).toEqual([expect.objectContaining({ zone: GONE, ok: false, fault: true })]);
	});

	it("a left-over record changed between the read and its delete: the store deletes it anyway and files a review item (the pass alone does not protect it; the action's write gate does, see the app suite)", async () => {
		const s = withLeftovers();
		const out = await heldPass(s, "delete", FULL, () => {
			const row = s.rrsets.find((r) => r.id === "g1");
			row.rowVersion = 2;
			row.records = ["10.0.10.9"];
		});
		expect({ left: s.idsOf(GONE), deleted: s.deleted.sort(), reviews: s.reviews }).toEqual({ left: [], deleted: ["g1", "g2"], reviews: ["g1"] });
		expect(out.filter((r) => r.zone === GONE)).toEqual([]);
		// The delete carried the revision and the row it read, which is what the store compares and files the review with.
		expect(s.applied.find((m) => m.id === "g1")).toMatchObject({ op: "delete", ifRevision: 1, base: { id: "g1" } });
	});

	it("a zone deleted between the reads: its records stay in this pass (its zone was in the list) and go in the next one", async () => {
		const s = gatedStore({ zones: [zoneRow("zo", OLD), zoneRow("zg", GONE)], rrsets: [...rowsOf(OLD, "o"), ...rowsOf(GONE, "g")] });
		await heldPass(s, "zone", ["query zone"], () => {
			s.zones = s.zones.filter((z) => z.id !== "zg");
		});
		expect({ left: s.idsOf(GONE), deleted: s.deleted }).toEqual({ left: ["g1", "g2"], deleted: [] });
		await passOver(s);
		expect({ left: s.idsOf(GONE), deleted: s.deleted.sort() }).toEqual({ left: [], deleted: ["g1", "g2"] });
	});

	/** A snapshot store with the sweep's two hooks (`names`, `forget`), holding a snapshot for each name. */
	const snapshotStore = (names) => {
		const map = new Map(names.map((name) => [name, { serial: 1 }]));
		return { map, get: (name) => map.get(name) ?? null, set: (name, snap) => map.set(name, snap), names: () => [...map.keys()], forget: (name) => map.delete(name) };
	};

	it("RED — a zone saved while the pass is held keeps the snapshot it has: it is stored by the time the snapshots are swept", async () => {
		const s = withLeftovers();
		const snapshots = snapshotStore([NEW]);
		await heldPass(s, "zone", ["query zone"], () => save(s), { snapshots });
		expect(snapshots.map.has(NEW)).toBe(true);
	});

	it("RED — the second zone read fails: a removed zone's snapshot stays, and goes in the next pass", async () => {
		const s = withLeftovers();
		const snapshots = snapshotStore([GONE]);
		s.failZoneRead = 2;
		await passOver(s, { snapshots });
		expect(snapshots.map.has(GONE)).toBe(true);
		await passOver(s, { snapshots });
		expect({ snapshot: snapshots.map.has(GONE), deleted: s.deleted.sort() }).toEqual({ snapshot: false, deleted: ["g1", "g2"] });
	});

	it("RED — after the held pass the next pass brings the new zone out with all its records", async () => {
		const s = withLeftovers();
		await heldPass(s, "zone", ["query zone"], () => save(s));
		// The held pass did not compile it (not in its list); the next one does — its save marked the zone dirty, the tick asks for it.
		const next = await passOver(s, { zones: [NEW] });
		expect(next).toEqual([expect.objectContaining({ zone: NEW, ok: true, changed: true })]);
		expect({ kept: s.idsOf(NEW), serial: Number.isInteger(s.zones.find((z) => z.id === "zn").serial) }).toEqual({ kept: ["n1", "n2"], serial: true });
	});

	/** The marks of the lib state's shape, over plain maps: the removed zone carries a failed mark and an older mark. */
	const marksStore = () => {
		const failed = new Map([[foldKey(GONE), { reason: "failed" }]]);
		const older = new Map([[foldKey(GONE), { reason: "older" }]]);
		return {
			failedMap: failed,
			olderMap: older,
			epoch: () => 1,
			finish: () => {},
			metaOf: () => null,
			failures: () => new Map(failed),
			setFailed: (name, mark) => (mark === null ? failed.delete(name) : failed.set(name, mark)),
			keepFailed: (names) => {
				const keep = new Set(names);
				for (const map of [failed, older]) for (const key of [...map.keys()]) if (!keep.has(key)) map.delete(key);
			},
			older: () => new Map(older),
			setOlder: (name, reason) => (reason === null ? older.delete(name) : older.set(name, reason))
		};
	};

	for (const [label, extra] of [
		["full pass", {}],
		["partial pass", { zones: [GONE] }]
	]) {
		it(`the second zone read fails in a ${label}: a removed zone keeps its failed mark and its older mark, and the next good pass clears them`, async () => {
			const s = withLeftovers();
			const marks = marksStore();
			s.failZoneRead = 2;
			await passOver(s, { marks, ...extra });
			expect({ left: s.idsOf(GONE), failed: [...marks.failedMap.keys()], older: [...marks.olderMap.keys()] }).toEqual({ left: ["g1", "g2"], failed: [foldKey(GONE)], older: [foldKey(GONE)] });
			await passOver(s, { marks, ...extra });
			expect({ left: s.idsOf(GONE), failed: [...marks.failedMap.keys()], older: [...marks.olderMap.keys()] }).toEqual({ left: [], failed: [], older: [] });
		});
	}
});

const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

/** Marks the calls of the run under test, so a hold never catches a save or the tick. */
const underTest = new AsyncLocalStorage();

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir], store: "memory", app: "digby" });
}, 300_000);
afterAll(() => t?.close());

/** A zone with its apex NS and one host, saved through the package's own leaves (the real record rules run). */
async function saveZone(name) {
	expect((await t.api.zones.record.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 })).status).toBe("applied");
	expect((await t.api.zones.record.set({ zone: name, name, type: NS, records: [{ target: "ns1.example.net." }] })).status).toBe("applied");
	expect((await t.api.zones.record.set({ zone: name, name: `gw.${name}`, type: A, records: [{ address: "10.0.10.5" }] })).status).toBe("applied");
}
/** The zone's stored rrsets as "name/type", sorted; null when the zone is not stored. */
const stored = async (name) => {
	const zone = await t.api.zones.get(name);
	return zone ? zone.rrsets.map((r) => `${r.name}/${r.type}`).sort() : null;
};
const both = (name) => [`${name}/${NS}`, `gw.${name}/${A}`].sort();

/**
 * Run `self.zones.recompile()` (a full pass on the real store), hold it once at the repository — right after the
 * `query` of the zone list resolved ("after zone"), or right before the `query` of the records starts ("before
 * rrset"), or right before the first tombstone is written (`applyMutation` of a delete) — and call `during` while it is held. The store is the real one: the hold only delays what the pass sees.
 */
async function recompileHeld(point, during) {
	const token = {};
	const state = { used: false, reached: Promise.withResolvers(), go: Promise.withResolvers() };
	const hold = (repository) =>
		new Proxy(repository, {
			get(target, key) {
				const member = Reflect.get(target, key, target);
				if (typeof member !== "function") return member;
				return (...args) => {
					const mine = !state.used && key === (point.method ?? "query") && underTest.getStore() === token && (point.when ? point.when(args) : args[0] === point.type);
					if (!mine) return member.apply(target, args);
					state.used = true;
					if (point.before) {
						state.reached.resolve();
						return state.go.promise.then(() => member.apply(target, args));
					}
					return Promise.resolve(member.apply(target, args)).then(async (value) => {
						state.reached.resolve();
						await state.go.promise;
						return value;
					});
				};
			}
		});
	const off = t.fault("store.partition", { answer: (partition) => ({ ...partition, repository: hold(partition.repository) }) });
	try {
		const run = underTest.run(token, () => t.api.zones.recompile().then((value) => ({ value }), (error) => ({ error })));
		// The pass is held, not finished — at the read the point names.
		expect(await Promise.race([state.reached.promise.then(() => "held"), run.then(() => "finished")])).toBe("held");
		await during();
		state.go.resolve();
		return await run;
	} finally {
		state.go.resolve();
		off();
	}
}

describe("part 2 — a real recompile on the composed host and the real store (CLDMV/digby#84)", () => {
	// The store takes a save while the pass is held: both reads are plain reads with no write gate or transaction open
	// (a `recompile` outside the scheduler is not an action; the tick runs each job as its own transactional action, see the app suite), and the hold sits after a read has resolved or before the next one starts.
	for (const [label, point] of [
		["after the zone list was read", { type: "zone" }],
		["before the records read starts (the setting read lies before it)", { type: "rrset", before: true }]
	]) {
		it(`RED — a zone saved with its records while the pass is held ${label}: the records are still stored afterwards`, async () => {
			const name = point.before ? "late.example.com." : NEW;
			const out = await recompileHeld(point, async () => {
				await saveZone(name);
				// The save finished: zone and records are stored now, while the pass is still held.
				expect(await stored(name)).toEqual(both(name));
			});
			expect(out.error).toBeUndefined();
			expect(await stored(name)).toEqual(both(name));
		});
	}

	it("CONTROL — the real left-overs of a removed zone are tombstoned by a pass that nothing interrupts (the sweep works on this store)", async () => {
		const name = "removed.example.com.";
		await saveZone(name);
		const zone = await t.api.zones.get(name);
		await t.api.zones.record.remove({ id: zone.id, type: "zone" });
		// The records are left over: the zone is gone, a re-create is refused until a pass has swept them.
		await expect(t.api.zones.record.set({ name, kind: "primary", soa: SOA })).rejects.toMatchObject({ code: "ZONE_HAS_ORPHANS" });
		await t.api.zones.recompile();
		expect((await t.api.zones.record.set({ name, kind: "primary", soa: SOA })).status).toBe("applied");
		expect(await stored(name)).toEqual([]);
	});

	/** Fire the tick by name once its quiet window has passed, and wait for the zone's serial: the pass persisted it. */
	const compileNow = async (name) => {
		await new Promise((resolve) => setTimeout(resolve, 350));
		await t.scheduler.run("digby-ext-zones.compile.changed");
		for (let at = 0; at < 100; at++) {
			if (Number.isInteger((await t.api.zones.get(name))?.serial)) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error(`the compile pass did not persist a serial for ${name} in 5 s`);
	};
	const firstDelete = { method: "applyMutation", before: true, when: ([m]) => m?.op === "delete" && m?.recordType === "rrset" };

	it("the zone saved with its records between the second zone read and the first delete: everything stays, the left-overs go", async () => {
		const gone = "leftover.example.com.";
		const name = "between.example.com.";
		await saveZone(gone);
		await t.api.zones.record.remove({ id: (await t.api.zones.get(gone)).id, type: "zone" });
		const out = await recompileHeld(firstDelete, async () => {
			await saveZone(name);
			expect(await stored(name)).toEqual(both(name));
		});
		expect(out.error).toBeUndefined();
		expect(await stored(name)).toEqual(both(name));
		// The left-overs went: the re-create of the removed zone is accepted.
		expect((await t.api.zones.record.set({ name: gone, kind: "primary", soa: SOA })).status).toBe("applied");
		expect(await stored(gone)).toEqual([]);
	});

	it("RED — after the held pass the next pass compiles the new zone and brings it out with all its records", async () => {
		const name = "next.example.com.";
		const out = await recompileHeld({ type: "zone" }, () => saveZone(name));
		expect(out.error).toBeUndefined();
		// The held pass did not compile it (it was not in its list), and its records stand.
		expect((await t.api.zones.get(name)).serial).toBeUndefined();
		expect(await stored(name)).toEqual(both(name));
		// The save marked the zone dirty; the tick's next pass compiles it and writes its serial.
		await compileNow(name);
		expect(await stored(name)).toEqual(both(name));
	});

	it("a zone removed between the reads: its records stay in this pass, the re-create is refused as it is today, and the next pass sweeps them", async () => {
		const name = "dropped.example.com.";
		await saveZone(name);
		const out = await recompileHeld({ type: "zone" }, async () => {
			await t.api.zones.record.remove({ id: (await t.api.zones.get(name)).id, type: "zone" });
		});
		expect(out.error).toBeUndefined();
		await expect(t.api.zones.record.set({ name, kind: "primary", soa: SOA })).rejects.toMatchObject({ code: "ZONE_HAS_ORPHANS" });
		await t.api.zones.recompile();
		expect((await t.api.zones.record.set({ name, kind: "primary", soa: SOA })).status).toBe("applied");
	});

	it("CONTROL — a zone saved before the pass keeps its records", async () => {
		const name = "before.example.com.";
		await saveZone(name);
		await t.api.zones.recompile();
		expect(await stored(name)).toEqual(both(name));
	});
});
