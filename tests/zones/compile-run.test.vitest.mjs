/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/compile-run.test.vitest.mjs
 *	@Date: 2026-11-29T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The persisted compile pass (`src/lib/compile-run.mjs`) at the lib, on the fake wire: every stored zone
 * compiled from its rrset records, the snapshot recorded, and the serial the compiler computed (`nextSerial`) written
 * back onto the zone record whose content changed — the plan's §6.4 (`serial` is server-written). Pure over injected
 * `query` / `apply`, so no host is needed; the composed suite (tests/compose-records.test.vitest.mjs) proves the same
 * pass over the real store, wired through `self.zones.recompile` and the debounce.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";
import { TYPE } from "../../src/lib/codec.mjs";

/** 2026-11-25, pinned so the `date` serial policy is deterministic. */
const NOW = new Date(Date.UTC(2026, 10, 25));
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

const zoneRow = (over = {}) => ({ id: "z1", rowVersion: 3, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, ...over });
const rrsetRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.", name: "example.", type: TYPE.NS, view: null, ttl: null, records: [{ ns: "ns1.example." }], comment: null, source: "manual", ...over });

/**
 * An in-memory store as the pass's `query`/`apply` shape, with every apply recorded and APPLIED (a serial patch lands on
 * the zone row, the way the store would — the pass's second run reads the row as the store now holds it). `snapshots`
 * is a plain Map — the pass keys it by the zone's name as stored.
 */
function fakeStore({ zones = [], rrsets = [] } = {}) {
	const applied = [];
	return {
		applied,
		query: async (type) => (type === "zone" ? zones : rrsets).map((r) => ({ ...r })),
		apply: async (mutation) => {
			applied.push(mutation);
			const row = zones.find((z) => z.id === mutation.id);
			if (row && mutation.fields) Object.assign(row, mutation.fields);
			return { status: "applied", record: null };
		}
	};
}

describe("the persisted compile pass", () => {
	it("compiles a zone from its records and writes the computed serial back — nextSerial actually runs, and the serial is stored", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const snapshots = new Map();
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		expect(out).toEqual([{ zone: "example.", ok: true, serial: 2026112501, changed: true }]);
		expect(s.applied).toEqual([{ recordType: "zone", op: "update", id: "z1", fields: { serial: 2026112501 }, ifRevision: 3 }]);
		expect(snapshots.get("example.").views.all.nodes["example."].rrsets[TYPE.NS].records).toEqual([{ ns: "ns1.example." }]);
	});

	it("an unchanged content keeps the serial: the snapshot state is the previous compile, and the second run writes nothing", async () => {
		const s = fakeStore({ zones: [zoneRow()], rrsets: [rrsetRow()] });
		const snapshots = new Map();
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		expect(s.applied).toHaveLength(1);
		await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots });
		expect(s.applied).toHaveLength(1);
	});

	it("a first compile continues from the stored serial — never regresses below it", async () => {
		const s = fakeStore({ zones: [zoneRow({ serial: 2025010101 })], rrsets: [rrsetRow()] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		// Content changed against no snapshot, so the bump runs — but the date policy's monotonic guard lifts the
		// candidate above the stored serial: today's day form, not 2025010102.
		expect(out[0].serial).toBe(2026112501);
		expect(s.applied[0].fields.serial).toBe(2026112501);
	});

	it("an incomplete zone (no apex NS yet) is skipped and reported, not thrown — the pass serves the zones that compile", async () => {
		const s = fakeStore({ zones: [zoneRow(), zoneRow({ id: "z2", name: "incomplete.", serial: 7 })], rrsets: [rrsetRow()] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out).toEqual([
			{ zone: "example.", ok: true, serial: 2026112501, changed: true },
			{ zone: "incomplete.", ok: false, code: ZoneErrorCode.APEX_NS_REQUIRED, message: expect.any(String) }
		]);
		expect(s.applied).toHaveLength(1);
	});

	it("a disabled zone compiles to its empty snapshot with the serial standing still", async () => {
		const s = fakeStore({ zones: [zoneRow({ disabled: true, serial: 55 })], rrsets: [] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out).toEqual([{ zone: "example.", ok: true, serial: 55, changed: false }]);
		expect(s.applied).toEqual([]);
	});

	it("the increment policy bumps from the stored serial", async () => {
		const s = fakeStore({ zones: [zoneRow({ serialPolicy: "increment", serial: 9 })], rrsets: [rrsetRow()] });
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out[0].serial).toBe(10);
	});

	it("rrsets are grouped by zone: one zone's records never leak into another's compile", async () => {
		const s = fakeStore({
			zones: [zoneRow(), zoneRow({ id: "z2", name: "other.", soa: { ...SOA, mname: "ns1.other." }, serial: 7 })],
			rrsets: [rrsetRow(), rrsetRow({ id: "r2", zone: "other.", name: "other.", type: TYPE.NS, records: [{ ns: "ns1.other." }] })]
		});
		const out = await compileAll({ query: s.query, apply: s.apply, options: { now: NOW }, snapshots: new Map() });
		expect(out.map((r) => r.zone)).toEqual(["example.", "other."]);
		expect(out.every((r) => r.ok)).toBe(true);
	});
});
