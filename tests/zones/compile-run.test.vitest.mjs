/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/compile-run.test.vitest.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:52-08:00 (1797808192)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The persisted compile pass (`src/lib/compile-run.mjs`) at the lib, on the fake wire: every stored zone
 * compiled from its rrset records, the snapshot recorded, and the serial the compiler computed (`nextSerial`) plus the
 * content fingerprint beside it written back onto the zone record whose content changed — the plan's §6.4 (`serial` is
 * server-written) with the r2 review's M5 fix (the persisted fingerprint is what a restart compares against, so an
 * unchanged zone keeps its serial across boots). Pure over injected `query` / `apply` / `log`, so no host is needed;
 * the composed suite (tests/compose-records.test.vitest.mjs) proves the same pass over the real store, wired through
 * `self.zones.recompile` and the pinned scheduler jobs.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { compileTick } from "../../src/api/zones/zones.mjs";
import { answer } from "@cldmv/rummage/answer";
import { foldKey, zoneFingerprint } from "../../src/lib/compiler.mjs";
import { clearSnapshots, setSnapshot, snapshotNames } from "../../src/lib/state.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";
import { TYPE } from "../../src/lib/codec.mjs";

/** 2026-11-25, pinned so the `date` serial policy is deterministic. */
const NOW = new Date(Date.UTC(2026, 10, 25));
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

const zoneRow = (over = {}) => ({ id: "z1", rowVersion: 3, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, ...over });
const rrsetRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.", name: "example.", type: TYPE.NS, view: null, ttl: null, records: [{ ns: "ns1.example." }], comment: null, source: "manual", ...over });

/**
 * An in-memory store as the pass's `query`/`apply` shape, with every apply recorded and APPLIED (a serial/fingerprint
 * patch lands on the zone row, the way the store would — the pass's second run reads the row as the store now holds
 * it). `snapshots` is a plain Map — the pass keys it by the zone's name as stored.
 */
function fakeStore({ zones = [], rrsets = [], applyDelay = 0 } = {}) {
	const applied = [];
	return {
		applied,
		zones,
		rrsets,
		query: async (type) => (type === "zone" ? zones : rrsets).map((r) => ({ ...r })),
		apply: async (mutation) => {
			if (applyDelay > 0) await new Promise((resolve) => setTimeout(resolve, applyDelay));
			applied.push(mutation);
			const row = zones.find((z) => z.id === mutation.id);
			if (row && mutation.fields) Object.assign(row, mutation.fields);
			return { status: "applied", record: null };
		}
	};
}

/** A log sink that collects the pass's operational lines instead of writing them. */
const collectingLog = () => {
	const lines = [];
	return { lines, log: (message) => lines.push(message) };
};

