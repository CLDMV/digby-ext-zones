/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/compile-fault.test.vitest.mjs
 *	@Date: 2026-11-30T04:23:39-08:00 (1796041419)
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
 * @fileoverview The compile pass's failure classification (S1, digby#59 part 3): a per-zone failure is either a
 * REFUSAL — a ZoneError, the zone's data saying no — reported `{ ok: false, code }` as always, or an OPERATIONAL FAULT
 * — an apply rejection, a store error, a TypeError, anything that is not a refusal — reported
 * `{ ok: false, fault: true, error }` and logged, and the TICK keeps a faulted zone dirty with the existing 5 s
 * backoff, exactly as for a rejected pass, so a transient failure is retried until it clears instead of being
 * forgotten the moment the pass resolves (the reviewer's C1: one rejected serial write used to leave the zone
 * compiled-never, `dirty false`, no snapshot, no retry). Unit layer: `compileAll` and `compileTick` over stubs.
 */

import { describe, expect, it } from "vitest";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { compileTick } from "../../src/api/zones/zones.mjs";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";
import { answer } from "@cldmv/rummage/answer";
import { fakeWire } from "../helpers/fake-wire.mjs";
import "../setup-wire.mjs";

const NOW = new Date(Date.UTC(2026, 10, 25));
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const zoneRow = (over = {}) => ({ id: "z1", rowVersion: 3, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, ...over });
const nsRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.", name: "example.", type: TYPE.NS, view: null, ttl: null, records: [{ ns: "ns1.example." }], comment: null, source: "manual", ...over });

/** A pass harness: stubbed query/apply over in-memory rows, the pass's results and runs recorded. */
function passHarness({ apply }) {
	const zones = [zoneRow()];
	const rrsets = [nsRow()];
	const runs = [];
	const run = async (zs) => {
		const out = await compileAll({
			query: async (type) => (type === "zone" ? zones : rrsets).map((r) => ({ ...r })),
			apply,
			options: { now: NOW },
			snapshots: new Map(),
			log: () => {},
			...(zs ? { zones: zs } : {})
		});
		runs.push(out);
		return out;
	};
	return { zones, rrsets, runs, run };
}

describe("the pass classifies a per-zone failure: refusal or operational fault (S1)", () => {
	it("an apply rejection is an operational fault — fault:true, logged, and the tick keeps the zone dirty and retries until it lands", async () => {
		let t = 1_000_000;
		const now = () => t;
		let fail = true;
		const applied = [];
		const { zones, runs, run } = passHarness({
			apply: async (m) => {
				if (fail) {
					fail = false;
					throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
				}
				applied.push(m);
				const row = zones.find((z) => z.id === m.id);
				if (row && m.fields) Object.assign(row, m.fields);
				return { status: "applied" };
			}
		});
		const tick = compileTick({ run, readRow: async () => null, now, log: () => {} });
		await tick.tick(); // the boot tick: the serial write rejects once
		const afterBoot = { result: runs[0][0], dirty: tick.isDirty() };
		// The fault is REPORTED, not a refusal: ok:false, fault:true, and the tick keeps the zone dirty for the retry.
		expect(afterBoot.result).toMatchObject({ ok: false, fault: true, zone: "example." });
		expect(afterBoot.result.code).toBeUndefined();
		expect(afterBoot.dirty).toBe(true);
		// Six more ticks past the 5 s backoff: the retry runs, lands once the fault has cleared, and the zone compiles.
		for (let i = 0; i < 6; i++) {
			t += 6000;
			await tick.tick();
		}
		expect(runs.length).toBe(2); // the retry happened — the pass did not forget the faulted zone
		expect(applied.length).toBe(1); // the serial write landed on the retry
		expect(zones[0].serial).toBeTypeOf("number"); // the compiled serial is stored
		expect(tick.isDirty()).toBe(false); // the retry cleared it
	});

	it("a refusal is NOT a fault — reported with its code, and the tick does not retry it", async () => {
		let t = 1_000_000;
		const now = () => t;
		// A zone whose serialPolicy is not one of the known ones: compileZone refuses it, a ZoneError with a code.
		const { run } = passHarness({ apply: async () => ({ status: "applied" }) });
		const badZone = { ...zoneRow(), serialPolicy: "bogus" };
		const out = await compileAll({
			query: async (type) => (type === "zone" ? [badZone] : [nsRow()]).map((r) => ({ ...r })),
			apply: async () => ({ status: "applied" }),
			options: { now: NOW },
			snapshots: new Map(),
			log: () => {}
		});
		expect(out[0]).toMatchObject({ ok: false, code: "BAD_SERIAL_POLICY" });
		expect(out[0].fault).toBeUndefined();
		// The tick clears a refused zone: a refusal is the zone's data saying no — its next record write re-marks it.
		const tick = compileTick({ run, readRow: async () => null, now, log: () => {} });
		await tick.tick();
		expect(tick.isDirty()).toBe(false);
	});

	it("a TypeError from the wire inside the compile is an operational fault, never a refusal code (N3 under S1)", async () => {
		const original = fakeWire.domain.parse;
		fakeWire.domain.parse = (name) => {
			if (name === "www.example.") throw new TypeError("probe: wire leaf crashed on www.example.");
			return original(name);
		};
		try {
			const out = await compileAll({
				query: async (type) => (type === "zone" ? [zoneRow()] : [nsRow(), nsRow({ id: "r2", name: "www.example.", type: TYPE.A, records: [{ address: "10.0.0.1" }] })]).map((r) => ({ ...r })),
				apply: async () => ({ status: "applied" }),
				options: { now: NOW },
				snapshots: new Map(),
				log: () => {}
			});
			expect(out[0]).toMatchObject({ ok: false, fault: true });
			expect(out[0].code).toBeUndefined();
		} finally {
			fakeWire.domain.parse = original;
		}
	});
});

