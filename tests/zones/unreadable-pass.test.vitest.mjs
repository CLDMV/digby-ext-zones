/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/unreadable-pass.test.vitest.mjs
 *	@Date: 2026-12-25T00:00:00-08:00 (1798185600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T00:00:00-08:00 (1798185600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#120: one stored row whose zone can't be read leaves out only itself. The compile pass over a
 * fake store, and what the page decides for such a row.
 */

import "../helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { asideRows, asideStatus, clearAside } from "../../src/lib/aside-state.mjs";
import { clearSnapshots, failures, older, recordsOfZone, snapshotOf } from "../../src/lib/state.mjs";
import { readRecordRows, zoneByKey } from "../../src/lib/compiler.mjs";
import { card, headline } from "../../src/view/zones/page.mjs";

const T = new Date(Date.UTC(2026, 11, 22));
const GOOD = "good.example.com.";
const GONE = "gone.example.com.";
const LONG = `${"a".repeat(64)}.example.com.`;
const NS = 2;
const TXT = 16;

const zoneRow = (id, name, key = name) => ({ id, rowVersion: 1, name, key, kind: "primary", soa: { mname: "ns1.example.com.", rname: "host.example.com.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600, disabled: false });
let made = 0;
const row = (zone, name, type, records, over = {}) => ({ id: `r${String(++made).padStart(6, "0")}`, rowVersion: 1, zone, name, type, view: null, ttl: null, records, comment: null, source: "manual", ...over });
const apexNs = (zone) => row(zone, zone, NS, ["ns1.example.com."]);
const text = (zone, name) => row(zone, name, TXT, ['"text"']);
/** One record for each way a `zone` can't be read: none, a number, a label over 63 octets. */
const unreadable = () => [null, 5, LONG].map((zone, index) => text(zone, `u${index}.${GOOD}`));

function store() {
	const s = { zones: [zoneRow("z-good", GOOD)], rrsets: [apexNs(GOOD)], lines: [], deleted: [], queries: [], finds: 0 };
	s.query = async (type) => {
		s.queries.push(type);
		return structuredClone(type === "zone" ? s.zones : s.rrsets);
	};
	// As the store matches a stored field: by the value itself.
	s.find = async (_type, filter) => {
		s.finds++;
		return structuredClone(s.rrsets.filter((r) => r.zone === filter.zone));
	};
	s.get = async (_type, id) => structuredClone(s.rrsets.find((r) => r.id === id) ?? null);
	s.apply = async (mutation) => {
		if (mutation.op === "delete") {
			s.deleted.push(mutation.id);
			s.rrsets = s.rrsets.filter((r) => r.id !== mutation.id);
			return { status: "tombstoned" };
		}
		Object.assign(
			s.zones.find((z) => z.id === mutation.id),
			mutation.fields
		);
		return { status: "applied" };
	};
	return s;
}
const pass = (s, over = {}) => compileAll({ query: s.query, find: s.find, get: s.get, apply: s.apply, options: { now: T }, log: (line) => s.lines.push(line), ...over });
const good = (results) => results.find((r) => r.zone === GOOD);
const lost = () => asideRows().filter((r) => r.lost);
const sweepLines = (s) => s.lines.filter((line) => line.includes("no left-over record of a removed zone is deleted"));

beforeEach(() => {
	clearSnapshots();
	clearAside();
});

describe("a record whose zone can't be read", () => {
	it("row U1: a full pass compiles the good zone and lists the three records, deleting none", async () => {
		const s = store();
		const bad = unreadable();
		s.rrsets.push(...bad);
		const results = await pass(s);
		expect(good(results), "U1 the good zone").toMatchObject({ ok: true, changed: true });
		expect(
			lost().map((r) => [r.id, r.lost, r.zone, r.stored]),
			"U1 listed"
		).toEqual([
			[bad[0].id, "record", null, "null"],
			[bad[1].id, "record", null, "5"],
			[bad[2].id, "record", null, LONG]
		]);
		expect(s.deleted, "U1 nothing is deleted").toEqual([]);
	});

	it("row U2: a pass by zone keeps them listed and compiles its zone", async () => {
		const s = store();
		s.rrsets.push(...unreadable());
		await pass(s);
		s.rrsets.push(text(GOOD, `new.${GOOD}`));
		const results = await pass(s, { zones: [GOOD] });
		expect(good(results), "U2 the good zone").toMatchObject({ ok: true, changed: true });
		expect(lost().length, "U2 still listed").toBe(3);
		expect(s.deleted).toEqual([]);
	});

	it("row U4: repaired, it is in its zone and the list is empty, after a pass by zone", async () => {
		const s = store();
		const bad = text(5, `fixed.${GOOD}`);
		s.rrsets.push(bad);
		await pass(s);
		expect(lost().length, "U4 listed before").toBe(1);
		const { version } = asideStatus();
		bad.zone = GOOD;
		const results = await pass(s, { zones: [GOOD] });
		expect(good(results), "U4 the repaired record changes its zone").toMatchObject({ ok: true, changed: true });
		expect(lost(), "U4 the list is empty").toEqual([]);
		expect(asideStatus().version > version, "U4 the page is told").toBe(true);
	});

	it("row U5: among 10,000 good records, the pass reads the zones once and the records once", async () => {
		const s = store();
		for (let i = 0; i < 10_000; i++) s.rrsets.push(text(GOOD, `h${i}.${GOOD}`));
		s.rrsets.push(...unreadable());
		const results = await pass(s);
		expect(good(results), "U5 the good zone").toMatchObject({ ok: true });
		expect([s.queries, s.finds], "U5 reads").toEqual([["zone", "rrset"], 0]);
	}, 120_000);

	const owned = (name) => ({ ...text(5, name), owner: `${GOOD}|${name}` });
	const setAside = () => asideRows().filter((r) => !r.lost).map((r) => [r.id, r.zone, r.code]);

	it("row U8: one whose owner names its zone is set aside there, and stays so in a pass by zone", async () => {
		const s = store();
		const bad = owned(`u.${GOOD}`);
		s.rrsets.push(bad);
		await pass(s);
		expect([setAside(), lost()], "U8 set aside in its zone").toEqual([[[bad.id, GOOD, "BAD_ZONE"]], []]);
		s.rrsets.push(text(GOOD, `new.${GOOD}`));
		s.queries.length = 0;
		const results = await pass(s, { zones: [GOOD] });
		expect(good(results), "U8 the good zone").toMatchObject({ ok: true, changed: true });
		expect([s.queries.includes("rrset"), s.finds], "U8 only its zone is read").toEqual([false, 1]);
		expect(setAside(), "U8 still set aside").toEqual([[bad.id, GOOD, "BAD_ZONE"]]);
		expect(s.deleted, "U8 nothing is deleted").toEqual([]);
	});

	it("row U10: one damaged after a clean pass is found by the next pass by zone", async () => {
		const s = store();
		const bad = { ...owned(`u.${GOOD}`), zone: GOOD };
		s.rrsets.push(bad);
		await pass(s);
		bad.zone = 5;
		await pass(s, { zones: [GOOD] });
		await pass(s, { zones: [GOOD] });
		expect([setAside(), s.queries.filter((type) => type === "rrset").length], "U10").toEqual([[[bad.id, GOOD, "BAD_ZONE"]], 1]);
	});

	it("row U11: after many records are deleted, the next pass by zone reads all records once, not each by its id", async () => {
		const s = store();
		for (let i = 0; i < 300; i++) s.rrsets.push(text(GOOD, `h${i}.${GOOD}`));
		await pass(s);
		s.rrsets = s.rrsets.slice(0, 1);
		s.queries.length = 0;
		let single = 0;
		const get = s.get;
		s.get = (...args) => (single++, get(...args));
		const reads = () => [single, s.queries.filter((type) => type === "rrset").length];
		await pass(s, { zones: [GOOD] });
		expect(reads(), "U11 one read").toEqual([0, 1]);
		await pass(s, { zones: [GOOD] });
		expect(reads(), "U11 none after that").toEqual([0, 1]);
	});

	it("row U12: the records of a removed zone aren't looked for by their ids once they are swept", async () => {
		const s = store();
		s.zones.push(zoneRow("z-gone", GONE));
		s.rrsets.push(apexNs(GONE));
		await pass(s);
		s.zones.pop();
		await pass(s, { zones: [GONE] });
		let single = 0;
		await recordsOfZone(GONE, { find: s.find, get: async () => (single++, null) });
		expect([s.deleted.length, single], "U12").toEqual([1, 0]);
	});

	const SECOND = "second.example.com.";
	/** A record written for the good zone, under its name, with `zone` saying another one. */
	const astray = (zone) => ({ ...text(zone, `u.${GOOD}`), owner: `${GOOD}|u.${GOOD}` });
	const gone = (s) => s.zones.push(zoneRow("z-2", SECOND)) && s.rrsets.push(apexNs(SECOND));

	it("row U13: a zone that isn't the owner's counts for the owner's, also when it isn't stored, and nothing is deleted", async () => {
		const s = store();
		const bad = astray(SECOND);
		s.rrsets.push(bad);
		await pass(s);
		expect([setAside(), s.deleted], "U13").toEqual([[[bad.id, GOOD, "BAD_ZONE"]], []]);
		expect(asideRows()[0].message, "U13 says why").toContain("isn't the one its owner names");
	});

	it("row U14: a pass by either zone counts it for the owner's", async () => {
		const s = store();
		gone(s);
		const bad = astray(GOOD);
		s.rrsets.push(bad);
		await pass(s);
		bad.zone = SECOND;
		const other = await pass(s, { zones: [SECOND] });
		expect([other.find((r) => r.zone === SECOND)?.changed, setAside()], "U14 the other zone").toEqual([false, []]);
		await pass(s, { zones: [GOOD] });
		expect([setAside(), s.deleted], "U14 the owner's zone").toEqual([[[bad.id, GOOD, "BAD_ZONE"]], []]);
	});

	/** One whose `owner` names a zone that isn't stored, beside a real left-over of that zone. */
	const ownedByGone = async (over) => {
		const s = store();
		const bad = { ...text(GOOD, `x.${GONE}`), owner: `${GONE}|x.${GONE}` };
		const leftover = text(GONE, `a.${GONE}`);
		s.rrsets.push(bad, leftover);
		await pass(s, over);
		return { s, leftover };
	};

	it("row U15: one whose owner's zone isn't stored is not swept, and isn't the other zone's", async () => {
		const { s, leftover } = await ownedByGone();
		expect([setAside(), s.deleted], "U15").toEqual([[], [leftover.id]]);
	});

	it("row U15b: nor by the clean-up of a requested pass", async () => {
		const { s, leftover } = await ownedByGone({ item: (fn) => fn() });
		expect([setAside(), s.deleted], "U15b").toEqual([[], [leftover.id]]);
	});

	it("row U16: one whose zone isn't stored is listed until it is deleted, also through passes by zone", async () => {
		const { s } = await ownedByGone();
		const bad = s.rrsets.find((r) => r.name === `x.${GONE}`);
		const listed = () => lost().map((r) => [r.id, r.lost, r.stored]);
		const wanted = [[bad.id, "stray", GOOD]];
		expect(listed(), "U16 listed").toEqual(wanted);
		expect(lost()[0].message, "U16 says which zone").toContain(GONE);
		await pass(s, { zones: [GOOD] });
		await pass(s, { zones: [GONE] });
		expect([listed(), s.deleted.length], "U16 still listed").toEqual([wanted, 1]);
		s.rrsets = s.rrsets.filter((r) => r !== bad);
		await pass(s, { zones: [GONE] });
		expect(listed(), "U16 deleted").toEqual([]);
	});

	for (const [label, over] of [["row U17", {}], ["row U17b", { item: (fn) => fn() }]]) {
		it(`${label}: one whose owner can't be used is listed, not swept, when its zone isn't stored`, async () => {
			const s = store();
			const bad = { ...text(GONE, `new.${GOOD}`), owner: `${GOOD}|old.${GOOD}` };
			s.rrsets.push(bad);
			await pass(s, over);
			expect([s.deleted, lost().map((r) => [r.id, r.lost])], label.slice(4)).toEqual([[], [[bad.id, "stray"]]]);
		});
	}

	it("row U9: a name with a bar in it is cut off the end of the owner", async () => {
		const s = store();
		const bad = owned(`a|b.${GOOD}`);
		s.rrsets.push(bad);
		await pass(s);
		expect(setAside(), "U9").toEqual([[bad.id, GOOD, "BAD_ZONE"]]);
	});
});

describe("the one function for stored rows", () => {
	it("row Z1: a zone by key is the readable one also when the extra entry is first, and the stored row comes with it", () => {
		const extra = zoneRow("z-a", null, GOOD);
		const real = zoneRow("z-b", GOOD, "Good.Example.Com.");
		const found = zoneByKey([extra, real]);
		expect([found.zone.id, found.zone.key, found.stored === real, found.damaged], "Z1").toEqual(["z-b", GOOD, true, false]);
	});

	it("row Z2: a damaged one is read under its folded key and written against what is stored", () => {
		const bad = zoneRow("z-a", null, "Good.Example.Com.");
		const found = zoneByKey([bad]);
		expect([found.zone.name, found.zone.key, found.stored === bad, found.stored.name, found.damaged], "Z2").toEqual([GOOD, GOOD, true, null, true]);
	});

	it("row Z3: a record is in its zone by its folded key, or by its owner, and otherwise in none", () => {
		const folded = text("Good.Example.Com.", `a.${GOOD}`);
		const byOwner = { ...text(5, `b.${GOOD}`), owner: `${GOOD}|b.${GOOD}` };
		const neither = { ...text(5, `c.${GOOD}`), owner: `${GOOD}|other.${GOOD}` };
		const read = readRecordRows([folded, byOwner, neither]);
		expect(read.readable.map((r) => [r.id, r.zone]), "Z3 read").toEqual([[folded.id, GOOD], [byOwner.id, GOOD]]);
		expect([read.stored.get(byOwner.id).zone, [...read.damaged], read.unreadable.map((r) => r.id)], "Z3 kept").toEqual([5, [[byOwner.id, 5]], [neither.id]]);
	});
});

describe("the zone a stored record belongs to", () => {
	it("row Z4: the owner decides only when it names another zone", () => {
		const usual = { ...text(GOOD, `a.${GOOD}`), owner: `${GOOD}|a.${GOOD}` };
		const none = text(GOOD, `b.${GOOD}`);
		const other = { ...text(GOOD, `c.${GOOD}`), owner: `${GONE}|c.${GOOD}` };
		const useless = { ...text(GOOD, `d.${GOOD}`), owner: `${GONE}|other.${GOOD}` };
		const read = readRecordRows([usual, none, other, useless]);
		expect([read.readable.map((r) => r.zone), [...read.damaged]], "Z4").toEqual([[GOOD, GOOD, GONE, GOOD], [[other.id, GOOD]]]);
	});
});

describe("a stored zone whose name can't be read", () => {
	const withBadZone = () => {
		const s = store();
		s.zones.push(zoneRow("z-bad", LONG));
		s.rrsets.push(text(GONE, `a.${GONE}`), text(GONE, `b.${GONE}`));
		return s;
	};

	it("row U3: the good zone compiles, no left-over is deleted, and the log says so once", async () => {
		const s = withBadZone();
		const results = await pass(s);
		await pass(s);
		expect(good(results), "U3 the good zone").toMatchObject({ ok: true, changed: true });
		expect(s.deleted, "U3 no left-over is deleted").toEqual([]);
		expect(
			lost().map((r) => [r.id, r.lost, r.zone, r.stored]),
			"U3 the zone is listed"
		).toEqual([["z-bad", "zone", null, LONG]]);
		expect(sweepLines(s).length, "U3 said once").toBe(1);
	});

	it("row U3b: once it is gone, the left-overs are swept as before", async () => {
		const s = withBadZone();
		await pass(s);
		s.zones.pop();
		await pass(s);
		expect(s.deleted.length, "U3b the left-overs").toBe(2);
		expect(lost(), "U3b the list is empty").toEqual([]);
	});

	it("row U3c: once it is repaired, the next pass sweeps the left-overs, also when it was asked for by zone", async () => {
		const s = withBadZone();
		await pass(s);
		Object.assign(s.zones.at(-1), { name: "back.example.com.", key: "back.example.com." });
		await pass(s, { zones: ["back.example.com."] });
		expect(s.deleted.length, "U3c the left-overs").toBe(2);
	});

	it("row U6: a call that names a readable zone works next to it", async () => {
		const s = withBadZone();
		const results = await pass(s, { zones: [GOOD, GONE] });
		expect(good(results), "U6 the named zone").toMatchObject({ ok: true });
		expect(s.deleted, "U6 no left-over is deleted").toEqual([]);
		expect(lost().map((r) => r.id), "U6 the zone is listed").toEqual(["z-bad"]);
	});

	/** The zone's name becomes unreadable between the pass's first read of the zones and its second. */
	const appearsLater = () => {
		const s = store();
		s.rrsets.push(text(GONE, `a.${GONE}`));
		let reads = 0;
		s.query = async (type) => {
			if (type === "zone" && ++reads === 2) s.zones.push(zoneRow("z-bad", LONG));
			return structuredClone(type === "zone" ? s.zones : s.rrsets);
		};
		return s;
	};

	it("row U7: one that shows up at the second read stops the sweep too", async () => {
		const s = appearsLater();
		await pass(s);
		expect(s.deleted, "U7 no left-over is deleted").toEqual([]);
	});

	it("row U7b: and in the clean-up of a requested pass", async () => {
		const s = appearsLater();
		await pass(s, { item: (fn) => fn() });
		expect(s.deleted, "U7b no left-over is deleted").toEqual([]);
	});
});

describe("a zone whose name can't be read and whose key can", () => {
	const DAMAGED = "damaged.example.com.";
	/** A good zone, a second one with a record, and a left-over of a removed zone. */
	const two = () => {
		const s = store();
		s.zones.push(zoneRow("z-d", DAMAGED));
		s.rrsets.push(apexNs(DAMAGED), text(DAMAGED, `a.${DAMAGED}`));
		return s;
	};
	const damage = (s) => (s.zones.find((z) => z.id === "z-d").name = null);
	const of = (results) => results.filter((r) => r.zone === DAMAGED);
	const listed = () => lost().map((r) => [r.id, r.state, r.under, r.stored]);

	it("row K1: in service, it keeps its version and its records, and real left-overs are swept", async () => {
		const s = two();
		await pass(s);
		const serving = snapshotOf(DAMAGED);
		damage(s);
		const leftover = text(GONE, `a.${GONE}`);
		s.rrsets.push(leftover);
		const results = await pass(s);
		expect(of(results), "K1 its turn fails").toMatchObject([{ ok: false, code: "BAD_ZONE" }]);
		expect(snapshotOf(DAMAGED), "K1 the old version stays").toBe(serving);
		expect([older().has(DAMAGED), failures().has(DAMAGED)], "K1 marks").toEqual([true, false]);
		expect(s.deleted, "K1 only the real left-over is deleted").toEqual([leftover.id]);
		expect(listed(), "K1 listed").toEqual([["z-d", "kept", DAMAGED, "null"]]);
	});

	it("row K2: with no version in memory it is marked failed, not forgotten", async () => {
		const s = two();
		damage(s);
		await pass(s);
		expect([failures().has(DAMAGED), snapshotOf(DAMAGED)], "K2").toEqual([true, null]);
		expect(s.deleted, "K2 its records stay").toEqual([]);
	});

	it("row K3: repaired, it compiles again and the mark and the list entry are gone", async () => {
		const s = two();
		damage(s);
		await pass(s);
		s.zones.find((z) => z.id === "z-d").name = DAMAGED;
		const results = await pass(s);
		expect(of(results), "K3 compiles").toMatchObject([{ ok: true }]);
		expect([failures().has(DAMAGED), older().has(DAMAGED), lost()], "K3 nothing left").toEqual([false, false, []]);
	});

	it("row K4: beside a readable zone with its key the readable one is used, pass after pass", async () => {
		const s = two();
		s.zones.unshift(zoneRow("z-a", null, DAMAGED));
		const first = await pass(s);
		const second = await pass(s);
		expect([of(first), of(second)].map((r) => r.map((x) => [x.ok, x.changed])), "K4 one zone, settled").toEqual([[[true, true]], [[true, false]]]);
		expect(listed(), "K4 listed").toEqual([["z-a", "spare", null, "null"]]);
	});

	const OTHER = "other.example.com.";

	it("row K6: a name that says another zone than the key keeps both, and neither is forgotten", async () => {
		const s = two();
		s.zones.find((z) => z.id === "z-d").name = OTHER;
		s.rrsets.push(text(OTHER, `a.${OTHER}`));
		const results = await pass(s);
		expect(of(results), "K6 it stands under its key").toMatchObject([{ ok: false, code: "BAD_ZONE", message: expect.stringContaining("says another zone than its key") }]);
		expect([failures().has(DAMAGED), failures().has(OTHER)], "K6 both are answered").toEqual([true, true]);
		expect(s.deleted, "K6 nothing is deleted").toEqual([]);
		expect(listed(), "K6 listed").toEqual([["z-d", "kept", DAMAGED, OTHER]]);
	});

	it("row K7: with neither name nor key readable a running pass keeps the version, and after a restart there is none", async () => {
		const s = two();
		await pass(s);
		const serving = snapshotOf(DAMAGED);
		Object.assign(s.zones.find((z) => z.id === "z-d"), { name: LONG, key: LONG });
		await pass(s);
		expect(snapshotOf(DAMAGED), "K7 kept while running").toBe(serving);
		expect(s.deleted, "K7 nothing is deleted").toEqual([]);
		clearSnapshots();
		await pass(s);
		expect([snapshotOf(DAMAGED), failures().has(DAMAGED)], "K7 after a restart").toEqual([null, false]);
	});

	it("row K8: once the name fits the key again, the other name's mark goes with the next pass by zone", async () => {
		const s = two();
		// A second zone stays wrong: the first one's repair doesn't wait for it.
		s.zones.push(zoneRow("z-e", "third.example.com.", "second.example.com."));
		s.zones.find((z) => z.id === "z-d").name = OTHER;
		await pass(s);
		s.zones.find((z) => z.id === "z-d").name = DAMAGED;
		await pass(s, { zones: [DAMAGED] });
		expect(failures().has(OTHER), "K8").toBe(false);
	});

	it("row K9: switching a damaged zone off tells the page", async () => {
		const s = two();
		damage(s);
		await pass(s);
		const { version } = asideStatus();
		s.zones.find((z) => z.id === "z-d").disabled = true;
		await pass(s);
		expect(asideStatus().version > version, "K9").toBe(true);
	});

	it("row K5: of two unreadable ones with one key the lowest id stands, in either order", async () => {
		const s = store();
		s.zones.push(zoneRow("z-2", null, DAMAGED), zoneRow("z-1", 5, DAMAGED));
		await pass(s);
		const first = listed();
		s.zones.reverse();
		await pass(s);
		expect([first, listed()].map((rows) => rows.map((row) => row.slice(0, 2))), "K5").toEqual([
			[["z-1", "kept"], ["z-2", "spare"]],
			[["z-1", "kept"], ["z-2", "spare"]]
		]);
	});
});

describe("the page", () => {
	const texts = () => new Function(`return (${readFileSync(new URL("../../i18n/en-us.jsonv", import.meta.url), "utf8")}\n)`)().zones.aside;
	const lookup = (key) => key.split(".").reduce((at, part) => at?.[part], texts());
	const shown = (over) => ({ id: "r1", disabled: false, held: false, zone: "5", owner: "a.example.com.", type: "TXT", view: null, source: "manual", code: "BAD_ZONE", field: "zone", message: "m", where: [], apex: false, ...over });
	const record = shown({ lost: "record" });
	const zone = shown({ id: "z1", lost: "zone", state: "out", under: null, owner: "", type: "", field: "name" });
	const kept = shown({ id: "z2", lost: "zone", state: "kept", under: "kept.example.com.", owner: "", type: "", field: "name" });
	const spare = shown({ id: "z3", lost: "zone", state: "spare", under: null, owner: "", type: "", field: "name" });
	const state = (rows) => ({ id: "aside", ready: true, failing: false, unchecked: [], held: [], rows });
	const online = { stale: false, offline: false };

	it("row V1: a record in no zone is counted, and nothing says that nothing is missing", () => {
		expect(headline(state([record]), online), "V1 one record").toEqual({ key: "some.held", params: { count: 1 }, tone: "warn" });
		const unserved = { key: "zones", params: { count: 1 }, tone: "warn" };
		expect(headline(state([record, zone]), online), "V1 a zone is said before records").toEqual(unserved);
		expect(headline(state([shown({ id: "r2", zone: "good.example.com.", code: "BAD_TTL" }), zone]), online), "V1 also before a quiet one").toEqual(unserved);
		expect(headline(state([zone]), online), "V1 only a zone").toEqual(unserved);
		expect(headline(state([record, kept]), online), "V1 a zone that takes no changes").toEqual({ key: "kept", params: { count: 1 }, tone: "warn" });
		expect(headline(state([kept, zone]), online).key, "V1 one that isn't served goes first").toBe("zones");
		expect(headline(state([spare]), online), "V1 only an extra entry").toEqual({ key: "spare", params: { count: 1 }, tone: "warn" });
		expect([typeof texts().zones, typeof texts().kept, typeof texts().spare], "V1 the texts").toEqual(["string", "string", "string"]);
	});

	it("row V2: each card says what can't be read and what happens now, with the stored text as a field", () => {
		const of = (row) => {
			const made = card(row, lookup);
			return [made.title, Object.fromEntries(made.items.map((item) => [item.label, item.value]))];
		};
		expect(of(record), "V2 a record").toEqual([
			"The zone this record belongs to can't be read.",
			{ Name: "a.example.com.", Type: "TXT", Zone: "5", For: "all devices", Note: "Digby can't tell which zone it belongs to, so no zone serves it.", Details: "m" }
		]);
		expect(of(zone), "V2 a zone").toEqual([
			"The name of this zone can't be read.",
			{ Zone: "5", Note: "Digby keeps the last version it made of this zone until it restarts. After that the zone isn't served. Digby deletes no left-over records until this is fixed.", Details: "m" }
		]);
		expect(of(kept)[1], "V2 a zone that stands under its key").toEqual({
			Name: "kept.example.com.",
			Zone: "5",
			Note: "Digby keeps answering with the last version it made of this zone, or with an error if it has none. Saving the zone again under its name repairs it.",
			Details: "m"
		});
	});

	it("row V4: a record whose zone isn't stored has its own text", () => {
		const made = card({ ...record, lost: "stray" }, lookup);
		expect([made.title, made.items.find((item) => item.label === "Note")?.value], "V4").toEqual([
			"The zone this record belongs to isn't there.",
			"Nothing serves it, and Digby doesn't delete it by itself. Delete it if you don't need it, or create its zone again."
		]);
	});

	it("row V3: a switched-off zone and a name that doesn't fit its key have their own texts", () => {
		const off = card({ ...kept, disabled: true }, lookup);
		expect(off.items.find((item) => item.label === "Note").value, "V3 switched off").toBe("This zone is switched off. Saving the zone again under its name repairs it.");
		const extra = card({ ...spare, differs: true }, lookup);
		expect(extra.items.find((item) => item.label === "Note").value, "V3 an extra entry").toContain("Deleting it also deletes the records");
		expect(card({ ...kept, differs: true }, lookup).title, "V3 another zone").toBe("The stored name of this zone doesn't fit its key.");
	});
});