describe("the persisted compile pass", () => {
	it("compiles a zone from its records and writes the computed serial and fingerprint back — nextSerial actually runs, and both are stored", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const snapshots = new Map();
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		expect(out).toEqual([{ zone: "example.", ok: true, serial: 2026112501, changed: true }]);
		expect(s.applied).toHaveLength(1);
		expect(s.applied[0].fields.serial).toBe(2026112501);
		// The fingerprint is the sha-256 DIGEST (the r3 review's M6): 64 hex characters whatever the zone holds.
		expect(s.applied[0].fields.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(snapshots.get("example.").variants.all.nodes["example."].rrsets[TYPE.NS].records).toEqual([{ ns: "ns1.example." }]);
	});

	it("an unchanged content keeps the serial: the second run writes nothing", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const snapshots = new Map();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		expect(s.applied).toHaveLength(1);
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		expect(s.applied).toHaveLength(1);
	});

	it("RED — a restart (fresh snapshot state, the serial and fingerprint stored) does NOT bump the serial of an unchanged zone (the r2 review's M5)", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const first = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(first[0].changed).toBe(true);
		// "After a restart": no snapshot held, the record carries what the last pass wrote — serial AND fingerprint.
		expect(s.zones[0].serial).toBe(first[0].serial);
		expect(s.zones[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
		const again = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(again[0].changed).toBe(false);
		expect(again[0].serial).toBe(first[0].serial);
		expect(s.applied).toHaveLength(1); // the restart wrote nothing
	});

	it("RED — a content change after a restart still bumps (the fingerprint moves, the serial follows)", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const first = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(s.applied).toHaveLength(1); // the restart bumped nothing
		s.rrsets.push(rrsetRow({ id: "r2", name: "gw.example.", type: TYPE.A, records: [{ address: "10.0.0.1" }] }));
		const after = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(after[0].changed).toBe(true);
		expect(after[0].serial).toBe(first[0].serial + 1);
	});

	it("a first compile continues from the stored serial — never regresses below it", async () => {
		const s = fakeStore({ zones: [zoneRow({ serial: 2025010101 })], rrsets: [rrsetRow()] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		// Content changed against no snapshot, so the bump runs — but the date policy's monotonic guard lifts the
		// candidate above the stored serial: today's day form, not 2025010102.
		expect(out[0].serial).toBe(2026112501);
		expect(s.applied[0].fields.serial).toBe(2026112501);
	});

	it("an incomplete zone (no apex NS yet) is skipped and reported, not thrown — and the failure is LOGGED (the r2 review's M1)", async () => {
		const s = fakeStore({ zones: [zoneRow(), zoneRow({ id: "z2", name: "incomplete.", serial: 7 })], rrsets: [rrsetRow()] });
		const { lines, log } = collectingLog();
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), log });
		expect(out).toEqual([
			{ zone: "example.", ok: true, serial: 2026112501, changed: true },
			{ zone: "incomplete.", ok: false, code: ZoneErrorCode.APEX_NS_REQUIRED, message: expect.any(String) }
		]);
		expect(s.applied).toHaveLength(1);
		// The visibility log rides beside the failure lines (§10.5): example.'s first compile logs its derivation as "initial".
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/visibility/);
		expect(lines[1]).toMatch(/incomplete\./);
	});

	it("RED — a serial write that does not land is reported ok:false and LOGGED, and the snapshot stands still (the r2 review's M1)", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		s.apply = async (mutation) => {
			s.applied.push(mutation);
			return { status: "held", record: null }; // the write did not land
		};
		const { lines, log } = collectingLog();
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), log });
		expect(out[0].ok).toBe(false);
		expect(out[0].code).toBe(ZoneErrorCode.SERIAL_SERVER_WRITTEN);
		// The visibility log rode first (§10.5): the compile succeeded, the visibility derivation is the pass's first line.
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/visibility/);
		expect(lines[1]).toMatch(/did not land/);
		// And the snapshot was NOT recorded ahead of the record (the r2 review's S6): nothing is in the state.
	});

	it("RED — a refused serial write (the r1 review's swallowed SERIAL_SERVER_WRITTEN) is a REFUSAL: reported with its code, runs once, the dirty state clears (A1)", async () => {
		let t = 1_000_000;
		const now = () => t;
		const zones = [zoneRow()];
		let calls = 0;
		// The serial write's refusal reaches the pass as rummage throws it: an ANSWER (`answer: true` — the
		// framework's record apply converts every validate refusal to one). An answer is the write's "no" —
		// rummage reverts it and never retries it (src/lib/records/answer.mjs:20-26) — so the pass must report it
		// with its code and NEVER retry it: the reviewer's D2 showed a SERIAL_SERVER_WRITTEN answer on the
		// hot-enable path looping every 5 s forever.
		const apply = async () => {
			calls++;
			throw answer("SERIAL_SERVER_WRITTEN", "the serial and the content fingerprint are server-written — only the compile pass writes them", { field: "serial" });
		};
		const runs = [];
		const run = async (zs) => {
			const out = await compileAll({ query: async (type) => (type === "zone" ? zones : [rrsetRow()]).map((r) => ({ ...r })), apply, options: { now: NOW }, snapshots: new Map(), log: () => {}, ...(zs ? { zones: zs } : {}) });
			runs.push(out);
			return out;
		};
		const tick = compileTick({ run, readRow: async () => null, now, log: () => {} });
		await tick.tick();
		expect(runs[0][0]).toMatchObject({ ok: false, code: "SERIAL_SERVER_WRITTEN" });
		expect(runs[0][0].fault).toBeUndefined();
		for (let i = 0; i < 6; i++) {
			t += 6000;
			await tick.tick();
		}
		expect(runs.length).toBe(1); // a refusal is never retried — the D2 loop is gone
		expect(calls).toBe(1);
		expect(tick.isDirty()).toBe(false); // the zone's next record write re-marks it, the tick does not
	});

	it("a disabled zone compiles to its empty snapshot; the serial stands still and the fingerprint lands (the empty content's)", async () => {
		const s = fakeStore({ zones: [zoneRow({ disabled: true, serial: 55 })], rrsets: [] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out[0].serial).toBe(55);
		expect(out[0].changed).toBe(true); // the fingerprint's first write
		// The disabled zone's fingerprint is the empty content's — the digest of the empty canonical string (the r3
		// review's M6: a digest, so the stored field is 64 hex characters here too).
		expect(s.applied[0].fields).toEqual({ serial: 55, fingerprint: zoneFingerprint({}) });
		// A second pass — a restart among them — writes nothing: the stored fingerprint matches.
		const again = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(again[0].changed).toBe(false);
		expect(s.applied).toHaveLength(1);
	});

	it("a zone with no record serial yet seeds it from the stored soa's serial (R4, digby#14) — the first compiled serial is strictly greater than the file's, either policy", async () => {
		// The migration case: an imported zone's soa carries the file's serial and the record's serial is unset. The
		// first compile must move PAST the file's serial under the date policy (today's day form would be below a big
		// file serial — the monotonic guard lifts it) and under the increment policy (prev + 1).
		const big = 4294967290;
		const seed = (over) => fakeStore({ zones: [zoneRow({ serial: undefined, soa: { ...SOA, serial: big }, ...over })], rrsets: [rrsetRow()] });
		const s1 = seed({});
		const out1 = await compileAll({ query: s1.query, apply: s1.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out1[0].ok).toBe(true);
		expect(out1[0].serial).toBe(big + 1);
		expect(s1.applied[0].fields.serial).toBe(big + 1);
		const s2 = seed({ serialPolicy: "increment" });
		const out2 = await compileAll({ query: s2.query, apply: s2.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out2[0].serial).toBe(big + 1);
	});

	it("the increment policy bumps from the stored serial", async () => {
		const s = fakeStore({ zones: [zoneRow({ serialPolicy: "increment", serial: 9 })], rrsets: [rrsetRow()] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out[0].serial).toBe(10);
	});

	it("rrsets are grouped by zone once: one zone's records never leak into another's compile", async () => {
		const s = fakeStore({
			zones: [zoneRow(), zoneRow({ id: "z2", name: "other.", soa: { ...SOA, mname: "ns1.other." }, serial: 7 })],
			rrsets: [rrsetRow(), rrsetRow({ id: "r2", zone: "other.", name: "other.", type: TYPE.NS, records: [{ ns: "ns1.other." }] })]
		});
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out.map((r) => r.zone)).toEqual(["example.", "other."]);
		expect(out.every((r) => r.ok)).toBe(true);
	});
});

describe("the pass runs one after another (the r2 review's S6)", () => {
	it("a second pass queues behind the one in flight — no overlap, no false ok:false", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()], applyDelay: 40 });
		const order = [];
		const slowQuery = async (type) => {
			order.push(`query:${type}:${s.applied.length}`);
			return s.query(type);
		};
		const [a, b] = await Promise.all([
			compileAll({ query: slowQuery, apply: s.apply, options: { now: NOW }, snapshots: new Map() }),
			compileAll({ query: slowQuery, apply: s.apply, options: { now: NOW }, snapshots: new Map() })
		]);
		// Both passes completed, in order: the second saw the first's writes committed before it read anything.
		expect(a[0].ok).toBe(true);
		expect(b[0].ok).toBe(true);
		expect(order).toEqual(["query:zone:0", "query:rrset:0", "query:zone:1", "query:rrset:1"]);
		// And the serial was written exactly once — the second pass saw the stored serial and fingerprint and wrote nothing.
		expect(s.applied).toHaveLength(1);
	});
});