describe("answers are refusals, transient answers are faults (digby#59 part 3, the r3 review's A1)", () => {
	/** The pass harness with a two-tick clock and the runs recorded with the zone list each pass was asked for. */
	function harness({ apply, zones, rrsets }) {
		let t = 1_000_000;
		const runs = [];
		const run = async (zs) => {
			const out = await compileAll({
				query: async (type) => (type === "zone" ? zones : rrsets).map((r) => ({ ...r })),
				apply,
				options: { now: NOW },
				snapshots: new Map(),
				log: () => {},
				...(zs ? { zones: zs } : {})
			});
			runs.push({ arg: zs ?? "ALL", out });
			return out;
		};
		const tick = compileTick({ run, readRow: async () => null, now: () => t, log: () => {} });
		return {
			runs,
			tick,
			advance(ms) {
				for (let e = 0; e < ms; e += 6000) {
					t += 6000;
				}
				return tick.tick().then(() => undefined);
			}
		};
	}

	it("a `conflict` answer (an ifRevision race) is a TRANSIENT fault — the zone stays dirty and the retry lands", async () => {
		const zones = [zoneRow()];
		let conflicted = true;
		const applied = [];
		const h = harness({
			zones,
			rrsets: [nsRow()],
			apply: async (m) => {
				if (conflicted) {
					conflicted = false;
					// The race answer rummage itself throws for an ifRevision race (src/ext-host/records.mjs:403 —
					// "review the change and apply it again"): the next pass can win it, so it retries.
					throw answer("conflict", "This record changed after the change was made — review the change and apply it again", { field: "serial" });
				}
				applied.push(m);
				const row = zones.find((z) => z.id === m.id);
				if (row && m.fields) Object.assign(row, m.fields);
				return { status: "applied" };
			}
		});
		await h.tick.tick();
		expect(h.runs[0].out[0]).toMatchObject({ ok: false, fault: true });
		expect(h.runs[0].out[0].code).toBeUndefined();
		expect(h.tick.isDirty()).toBe(true);
		await h.advance(36_000);
		expect(h.runs.length).toBe(2);
		expect(applied.length).toBe(1);
		expect(h.tick.isDirty()).toBe(false);
		expect(zones[0].serial).toBeTypeOf("number");
	});

	it("WIRE_NOT_READY in the pass is a fault — the wire is not up yet, so the zone retries", async () => {
		// The fault is SCOPED to one rrset's name: a wire that refuses EVERY name fails the pass before its
		// per-zone loop (the stored-zone keys fold first), and a pass-level rejection is the onRejected path —
		// everything dirty, retried. The per-zone classification is what this pin is about.
		const original = fakeWire.domain.parse;
		fakeWire.domain.parse = (name) => {
			if (name === "www.example.") throw new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "no surface");
			return original(name);
		};
		try {
			const h = harness({ zones: [zoneRow()], rrsets: [nsRow(), nsRow({ id: "r2", name: "www.example.", type: TYPE.A, records: [{ address: "10.0.0.1" }] })], apply: async () => ({ status: "applied" }) });
			await h.tick.tick();
			// The seam's wiring refusal escapes compileZone (validateZone rethrows it — it is not a parse failure);
			// the pass classifies it a FAULT: the wire is not up yet, a transient state the retry can outlive.
			expect(h.runs[0].out[0]).toMatchObject({ ok: false, fault: true });
			expect(h.runs[0].out[0].code).toBeUndefined();
			expect(h.tick.isDirty()).toBe(true);
		} finally {
			fakeWire.domain.parse = original;
		}
	});

	it("a retry recompiles ONLY the faulted zones — the healthy ones are not recompiled (the r2 review's D6)", async () => {
		const zones = [zoneRow(), zoneRow({ id: "z2", name: "other.", soa: { ...SOA, mname: "ns1.other." } })];
		const rrsets = [nsRow(), nsRow({ id: "r9", zone: "other.", name: "other.", records: [{ ns: "ns1.other." }] })];
		const h = harness({
			zones,
			rrsets,
			apply: async (m) => {
				if (m.id === "z1") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
				const row = zones.find((z) => z.id === m.id);
				if (row && m.fields) Object.assign(row, m.fields);
				return { status: "applied" };
			}
		});
		await h.tick.tick();
		await h.advance(30_000);
		// The retry is asked for the faulted zone's key alone — never a full pass over the healthy zone too.
		expect(h.runs.length).toBe(2);
		expect(h.runs[1].arg).toEqual(["example."]);
		expect(h.runs[1].out.map((o) => o.zone)).toEqual(["example."]);
	});

	it("a store fault on the orphan tombstone marks the removed zone faulted — the sweep is retried (the r2 review's B3)", async () => {
		const zones = [zoneRow()];
		const rrsets = [nsRow(), nsRow({ id: "o1", zone: "gone.", name: "gone.", records: [{ ns: "ns1.gone." }] })];
		let failed = true;
		const deletes = [];
		const h = harness({
			zones,
			rrsets,
			apply: async (m) => {
				if (m.recordType === "rrset" && m.op === "delete") {
					deletes.push(m.id);
					if (failed) {
						failed = false;
						throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
					}
					return { status: "tombstoned" };
				}
				return { status: "applied" };
			}
		});
		await h.tick.tick();
		// The sweep's fault is the removed zone's: reported fault:true, the zone stays dirty, and the next pass —
		// asked for that zone's key — sweeps it again, so a re-create is not refused ZONE_HAS_ORPHANS until reboot.
		expect(h.runs[0].out.find((r) => r.zone === "gone.")).toMatchObject({ ok: false, fault: true });
		expect(h.tick.isDirty()).toBe(true);
		await h.advance(36_000);
		expect(deletes.length).toBe(2); // the sweep was retried, and the orphan tombstoned
		expect(h.tick.isDirty()).toBe(false);
	});
});

