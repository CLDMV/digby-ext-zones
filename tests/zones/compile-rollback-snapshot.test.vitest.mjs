/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/compile-rollback-snapshot.test.vitest.mjs
 *	@Date: 2026-12-23T16:12:44-08:00 (1798071164)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T16:12:44-08:00 (1798071164)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#90, the snapshot in memory. The pass records a zone's snapshot right after its serial write, inside the
 * job's action. When the action is rolled back the stored serial goes back and the snapshot (and the serial it carries) stays one
 * step ahead. The rows pin what the next pass does with that: it compiles and stores again (the stored serial differs from the
 * snapshot's, so the zone counts as changed), and while the app runs, a serial is never given to two different contents, whether or not
 * the zone's content moved in between. The snapshot is therefore kept, not dropped: dropping it would let the next compile start from the stored
 * serial and give the number a rolled-back pass already used to other content.
 */

import "../helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { clearSnapshots, snapshotOf } from "../../src/lib/state.mjs";

const T = new Date(Date.UTC(2026, 11, 1));
const Z = "example.com.";
const soa = {
	mname: "ns1.example.com.",
	rname: "host.example.com.",
	serial: 5,
	refresh: 7200,
	retry: 900,
	expire: 1209600,
	minimum: 3600
};
const ns = { id: "n1", rowVersion: 1, zone: Z, name: Z, type: TYPE.NS, view: null, ttl: null, records: [{ target: "ns1.example.com." }], comment: null, source: "manual" };
const www = { id: "r1", rowVersion: 1, zone: Z, name: `www.${Z}`, type: TYPE.A, view: null, ttl: null, records: [{ address: "10.0.10.1" }], comment: null, source: "manual" };
const api = { ...www, id: "r2", name: `api.${Z}`, records: [{ address: "10.0.10.2" }] };

/** An in-memory store whose writes an action can take back: `begin()` notes the zone row, `rollback()` puts it back. */
function store() {
	const s = {
		zone: { id: "z1", rowVersion: 1, name: Z, kind: "primary", soa, defaultTtl: 3600, disabled: false },
		rrsets: [ns, www],
		writes: [],
		noted: null,
		begin() {
			s.noted = { ...s.zone };
		},
		rollback() {
			s.zone = s.noted;
		},
		query: async (type) => (type === "zone" ? [{ ...s.zone }] : s.rrsets.map((row) => ({ ...row }))),
		apply: async (mutation) => {
			s.writes.push(mutation.fields);
			Object.assign(s.zone, mutation.fields);
			return { status: "applied", record: null };
		}
	};
	return s;
}
const pass = (s) => compileAll({ query: s.query, apply: s.apply, options: { now: T }, log: () => {}, readSetting: async () => [] });

beforeEach(() => clearSnapshots());

describe("the snapshot a rolled-back pass leaves ahead of the stored zone (CLDMV/digby#90)", () => {
	it("the snapshot keeps the serial of the rolled-back write while the stored zone goes back", async () => {
		const s = store();
		s.begin();
		const [first] = await pass(s);
		s.rollback();
		expect(first).toMatchObject({ zone: Z, ok: true, changed: true });
		expect(s.zone.serial).toBeUndefined();
		expect(snapshotOf(Z).serial).toBe(first.serial);
		expect(first.serial).toBeGreaterThan(soa.serial);
	});

	it("the next pass over the same content compiles and stores again: the zone counts as changed and the same serial is written", async () => {
		const s = store();
		s.begin();
		const [first] = await pass(s);
		s.rollback();
		s.writes.length = 0;
		const [second] = await pass(s);
		expect(second).toMatchObject({ zone: Z, ok: true, changed: true, serial: first.serial });
		expect(s.writes).toHaveLength(1);
		expect(s.writes[0].serial).toBe(first.serial);
		expect(s.zone.serial).toBe(snapshotOf(Z).serial);
		expect(s.zone.fingerprint).toBe(snapshotOf(Z).fingerprint);
	});

	it("a pass after the commit finds nothing to store: the repeat is needed only after a rollback", async () => {
		const s = store();
		await pass(s); // committed: the stored zone keeps the write
		s.writes.length = 0;
		const [again] = await pass(s);
		expect(again).toMatchObject({ zone: Z, ok: true, changed: false });
		expect(s.writes).toEqual([]);
	});

	it("a serial is never given to two contents: the zone's records change after the rolled-back pass, and the next serial is a new one", async () => {
		const s = store();
		const given = new Map(); // serial -> fingerprint of the snapshot that carried it
		const note = () => {
			const snap = snapshotOf(Z);
			if (given.has(snap.serial)) expect(given.get(snap.serial)).toBe(snap.fingerprint);
			given.set(snap.serial, snap.fingerprint);
			return snap;
		};
		s.begin();
		await pass(s);
		s.rollback();
		const ahead = note();
		s.rrsets = [ns, www, api]; // new content before the retry
		await pass(s);
		const after = note();
		expect(after.fingerprint).not.toBe(ahead.fingerprint);
		expect(after.serial).toBeGreaterThan(ahead.serial);
		expect(s.zone.serial).toBe(after.serial);
		expect(s.zone.fingerprint).toBe(after.fingerprint);
		expect(given.size).toBe(2);
	});
});