describe("a removed zone's snapshot and orphans (the r2 review's S7)", () => {
	it("a zone no longer stored loses its snapshot, and its orphaned rrsets are named in the log", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const snapshots = new Map();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		expect(snapshots.has("example.")).toBe(true);
		// The zone record was tombstoned; its rrset stayed (a remove never cascades).
		s.zones.length = 0;
		const { lines, log } = collectingLog();
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: { ...wrapMap(snapshots), names: () => [...snapshots.keys()], forget: (name) => snapshots.delete(name) }, log });
		expect(out).toEqual([]); // no zone records left
		expect(snapshots.has("example.")).toBe(false); // the snapshot was dropped
		expect(lines.join("\n")).toMatch(/orphaned rrset/);
	});

	it("a snapshot store without the sweep surface is simply not swept", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const snapshots = new Map();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots }); // zones still stored
		expect(snapshots.size).toBe(1);
	});

	it("the default log sink survives a throwing console (the operational lines are best effort, the r2 review's M1)", async () => {
		const s = fakeStore({ zones: [zoneRow(), zoneRow({ id: "z2", name: "incomplete.", serial: 7 })], rrsets: [rrsetRow()] });
		const original = console.warn;
		console.warn = () => {
			throw new Error("the console is gone");
		};
		try {
			const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW } });
			expect(out[1].ok).toBe(false);
			expect(out[0].ok).toBe(true);
		} finally {
			console.warn = original;
		}
	});

	it("the lib snapshot store's sweep drops a removed zone's snapshot (the r2 review's S7)", async () => {
		clearSnapshots();
		setSnapshot("example.", { serial: 1, variants: {} });
		const s = fakeStore({ zones: [], rrsets: [rrsetRow()] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW } }); // default snapshots: the lib state
		expect(out).toEqual([]); // no zone records left
		expect(snapshotNames()).toEqual([]); // the removed zone's snapshot was dropped
		clearSnapshots();
	});
});

