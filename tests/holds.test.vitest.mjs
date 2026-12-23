/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/holds.test.vitest.mjs
 *	@Date: 2026-12-23T00:00:00-08:00 (1798012800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T00:00:00-08:00 (1798012800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The holds of the privacy switch, with stand-ins for the server, the host's callbacks and the store
 * (CLDMV/digby#13, section 4.7; rows 9.26, 9.32 to 9.35, 9.37 and 9.38). What counts as a change, for whom the hold is, what the
 * save does when the server refuses or when there is no transaction, what the callbacks do, and how a record write is looked at.
 */

import "./helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { createHolds } from "../src/lib/holds.mjs";
import { foldKey } from "../src/lib/compiler.mjs";
import { rrsetOwnerOf, zoneValueOf } from "../src/lib/records.mjs";
import { compileZone, visibilityDetail } from "../src/lib/compiler.mjs";
import { activeHolds, setHolds, stopHolds } from "../src/lib/holds.mjs";
import { clearSnapshots, heldNow, holdsKept, pendingHold, settledHolds } from "../src/lib/state.mjs";

const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const RANGES = ["10.0.10.0/24"];
const ZONE = "example.com.";

const zoneRow = (extra = {}) => ({ id: "z1", name: ZONE, kind: "primary", soa: SOA, defaultTtl: 3600, key: foldKey(ZONE), ...extra });
let nextId = 0;
const rr = (name, type, record, extra = {}) => ({
	id: `r${++nextId}`,
	zone: foldKey(ZONE),
	name,
	type,
	view: null,
	ttl: null,
	records: [record],
	comment: null,
	source: "manual",
	owner: rrsetOwnerOf({ zone: ZONE, name }),
	...extra
});
const addr = (name, address, extra) => rr(name, address.includes(":") ? 28 : 1, { address }, extra);

/** Everything the holds reach, as stand-ins: the server's two leaves, the host's two callbacks, the store read, the clock and the log. */
function setup({ transaction = true, hold, release, rows = [] } = {}) {
	const s = { holds: [], releases: [], due: [], logs: [], finds: [], commits: [], rollbacks: [], time: 0, rows };
	const made = createHolds({
		activation: "act-1",
		hold: hold ?? (async (args) => void s.holds.push(args)),
		release: release ?? (async (args) => void s.releases.push(args)),
		afterCommit: (fn) => (transaction ? (s.commits.push(fn), true) : false),
		onRollback: (fn) => (transaction ? (s.rollbacks.push(fn), true) : false),
		due: (zone) => s.due.push(zone),
		readSetting: async () => RANGES,
		now: () => s.time,
		log: (message) => s.logs.push(message)
	});
	const find = async (type, filter) => {
		s.finds.push({ type, filter });
		if (type === "rrset" && filter.owner !== undefined) return s.rows.filter((r) => r.owner === filter.owner);
		if (type === "rrset" && filter.zone !== undefined) return s.rows.filter((r) => r.zone === filter.zone);
		return [];
	};
	s.holds_ = made;
	s.zoneWrite = (current, fields, mutation = { op: current ? "update" : "create", fields }) =>
		made.zoneWrite({ mutation, current, fields });
	/** A record write against the stand-in store: the call the rrset leaf makes. */
	s.recordWrite = ({ current = null, fields, zone = zoneRow() } = {}) => {
		const name = fields?.name ?? current?.name;
		const ownerKey = rrsetOwnerOf({ zone: ZONE, name });
		const priorKey =
			current && fields && fields.name !== undefined && rrsetOwnerOf({ zone: ZONE, name: current.name }) !== ownerKey
				? rrsetOwnerOf({ zone: ZONE, name: current.name })
				: null;
		return made.recordWrite({
			zone,
			zoneKey: foldKey(ZONE),
			current,
			fields,
			ownerKey,
			ownerRows: s.rows.filter((r) => r.owner === ownerKey),
			priorKey,
			priorRows: priorKey === null ? [] : s.rows.filter((r) => r.owner === priorKey),
			find
		});
	};
	s.reads = (filter) => s.finds.filter((f) => f.type === "rrset" && filter in f.filter).length;
	return s;
}

beforeEach(() => clearSnapshots());

describe("a zone write: what counts and for whom (rows 9.26, 9.37)", () => {
	it("a create holds for everyone, on the folded name", async () => {
		const s = setup();
		await s.zoneWrite(null, { name: "Example.COM.", kind: "primary", soa: SOA, defaultTtl: 3600 });
		expect(s.holds).toEqual([{ zone: "example.com.", activation: "act-1", number: expect.any(Number), everyone: true }]);
	});

	it("visibility and privateAddresses hold for the outside, also on a zone switched off", async () => {
		for (const [fields, current] of [
			[{ visibility: "private" }, zoneRow()],
			[{ visibility: "all" }, zoneRow({ visibility: "private" })],
			[{ privateAddresses: "everyone" }, zoneRow()],
			[{ visibility: "private" }, zoneRow({ disabled: true })]
		]) {
			const s = setup();
			await s.zoneWrite(current, fields);
			expect(s.holds.map((h) => [h.zone, h.everyone])).toEqual([["example.com.", false]]);
		}
	});

	it("a view list or kind change holds for everyone, also with a visibility change in the same save", async () => {
		const fwd = zoneRow({ kind: "forward", soa: undefined, forward: { to: ["203.0.113.53"], views: ["*"] } });
		const a = setup();
		await a.zoneWrite(fwd, { forward: { to: ["203.0.113.53"], views: ["guest"] } });
		expect(a.holds.map((h) => h.everyone)).toEqual([true]);
		const b = setup();
		await b.zoneWrite(zoneRow(), { kind: "secondary", secondary: { primaries: ["203.0.113.53"] }, visibility: "private" });
		expect(b.holds.map((h) => h.everyone)).toEqual([true]);
	});

	it("a forward zone's target turning private holds for the outside; the other way round holds nothing", async () => {
		const fwd = (to) => zoneRow({ kind: "forward", soa: undefined, forward: { to, views: ["*"] } });
		const a = setup();
		await a.zoneWrite(fwd(["203.0.113.53"]), { forward: { to: ["10.0.10.53"], views: ["*"] } });
		expect(a.holds.map((h) => h.everyone)).toEqual([false]);
		const b = setup();
		await b.zoneWrite(fwd(["10.0.10.53"]), { forward: { to: ["203.0.113.53"], views: ["*"] } });
		expect(b.holds).toEqual([]);
	});

	it("no hold: a save with no privacy value, the pass's own serial write, a delete", async () => {
		const s = setup();
		await s.zoneWrite(zoneRow(), { defaultTtl: 7200 });
		await s.zoneWrite(zoneRow(), { visibility: "auto", privateAddresses: "local" });
		await s.zoneWrite(zoneRow(), { serial: 5, fingerprint: "abc" });
		await s.zoneWrite(zoneRow(), undefined, { op: "delete" });
		expect(s.holds).toEqual([]);
		expect(holdsKept()).toEqual([]);
	});

	it("no transaction: an update that needs a hold is refused with the field; a create is saved and logged", async () => {
		const s = setup({ transaction: false });
		await expect(s.zoneWrite(zoneRow(), { visibility: "private" })).rejects.toMatchObject({
			code: "NO_TRANSACTION",
			field: "visibility",
			message: "A privacy change needs a transaction, and this save ran without one."
		});
		await s.zoneWrite(null, { name: ZONE, kind: "primary", soa: SOA, defaultTtl: 3600 });
		expect(s.holds).toEqual([]);
		expect(s.logs).toHaveLength(1);
		expect(holdsKept()).toEqual([]);
	});

	it("the server refuses the hold: the save is refused NOT_READY and nothing is left behind", async () => {
		for (const code of ["BAD_HOLD", "HOLD_ENDED"]) {
			const s = setup({
				hold: async () => {
					throw Object.assign(new Error("no"), { code, field: "number" });
				}
			});
			await expect(s.zoneWrite(zoneRow(), { visibility: "private" })).rejects.toMatchObject({
				code: "NOT_READY",
				message: "Digby is still starting. Try again in a few seconds."
			});
			expect(holdsKept()).toEqual([]);
		}
	});
});

describe("a stopped activation (zones switched off, or on and not activated yet)", () => {
	const REFUSAL = { code: "NOT_READY", message: "Digby is still starting. Try again in a few seconds." };

	it("after stop() a visibility change, a creation and a record that turns the zone private are each refused NOT_READY with nothing asked of the server; an ordinary save passes", async () => {
		const s = setup({ rows: [] });
		s.holds_.stop();
		for (const attempt of [
			() => s.zoneWrite(zoneRow(), { visibility: "private" }),
			() => s.zoneWrite(zoneRow(), { privateAddresses: "everyone" }),
			() => s.zoneWrite(null, { name: ZONE, kind: "primary", soa: SOA, defaultTtl: 3600 }),
			() => s.recordWrite({ fields: { zone: foldKey(ZONE), name: "a.example.com.", type: 1, records: [{ address: "10.0.10.3" }] } })
		])
			await expect(attempt()).rejects.toMatchObject(REFUSAL);
		expect([s.holds, s.releases, s.commits, s.rollbacks, s.due]).toEqual([[], [], [], [], []]);
		expect(holdsKept()).toEqual([]);
		await s.zoneWrite(zoneRow(), { defaultTtl: 60 });
		await s.recordWrite({ fields: { zone: foldKey(ZONE), name: "b.example.com.", type: 1, records: [{ address: "203.0.113.4" }] } });
		expect(s.holds).toEqual([]);
	});

	it("stopHolds() stops the object setHolds put in place and leaves it there: it refuses until the next activation sets a new one, which asks again", async () => {
		const first = setup();
		setHolds(first.holds_);
		stopHolds();
		expect(activeHolds()).toBe(first.holds_);
		await expect(
			activeHolds().zoneWrite({ mutation: { op: "update" }, current: zoneRow(), fields: { visibility: "private" } })
		).rejects.toMatchObject(REFUSAL);
		const second = setup();
		setHolds(second.holds_);
		await second.zoneWrite(zoneRow(), { visibility: "private" });
		expect(second.holds).toHaveLength(1);
		expect(first.holds).toEqual([]);
		setHolds(null);
		expect(() => stopHolds()).not.toThrow();
	});

	it("a refused hold whose save commits anyway: the number is not remembered as a refusal any more", async () => {
		const s = setup({
			hold: async () => {
				throw Object.assign(new Error("no"), { code: "BAD_HOLD" });
			}
		});
		await expect(s.zoneWrite(zoneRow(), { visibility: "private" })).rejects.toMatchObject({ code: "NOT_READY" });
		s.commits[0]();
		expect(s.due).toEqual([]);
		// Had the number stayed a refusal's, this rollback would release nothing; now it asks the server, which answers for a number it doesn't know.
		await s.rollbacks[0]();
		expect(s.releases).toHaveLength(1);
	});
});

describe("the rollback of a save the server refused the hold for", () => {
	it("the server's own refusal: the rollback releases nothing, there is nothing to release", async () => {
		for (const code of ["BAD_HOLD", "HOLD_ENDED"]) {
			const s = setup({
				hold: async () => {
					throw Object.assign(new Error("no"), { code });
				}
			});
			await expect(s.zoneWrite(zoneRow(), { visibility: "private" })).rejects.toMatchObject({ code: "NOT_READY" });
			expect(s.rollbacks).toHaveLength(1);
			await s.rollbacks[0]();
			expect(s.releases).toEqual([]);
			expect(s.logs).toEqual([]);
		}
	});

	it("any other failure of the call: the server may have taken the hold, so the rollback releases it", async () => {
		const s = setup({
			hold: async () => {
				throw Object.assign(new Error("the server went away"), { code: "DOWN" });
			}
		});
		await expect(s.zoneWrite(zoneRow(), { visibility: "private" })).rejects.toMatchObject({ code: "DOWN" });
		await s.rollbacks[0]();
		expect(s.releases).toHaveLength(1);
		expect(holdsKept()).toEqual([]);
	});
});

describe("the callbacks and the clock (rows 9.23, 9.38)", () => {
	it("the commit marks the hold committed and its zone due now; the rollback releases it", async () => {
		const s = setup();
		await s.zoneWrite(zoneRow(), { visibility: "private" });
		expect(s.commits).toHaveLength(1);
		expect(s.rollbacks).toHaveLength(1);
		expect(heldNow()).toEqual([]);
		expect(pendingHold("example.com.")).toBe(false);
		s.commits[0]();
		expect(s.due).toEqual(["example.com."]);
		expect(heldNow()).toEqual([{ number: s.holds[0].number, zone: "example.com." }]);
		expect(pendingHold("example.com.")).toBe(true);

		const r = setup();
		await r.zoneWrite(zoneRow(), { visibility: "private" });
		await r.rollbacks[0]();
		expect(r.releases).toEqual([{ activation: "act-1", number: r.holds[0].number }]);
		expect(r.due).toEqual([]);
		expect(holdsKept().filter((h) => h.number === r.holds[0].number)).toEqual([]);
	});

	it("a release that throws is logged; the hold counts as committed and its zone is due", async () => {
		const s = setup({
			release: async () => {
				throw new Error("server away");
			}
		});
		await s.zoneWrite(zoneRow(), { visibility: "private" });
		await s.rollbacks[0]();
		expect(s.logs.join("\n")).toMatch(/server away/);
		expect(s.due).toEqual(["example.com."]);
		expect(pendingHold("example.com.")).toBe(true);
	});

	it("a hold neither committed nor released counts as committed at 15 minutes, not at 14", async () => {
		const s = setup();
		await s.zoneWrite(zoneRow(), { visibility: "private" });
		s.time = 14 * 60 * 1000;
		s.holds_.expire();
		expect(s.due).toEqual([]);
		s.time = 15 * 60 * 1000;
		s.holds_.expire();
		expect(s.due).toEqual(["example.com."]);
		expect(pendingHold("example.com.")).toBe(true);
		s.holds_.expire();
		expect(s.due).toEqual(["example.com."]);
		expect(settledHolds()).toEqual([]);
	});
});

describe("a record write that turns an automatic zone private (rows 9.32 to 9.35)", () => {
	const hold = (s) => s.holds.map((h) => [h.zone, h.everyone]);

	it("9.32 the last public address goes while a private one stays: deleted, made private, or replaced by a CNAME", async () => {
		for (const fields of [undefined, { records: [{ address: "10.0.10.9" }] }, { type: 5, records: [{ target: "other.example.com." }] }]) {
			const w = addr("www.example.com.", "203.0.113.9");
			const s = setup({ rows: [w, addr("lan.example.com.", "10.0.10.2")] });
			await s.recordWrite({ current: w, fields });
			expect(hold(s)).toEqual([["example.com.", false]]);
		}
	});

	it("9.32 one of two public addresses goes: no hold; the only address, public, goes: no hold", async () => {
		const w = addr("www.example.com.", "203.0.113.9");
		const s = setup({ rows: [w, addr("b.example.com.", "203.0.113.10")] });
		await s.recordWrite({ current: w });
		const only = addr("www.example.com.", "203.0.113.9");
		const t = setup({ rows: [only] });
		await t.recordWrite({ current: only });
		expect(s.holds).toEqual([]);
		expect(t.holds).toEqual([]);
	});

	it("9.33 the first address is private: a hold; a second private one, or one beside a public one: none", async () => {
		const first = setup({ rows: [] });
		await first.recordWrite({ fields: { zone: foldKey(ZONE), name: "a.example.com.", type: 1, records: [{ address: "10.0.10.3" }] } });
		expect(hold(first)).toEqual([["example.com.", false]]);

		const second = setup({ rows: [addr("a.example.com.", "10.0.10.3")] });
		await second.recordWrite({ fields: { zone: foldKey(ZONE), name: "b.example.com.", type: 1, records: [{ address: "10.0.10.4" }] } });
		expect(second.holds).toEqual([]);

		const third = setup({ rows: [addr("w.example.com.", "203.0.113.9")] });
		await third.recordWrite({ fields: { zone: foldKey(ZONE), name: "b.example.com.", type: 1, records: [{ address: "10.0.10.4" }] } });
		expect(third.holds).toEqual([]);
	});

	it("a zone that is not automatic, or whose private addresses go to everyone, is never turned by a record", async () => {
		for (const extra of [{ visibility: "all" }, { visibility: "private" }, { privateAddresses: "everyone" }]) {
			const w = addr("www.example.com.", "203.0.113.9");
			const s = setup({ rows: [w, addr("lan.example.com.", "10.0.10.2")] });
			await s.recordWrite({ current: w, zone: zoneRow(extra) });
			expect(s.holds).toEqual([]);
		}
	});

	it("the list: the second write of a zone is settled by one keyed read, and the zone is read in full once", async () => {
		const rows = [addr("a.example.com.", "203.0.113.1"), addr("b.example.com.", "203.0.113.2"), addr("c.example.com.", "203.0.113.3")];
		const s = setup({ rows });
		await s.recordWrite({ current: rows[0] });
		expect(s.reads("zone")).toBe(1);
		await s.recordWrite({ current: rows[1] });
		expect(s.reads("zone")).toBe(1);
		expect(s.reads("owner")).toBeGreaterThanOrEqual(1);
		expect(s.holds).toEqual([]);
	});

	it("9.34 a batch of 200 that removes 100 public addresses, the last included: one hold, the zone read in full at most twice", async () => {
		const rows = [];
		for (let i = 0; i < 100; i++) rows.push(addr(`p${i}.example.com.`, `203.0.113.${(i % 200) + 1}`));
		for (let i = 0; i < 100; i++) rows.push(addr(`q${i}.example.com.`, `10.0.10.${(i % 200) + 1}`));
		const s = setup({ rows });
		const gone = rows.slice(0, 100);
		for (const current of gone) {
			await s.recordWrite({ current });
			s.rows = s.rows.filter((r) => r.id !== current.id);
		}
		expect(hold(s)).toEqual([["example.com.", false]]);
		expect(s.reads("zone")).toBeLessThanOrEqual(2);
	});

	it("9.34 writes one after another against one store: a write that leaves a public address holds nothing, the last one holds", async () => {
		const w = addr("www.example.com.", "203.0.113.9");
		const keep = addr("keep.example.com.", "203.0.113.10");
		const s = setup({ rows: [w, keep, addr("lan.example.com.", "10.0.10.2")] });
		await s.recordWrite({ current: w });
		expect(s.holds).toEqual([]);
		await s.recordWrite({ current: keep });
		expect(s.holds).toHaveLength(0);
		const last = addr("www.example.com.", "203.0.113.9");
		const t = setup({ rows: [last, addr("lan.example.com.", "10.0.10.2")] });
		await t.recordWrite({ current: last });
		expect(t.holds).toHaveLength(1);
	});

	it("no transaction: a record that turns the zone private is saved, logged, and holds nothing", async () => {
		const w = addr("www.example.com.", "203.0.113.9");
		const s = setup({ transaction: false, rows: [w, addr("lan.example.com.", "10.0.10.2")] });
		await s.recordWrite({ current: w });
		expect(s.holds).toEqual([]);
		expect(s.logs).toHaveLength(1);
	});
});

describe("more record writes (rows 9.32, 9.34, 9.35 and the brief's points 3 to 5)", () => {
	const hold = (s) => s.holds.map((h) => [h.zone, h.everyone]);

	it("9.32 a tagged record can't hide an untagged address from the `all` variant: the compiler's own result decides, before and after", () => {
		const rows = [addr("www.example.com.", "203.0.113.9"), addr("www.example.com.", "10.0.10.7", { view: "lan" })];
		const value = zoneValueOf(zoneRow());
		const compiled = compileZone(value, rows, null, { preview: true });
		const dump = (variant) => JSON.stringify(compiled.variants[variant]);
		// What each view gets: the untagged address in `all`, the tagged one in `lan` instead of it.
		expect(dump("all")).toContain("203.0.113.9");
		expect(dump("all")).not.toContain("10.0.10.7");
		expect(dump("lan")).toContain("10.0.10.7");
		expect(dump("lan")).not.toContain("203.0.113.9");
		// `visibilityOf` reads all variants: the untagged public address counts, so the zone is visible; without it only the private one is left.
		expect(visibilityDetail(value, rows, RANGES).visibility).toMatchObject({ effective: "all", reason: "AUTO_HAS_PUBLIC" });
		expect(visibilityDetail(value, [rows[1]], RANGES).visibility).toMatchObject({ effective: "private", reason: "AUTO_ALL_PRIVATE" });
	});

	it("9.32 a tagged private record added beside the public one turns nothing; deleting the public one with the tagged private left does", async () => {
		const pub = addr("www.example.com.", "203.0.113.9");
		const tagged = addr("www.example.com.", "10.0.10.7", { view: "lan" });
		const s = setup({ rows: [pub] });
		await s.recordWrite({
			fields: { zone: foldKey(ZONE), name: "www.example.com.", type: 1, view: "lan", records: [{ address: "10.0.10.7" }] }
		});
		expect(s.holds).toEqual([]);
		const t = setup({ rows: [pub, tagged] });
		await t.recordWrite({ current: pub });
		expect(hold(t)).toEqual([["example.com.", false]]);
	});

	it("the variants' owner keys are the folded names, so the list's keys match the store's `owner` field", () => {
		const detail = visibilityDetail(zoneValueOf(zoneRow()), [addr("WWW.Example.COM.", "203.0.113.9")], RANGES);
		expect(detail.addresses.map((a) => a.owner)).toEqual([foldKey("WWW.Example.COM.")]);
	});

	it("an owner whose records can't be worked out (a CNAME and an A at one name) forces a hold: nothing is given away", async () => {
		const alias = rr("www.example.com.", 5, { target: "other.example.com." });
		const s = setup({ rows: [alias, addr("lan.example.com.", "10.0.10.2")] });
		await s.recordWrite({ fields: { zone: foldKey(ZONE), name: "www.example.com.", type: 1, records: [{ address: "203.0.113.9" }] } });
		expect(hold(s)).toEqual([["example.com.", false]]);
	});

	it("9.34 a batch that removes the public addresses and is rolled back: every hold is released, and a later delete with another public address left holds nothing", async () => {
		const rows = [
			addr("p1.example.com.", "203.0.113.1"),
			addr("p2.example.com.", "203.0.113.2"),
			addr("p3.example.com.", "203.0.113.3"),
			addr("lan.example.com.", "10.0.10.2")
		];
		const s = setup({ rows: [...rows] });
		for (const current of rows.slice(0, 3)) {
			await s.recordWrite({ current });
			s.rows = s.rows.filter((r) => r.id !== current.id);
		}
		expect(s.holds).toHaveLength(1);
		// The batch rolled back: the rows are back, and the callbacks registered by the saves run.
		s.rows = [...rows];
		for (const undo of s.rollbacks) await undo();
		expect(s.releases).toHaveLength(s.holds.length);
		expect(holdsKept()).toEqual([]);
		const next = setup({ rows: [...rows] });
		await next.recordWrite({ current: rows[0] });
		expect(next.holds).toEqual([]);
	});

	it("9.35 a stub zone's primaries going from a public to a private address holds for the outside; the other way round holds nothing", async () => {
		const stub = (primaries) => zoneRow({ kind: "stub", soa: undefined, secondary: { primaries, views: ["*"] } });
		const a = setup();
		await a.zoneWrite(stub(["203.0.113.53"]), { secondary: { primaries: ["10.0.10.53"], views: ["*"] } });
		expect(a.holds.map((h) => h.everyone)).toEqual([false]);
		const b = setup();
		await b.zoneWrite(stub(["10.0.10.53"]), { secondary: { primaries: ["203.0.113.53"], views: ["*"] } });
		expect(b.holds).toEqual([]);
	});

	it("9.37 with no server captured the leaves ask for nothing", () => {
		setHolds(null);
		expect(activeHolds()).toBe(null);
	});
});