describe("the classification table (the r4 review's M2 — one shared predicate)", () => {
	it("F1 which thrown shapes are refusals and which are faults", async () => {
		const shapes = {
			zoneErrorBadZone: () => new ZoneError(ZoneErrorCode.BAD_ZONE, "x", {}),
			zoneErrorWireNotReady: () => new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "x", {}),
			answerConflict: () => answer("conflict", "This record changed after the change was made"),
			answerSerial: () => answer("SERIAL_SERVER_WRITTEN", "server-written"),
			answerNotFound: () => answer("not-found", "this record does not exist"),
			answerPermission: () => answer("PERMISSION_DENIED", "no"),
			typeError: () => new TypeError("wire crashed"),
			sqlite: () => Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" })
		};
		const out = {};
		for (const [k, make] of Object.entries(shapes)) {
			const zones = [zoneRow()];
			const r = await compileAll({ query: async (type) => (type === "zone" ? zones : [nsRow()]).map((x) => ({ ...x })), apply: async () => { throw make(); }, options: { now: NOW }, snapshots: new Map(), log: () => {} });
			out[k] = r[0].fault ? "FAULT" : "REFUSAL(" + r[0].code + ")";
		}
		expect(out).toEqual({
			zoneErrorBadZone: "REFUSAL(BAD_ZONE)",
			zoneErrorWireNotReady: "FAULT",
			answerConflict: "FAULT",
			answerSerial: "REFUSAL(SERIAL_SERVER_WRITTEN)",
			answerNotFound: "REFUSAL(not-found)",
			answerPermission: "REFUSAL(PERMISSION_DENIED)",
			typeError: "FAULT",
			sqlite: "FAULT"
		});
	});
});