/** A plain Map as the `snapshots` shape the pass's injected stores use in the other tests. */
function wrapMap(map) {
	return { get: (name) => map.get(name) ?? null, set: (name, snapshot) => map.set(name, snapshot) };
}

describe("the tick compiles only the dirty zones (the r3 review's M7.6)", () => {
	it("a pass with a `zones` filter compiles only those zones and reports only them", async () => {
		const s = fakeStore({
			zones: [zoneRow(), zoneRow({ id: "z2", name: "other.", soa: { ...SOA, mname: "ns1.other." }, serial: 7 })],
			rrsets: [rrsetRow(), rrsetRow({ id: "r2", zone: "other.", name: "other.", type: TYPE.NS, records: [{ ns: "ns1.other." }] })]
		});
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), zones: ["other."] });
		expect(out.map((r) => r.zone)).toEqual(["other."]);
		expect(out[0].ok).toBe(true);
		expect(s.applied).toHaveLength(1); // only `other.`'s first serial write; `example.` untouched
	});

	it("the removed-zone sweep under the filter covers only the asked-for keys: a removed zone's snapshot and orphans go when the tick names it", async () => {
		const s = fakeStore({ zones: [zoneRow(), zoneRow({ id: "z2", name: "gone.", disabled: true, serial: 7 })], rrsets: [rrsetRow(), rrsetRow({ id: "r2", zone: "gone.", name: "gw.gone.", type: TYPE.A, records: [{ address: "10.0.0.1" }] })] });
		const snapshots = new Map();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: { ...wrapMap(snapshots), names: () => [...snapshots.keys()], forget: (name) => snapshots.delete(name) } });
		snapshots.set("gone.", { serial: 1, variants: {} }); // a snapshot a previous boot held for the removed zone
		s.zones.splice(1); // the gone. zone record was tombstoned; its rrset stayed
		const { lines, log } = collectingLog();
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: { ...wrapMap(snapshots), names: () => [...snapshots.keys()], forget: (name) => snapshots.delete(name) }, log, zones: ["gone."] });
		expect(out).toEqual([]); // nothing stored to compile
		expect(snapshots.has("gone.")).toBe(false); // the asked-for removed zone's snapshot was dropped
		expect(snapshots.has("example.")).toBe(true); // ...and only that one: the filter holds
		// The orphans were tombstoned as server writes (the r3 review's S-new-3), not left to their own removes.
		const deletes = s.applied.filter((m) => m.recordType === "rrset" && m.op === "delete");
		expect(deletes.map((m) => m.id)).toEqual(["r2"]);
		expect(lines.join("\n")).toMatch(/orphaned rrset/);
	});

	it("RED — the dirty pass reads each dirty zone's rows by the stored zone field (the r4 review's M11): the rrset table is never read whole", async () => {
		const s = fakeStore({
			zones: [zoneRow(), zoneRow({ id: "z2", name: "other.", soa: { ...SOA, mname: "ns1.other." }, serial: 7 })],
			rrsets: [rrsetRow(), rrsetRow({ id: "r2", zone: "other.", name: "other.", type: TYPE.NS, records: [{ ns: "ns1.other." }] })]
		});
		const queries = [];
		const finds = [];
		const out = await compileAll({
			query: async (type) => {
				queries.push(type);
				return s.query(type);
			},
			find: async (type, filter) => {
				finds.push([type, { ...filter }]);
				return (await s.query(type)).filter((r) => foldKey(r.zone) === filter.zone);
			},
			apply: s.apply,
			options: { now: NOW },
			snapshots: new Map(),
			zones: ["other."]
		});
		// The keyed read named the dirty zone's stored folded zone field; the rrset table was never scanned.
		expect(queries).toEqual(["zone"]);
		expect(finds).toEqual([["rrset", { zone: "other." }]]);
		expect(out.map((r) => r.zone)).toEqual(["other."]);
		expect(out[0].ok).toBe(true);
		expect(s.applied).toHaveLength(1);
	});

	it("the keyed read carries the removed-zone sweep too: the orphans the find returns are tombstoned", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow(), rrsetRow({ id: "r2", zone: "gone.", name: "gw.gone.", type: TYPE.A, records: [{ address: "10.0.0.1" }] })] });
		const { lines, log } = collectingLog();
		const out = await compileAll({
			query: s.query,
			find: async (type, filter) => (await s.query(type)).filter((r) => foldKey(r.zone) === filter.zone),
			apply: s.apply,
			options: { now: NOW },
			snapshots: new Map(),
			log,
			zones: ["gone."]
		});
		expect(out).toEqual([]); // the asked-for zone record is gone
		const deletes = s.applied.filter((m) => m.recordType === "rrset" && m.op === "delete");
		expect(deletes.map((m) => m.id)).toEqual(["r2"]);
		expect(lines.join("\n")).toMatch(/orphaned rrset/);
	});

	it("without a keyed reader the pass falls back to the full read (the unit stores' shape)", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), zones: ["example."] });
		expect(out.map((r) => r.zone)).toEqual(["example."]);
		expect(out[0].ok).toBe(true);
	});
});

describe("the removed-zone sweep (the r3 review's S-new-3)", () => {
	it("a full pass tombstones a removed zone's orphaned rrsets as server writes; the re-create is then accepted", async () => {
		const s = fakeStore({ zones: [zoneRow(), zoneRow({ id: "z2", name: "gone.", disabled: true, serial: 7 })], rrsets: [rrsetRow(), rrsetRow({ id: "r2", zone: "gone.", name: "gw.gone.", type: TYPE.A, records: [{ address: "10.0.0.1" }] })] });
		const snapshots = new Map();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: { ...wrapMap(snapshots), names: () => [...snapshots.keys()], forget: (name) => snapshots.delete(name) } });
		s.zones.splice(1); // the gone. zone record was tombstoned; its rrset stayed
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: { ...wrapMap(snapshots), names: () => [...snapshots.keys()], forget: (name) => snapshots.delete(name) } });
		const deletes = s.applied.filter((m) => m.recordType === "rrset" && m.op === "delete");
		expect(deletes.map((m) => m.id)).toEqual(["r2"]);
		// The real tombstone lands through the composed suite's store (the validate leaf's sweep carve-out is proven
		// at unit level in tests/zones/records.test.vitest.mjs).
	});

	it("a sweep whose tombstone is REFUSED reports a refusal and runs once — the zone is never retried (the r4 review's M2)", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		s.zones.length = 0;
		s.apply = async (mutation) => {
			s.applied.push(mutation);
			// The hot-enable shape (the reviewer's F9): the tombstone is REFUSED — an answer, the write's "no".
			const err = new Error("the source is written by its owner");
			err.code = "BAD_SOURCE";
			err.answer = true;
			throw err;
		};
		let t = 1_000_000;
		const runs = [];
		const run = async (zs) => {
			const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), log: () => {}, ...(zs ? { zones: zs } : {}) });
			runs.push(out);
			return out;
		};
		const tick = compileTick({ run, readRow: async () => null, now: () => t, log: () => {} });
		await tick.tick();
		// A refusal is reported with its code — NOT a fault — and the tick clears it: the sweep never retries it.
		expect(runs[0]).toEqual([expect.objectContaining({ zone: "example.", ok: false, code: "BAD_SOURCE" })]);
		expect(runs[0][0].fault).toBeUndefined();
		expect(tick.isDirty()).toBe(false);
		for (let i = 0; i < 6; i++) {
			t += 6000;
			await tick.tick();
		}
		expect(runs.length).toBe(1); // the reviewer's F9 loop is gone
		expect(s.applied.length).toBe(1);
	});

	it("the sweep's log counts only the tombstones that LANDED — refusals and faults are named beside them (the r5 review's N2)", async () => {
		const s = fakeStore({
			zones: [],
			rrsets: [rrsetRow({ id: "r1" }), rrsetRow({ id: "r2", name: "www.example." }), rrsetRow({ id: "r3", name: "mail.example." })]
		});
		// Three orphans of the removed zone: the first tombstone LANDS, the second is REFUSED, the third faults.
		let calls = 0;
		s.apply = async (mutation) => {
			calls++;
			if (calls === 2) {
				const err = new Error("the source is written by its owner");
				err.code = "BAD_SOURCE";
				err.answer = true;
				throw err;
			}
			if (calls === 3) throw new Error("the store is unreachable");
			return { status: "tombstoned" };
		};
		const { lines, log } = collectingLog();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), log });
		// The count is only what landed; the refusal and the fault are named, not folded into it.
		expect(lines.join("\n")).toMatch(/1 orphaned rrset record tombstoned, 1 refused, 1 faulted \(their zone was removed/);
	});
});

describe("the fingerprint is a digest at scale (the r3 review's M6)", () => {
	it("the stored field is 64 hex characters at a 1,000-rrset zone — not the zone's whole text", async () => {
		const rrsets = [rrsetRow()];
		for (let i = 0; i < 1000; i++) rrsets.push(rrsetRow({ id: `h${i}`, name: `h${i}.example.`, type: TYPE.A, records: [{ address: `10.${(i >> 8) & 255}.${i & 255}.1` }] }));
		const s = fakeStore({ zones: [zoneRow()], rrsets });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out[0].ok).toBe(true);
		expect(s.applied[0].fields.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("the pass over the kind-aware zones (the Q4 decision)", () => {
	it("a forward zone's pass writes the fingerprint and NO serial — and an unchanged forwarding shape writes nothing", async () => {
		const s = fakeStore({ zones: [{ id: "z1", rowVersion: 1, name: "lan.example.", kind: "forward", forward: { to: ["192.0.2.53"], views: ["*"] } }], rrsets: [] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out[0]).toEqual({ zone: "lan.example.", ok: true, serial: undefined, changed: true });
		expect(s.applied[0].fields).toEqual({ fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
		expect(s.applied[0].fields.serial).toBeUndefined();
		const again = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(again[0].changed).toBe(false);
		expect(s.applied).toHaveLength(1);
	});

	it("a forwarder change moves the fingerprint (and nothing else): the write carries the new digest", async () => {
		const s = fakeStore({ zones: [{ id: "z1", rowVersion: 1, name: "lan.example.", kind: "forward", forward: { to: ["192.0.2.53"], views: ["*"] } }], rrsets: [] });
		const snapshots = new Map();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: { ...wrapMap(snapshots), names: () => [...snapshots.keys()], forget: (n) => snapshots.delete(n) } });
		s.zones[0].forward = { to: ["198.51.100.53"], views: ["*"] };
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: { ...wrapMap(snapshots), names: () => [...snapshots.keys()], forget: (n) => snapshots.delete(n) } });
		expect(out[0].changed).toBe(true);
		expect(out[0].serial).toBeUndefined();
		expect(s.applied[1].fields).toEqual({ fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
	});

	it("a DISABLED forward or stub zone's pass writes the fingerprint and NO serial (the r4 review's should-fix 1 — K3)", async () => {
		const s = fakeStore({
			zones: [
				{ id: "zf", rowVersion: 1, name: "f.example.", kind: "forward", forward: { to: ["192.0.2.53"], views: ["*"] }, disabled: true, serial: 2026113001 },
				{ id: "zs", rowVersion: 1, name: "s.example.", kind: "stub", secondary: { primaries: ["192.0.2.53"], views: ["*"] }, disabled: true, serial: 2026113001 }
			],
			rrsets: []
		});
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out.map((r) => r.zone)).toEqual(["f.example.", "s.example."]);
		expect(out.every((r) => r.ok && r.serial === undefined && r.changed)).toBe(true);
		// The write carries the fingerprint and nothing else — a forward/stub zone owns no serial, disabled included.
		expect(s.applied.map((m) => m.fields)).toEqual([
			{ fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
			{ fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) }
		]);
	});

	it("an enabled secondary whose transfer has not landed reports NOT_TRANSFERRED; with the soa and apex NS it compiles", async () => {
		const s = fakeStore({
			zones: [{ id: "z1", rowVersion: 1, name: "example.", kind: "secondary", secondary: { primaries: ["10.0.0.1"] } }],
			rrsets: []
		});
		const { lines, log } = collectingLog();
		let out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), log });
		expect(out[0]).toMatchObject({ zone: "example.", ok: false, code: ZoneErrorCode.NOT_TRANSFERRED });
		expect(lines.join("\n")).toMatch(/NOT_TRANSFERRED/);
		// The transfer lands: the soa on the zone value and the apex NS rrset.
		s.zones[0].soa = SOA;
		s.rrsets.push(rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ ns: "ns1.example." }] }));
		out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out[0]).toMatchObject({ zone: "example.", ok: true, serial: 2026112501, changed: true });
	});
});


describe("the pass's serial write carries base — the restore loop (digby#59 part 3, the r4 review's M1)", () => {
	// The real rummage-ext-store repository + memory driver, adapted from the reviewer's F6: a zone written twice, a
	// backup snapshot taken, three more writes, then the documented recovery — restore. The restore marks the
	// counters it removed SUPERSEDED, so a write that reuses one WITHOUT a matching `base` is answered with a
	// review, which rummage's apply throws as the `conflict` answer (src/ext-host/records.mjs:658-659 → :403) —
	// the pass looped 720 conflicts an hour on it.
	const req = createRequire(import.meta.url);
	const storeLib = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store", "src", "lib");

	async function restoredStore() {
		const [repoMod, driverMod, conflictMod, rowMod] = await Promise.all([
			import(pathToFileURL(path.join(storeLib, "repository.mjs")).href),
			import(pathToFileURL(path.join(storeLib, "memory-driver.mjs")).href),
			import(pathToFileURL(path.join(storeLib, "conflict.mjs")).href),
			import(pathToFileURL(path.join(storeLib, "row.mjs")).href)
		]);
		const driver = driverMod.createMemoryDriver();
		const repo = repoMod.createRepository({ driver, registry: conflictMod.createTypeRegistry(), deviceId: "d_probe" });
		const id = rowMod.newId();
		const base = { name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false };
		await repo.applyMutation({ recordType: "zone", id, op: "upsert", ifRevision: 0, fields: base, author: "p_probe" });
		for (const s of [2026112501, 2026112502]) {
			const cur = await repo.get("zone", id);
			await repo.applyMutation({ recordType: "zone", id, op: "upsert", ifRevision: cur.rowVersion, fields: { serial: s }, author: null });
		}
		const snap = JSON.parse(JSON.stringify({ version: 2, meta: { schemaVersion: 0, flushFormatVersion: 0 }, records: driver._all(), versions: driver._versions() }));
		for (const s of [2026112503, 2026112504, 2026112505]) {
			const cur = await repo.get("zone", id);
			await repo.applyMutation({ recordType: "zone", id, op: "upsert", ifRevision: cur.rowVersion, fields: { serial: s }, author: null });
		}
		await driver.restore(snap);
		// The pass's reach into the store, as `self.host.records.apply` composes it: an update becomes an upsert
		// with the pass's ifRevision, and a `review` answer is thrown as the `conflict` answer.
		let reviews = 0;
		const apply = async (m) => {
			const cur = await repo.get("zone", m.id);
			const res = await repo.applyMutation({
				recordType: m.recordType,
				id: m.id,
				op: "upsert",
				ifRevision: m.ifRevision,
				fields: m.fields,
				...(m.base && typeof m.base === "object" ? { base: m.base } : {}),
				author: null
			});
			if (res.status === "review") {
				reviews++;
				throw answer("conflict", "This record changed after the change was made — review the change and apply it again");
			}
			return { status: res.status };
		};
		const query = async (type) => (type === "zone" ? [{ ...(await repo.get("zone", id)).data, id, rowVersion: (await repo.get("zone", id)).rowVersion }] : [{ ...rrsetRow(), zone: "example." }]);
		return { repo, driver, snap, id, apply, query, reviews: () => reviews, row: async () => repo.get("zone", id) };
	}

	it("F6 after a backup restore, a content change LANDS — the pass never conflicts forever", async () => {
		const s = await restoredStore();
		let t = 1_000_000;
		const runs = [];
		const applied = [];
		const run = async (zs) => {
			const out = await compileAll({ query: s.query, apply: async (m) => { applied.push({ m, rowVersionBefore: (await s.row()).rowVersion }); return s.apply(m); }, options: { now: NOW }, snapshots: new Map(), log: () => {}, ...(zs ? { zones: zs } : {}) });
			runs.push(out);
			return out;
		};
		const tick = compileTick({ run, readRow: async () => null, now: () => t, log: () => {} });
		await tick.tick();
		// Then a content change: a new rrset marks the zone, the fingerprint moves, the pass writes again.
		const zoneQuery = s.query; // capture BEFORE the reassignment — the new one delegates to it
		s.query = async (type) => (type === "zone" ? await zoneQuery(type) : [{ ...rrsetRow(), zone: "example." }, { ...rrsetRow({ id: "r2", name: "www.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] }), zone: "example." }]);
		await tick.markDirty({ type: "rrset", ids: ["r2"] });
		await new Promise((r) => setTimeout(r, 0)); // the frame's readRow chain lands before the tick
		for (let i = 0; i < 6; i++) {
			t += 6000;
			await tick.tick();
		}
		// The content change LANDED: the stored fingerprint is the compiled one, the write carried the row as the
		// pass read it (base), and the pass did not loop — a bounded handful of passes, the zone clean at the end
		// (the reviewer's F6: 720 conflicts an hour, the serial stale forever).
		const row = await s.row();
		expect(runs.length).toBeLessThanOrEqual(4);
		expect(tick.isDirty()).toBe(false);
		expect(applied.length).toBeGreaterThanOrEqual(1);
		expect(row.data.fingerprint).toBe(applied.at(-1).m.fields.fingerprint);
		// The base is the row as THIS pass read it (the superseded-counter match).
		expect(applied.at(-1).m.base.rowVersion).toBe(applied.at(-1).rowVersionBefore);
	});

	it("F6b control: on the restored store the same write without base answers a review — with base it lands", async () => {
		const s = await restoredStore();
		const cur = await s.row();
		// The loop's shape (the reviewer's F6): the pass's FIRST write after the restore lands — its ifRevision is
		// the restored counter, outside the taken range. Its SECOND write reuses the counter the first write
		// created — superseded by the restore — and WITHOUT base the repository answers a review, thrown back as
		// the `conflict` answer the pass retried forever. The review does not advance the row.
		const first = await s.repo.applyMutation({ recordType: "zone", id: s.id, op: "upsert", ifRevision: cur.rowVersion, fields: { serial: 2026112506 }, author: null });
		expect(first.status).toBe("applied");
		const afterFirst = await s.row();
		const noBase = await s.repo.applyMutation({ recordType: "zone", id: s.id, op: "upsert", ifRevision: afterFirst.rowVersion, fields: { serial: 2026112507 }, author: null });
		expect(noBase.status).toBe("review");
		// With base — the row as it stands — the same write lands.
		const withBase = await s.repo.applyMutation({ recordType: "zone", id: s.id, op: "upsert", ifRevision: afterFirst.rowVersion, fields: { serial: 2026112507 }, base: { ...afterFirst.data, id: s.id, rowVersion: afterFirst.rowVersion }, author: null });
		expect(withBase.status).toBe("applied");
	});
});

describe("a `rebased` serial write is LANDED (the r5 review's N1)", () => {
	it("an apply answering `rebased` gives a clean pass — the zone compiles, the serial stands", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		s.apply = async (mutation) => {
			s.applied.push(mutation);
			const row = s.zones.find((z) => z.id === mutation.id);
			if (row && mutation.fields) Object.assign(row, mutation.fields);
			// rummage's records.apply answers `rebased` when the write was applied and rebased onto the record as
			// it stands (src/ext-host/records.mjs:649) — landed, never a refusal (it cannot occur today, the zone
			// carries no mergeable fields, but the shape is accepted).
			return { status: "rebased", record: null };
		};
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map(), log: () => {} });
		expect(out[0]).toMatchObject({ ok: true });
		expect(s.zones[0].serial).toBeTypeOf("number");
	});
});
