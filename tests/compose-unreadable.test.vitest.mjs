/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-unreadable.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#120 over the composed host: stored rows rewritten past the rules, and every leaf that goes
 * through all stored rows.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearSnapshots, failures, heldNow } from "../src/lib/state.mjs";
import { ADMIN, REFUSED, SERVFAIL, SOA, startHost } from "./helpers/holds-host.mjs";

const GOOD = "good.example.com.";
const BAD = "bad.example.com.";
const LONG = `${"a".repeat(64)}.example.com.`;

let h;
beforeAll(async () => {
	h = await startHost();
}, 300_000);
afterAll(() => h?.t.close());
beforeEach(async () => {
	h.reset();
	h.t.storage.raw.prepare("DELETE FROM store__records WHERE record_type IN ('rrset', 'zone')").run();
	await h.barrier();
}, 120_000);

/** Change a stored row past the validate leaf. */
function rewrite(type, id, patch) {
	const db = h.t.storage.raw;
	const found = db.prepare("SELECT data FROM store__records WHERE record_type = ? AND id = ?").get(type, id);
	db.prepare("UPDATE store__records SET data = ? WHERE record_type = ? AND id = ?").run(JSON.stringify({ ...JSON.parse(found.data), ...patch }), type, id);
}
const stored = (type, id) => JSON.parse(h.t.storage.raw.prepare("SELECT data FROM store__records WHERE record_type = ? AND id = ?").get(type, id).data);
const live = () => h.t.storage.raw.prepare("SELECT COUNT(*) AS n FROM store__records WHERE record_type = 'rrset' AND deleted_at IS NULL").get().n;
/** A full pass, and the server has what it made. */
const settle = async () => {
	const results = await h.barrier();
	await h.quiet();
	return results;
};
/** Everything held in memory goes, as at a restart. */
const restart = async () => {
	clearSnapshots();
	return settle();
};
const zone = async (name) => {
	const made = await h.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 });
	await h.set({ zone: name, name, type: 2, records: [{ target: "ns1.example.com." }] });
	return made.record.id;
};
const save = async (name, host, extra = {}) => (await h.set({ zone: name, name: `${host}.${name}`, type: 16, records: ['"text"'], ...extra })).record.id;

describe("stored rows that can't be read", () => {
	it("row C1: records without a readable zone: the good zone gets a new version and every read answers", async () => {
		await zone(GOOD);
		// The first is a name server: the page's state asks of one whether it stands at its zone's name.
		const ids = [await save(GOOD, "u0", { type: 2, records: [{ target: "ns1.example.com." }] }), await save(GOOD, "u1"), await save(GOOD, "u2")];
		await h.barrier();
		// The first names no zone either way; the other two still name theirs by their owner.
		rewrite("rrset", ids[0], { zone: null, owner: null });
		rewrite("rrset", ids[1], { zone: 5 });
		rewrite("rrset", ids[2], { zone: LONG });
		await save(GOOD, "new");
		const results = await h.barrier();
		expect(results.find((r) => r.zone === GOOD), "C1 the good zone").toMatchObject({ ok: true });
		expect((await h.t.api.zones.list()).map((row) => row.name), "C1 zones.list").toEqual([GOOD]);
		expect((await h.t.api.zones.get(GOOD)).rrsets.length, "C1 zones.get has the records of the zone").toBe(4);
		const listed = await h.t.api.zones.aside.list();
		expect(listed.map((row) => row.id).sort(), "C1 listed").toEqual([...ids].sort());
		const state = await h.t.api.zones.aside.state();
		expect(state.rows.filter((row) => row.lost).map((row) => [row.lost, row.zone]), "C1 the page's row for no zone").toEqual([["record", "null"]]);
		expect((await h.t.api.zones.aside.list({ zone: GOOD })).map((row) => [row.id, row.code]).sort(), "C1 the others are set aside in the good zone").toEqual([ids[1], ids[2]].sort().map((id) => [id, "BAD_ZONE"]));
	}, 120_000);

	it("row C2: a zone with neither a readable name nor key: the others compile and the reads that go through all rows answer", async () => {
		// The bad zone first, so a search by name meets it before the good one.
		const id = await zone(BAD);
		await save(BAD, "t", { view: "lan" });
		await zone(GOOD);
		await save(GOOD, "t", { view: "lan" });
		await h.barrier();
		rewrite("zone", id, { name: LONG, key: LONG });
		const results = await h.barrier();
		expect(results.find((r) => r.zone === GOOD), "C2 the good zone").toMatchObject({ ok: true });
		expect((await h.t.api.zones.list()).map((row) => row.name), "C2 zones.list").toEqual([GOOD]);
		expect((await h.t.api.zones.get(GOOD)).name, "C2 zones.get").toBe(GOOD);
		expect(await h.t.api.zones.view.references(), "C2 view.references").toEqual([{ view: "lan", zones: [GOOD], forwards: [] }]);
		const plan = await h.t.api.zones.view.resolve({ view: "lan", dryRun: true });
		expect(plan.missing, "C2 view.resolve").toEqual([GOOD]);
		expect(
			(await h.t.api.zones.aside.list()).map((row) => [row.lost, row.stored]),
			"C2 listed"
		).toEqual([["zone", LONG]]);
		// Its records are left-overs by the zone list, and may be that zone's: they stay.
		expect(h.t.storage.raw.prepare("SELECT COUNT(*) AS n FROM store__records WHERE record_type = 'rrset' AND deleted_at IS NULL AND json_extract(data, '$.zone') = ?").get(BAD).n, "C2 its records").toBe(2);
	}, 120_000);

	const ADDRESS = "10.0.10.5";
	const address = { type: 1, records: [{ address: ADDRESS }] };

	it("row C3: a zone in service whose name is damaged keeps answering, shows under its key, and is repaired by saving it", async () => {
		const id = await zone(BAD);
		await save(BAD, "t", { view: "lan" });
		await save(BAD, "in", address);
		await zone(GOOD);
		await h.until(async () => {
			await h.fire();
			return h.hasAddress(h.ask("lan", `in.${BAD}`), ADDRESS);
		}, true);
		rewrite("zone", id, { name: LONG });
		const results = await h.barrier();
		expect(results.find((r) => r.zone === BAD), "C3 its turn fails").toMatchObject({ ok: false, code: "BAD_ZONE" });
		expect(h.hasAddress(h.ask("lan", `in.${BAD}`), ADDRESS), "C3 the old version still answers").toBe(true);
		h.outsideNever(`in.${BAD}`, ADDRESS);
		expect((await h.t.api.zones.list()).map((row) => row.name), "C3 zones.list").toEqual([BAD, GOOD]);
		expect((await h.t.api.zones.get(BAD)).rrsets.length, "C3 zones.get").toBe(3);
		expect(await h.t.api.zones.view.references(), "C3 view.references").toEqual([{ view: "lan", zones: [BAD], forwards: [] }]);
		expect((await h.t.api.zones.view.resolve({ view: "lan", dryRun: true })).missing, "C3 view.resolve").toEqual([BAD]);
		await h.set({ name: BAD, kind: "primary", soa: SOA, defaultTtl: 3600 });
		const repaired = await h.barrier();
		expect(repaired.find((r) => r.zone === BAD), "C3 repaired by saving").toMatchObject({ ok: true });
		expect(await h.t.api.zones.aside.list(), "C3 the list is empty").toEqual([]);
	}, 120_000);

	it("row C4: a zone that was never compiled is answered with an error, not as a name that isn't ours", async () => {
		const go = h.holdQueue();
		const id = await zone(BAD);
		await save(BAD, "in", address);
		rewrite("zone", id, { name: LONG });
		go();
		await h.barrier();
		await h.until(async () => {
			await h.fire();
			return heldNow().length === 0 && h.ask("lan", `in.${BAD}`).rcode;
		}, 2);
		expect(failures().has(BAD), "C4 marked failed").toBe(true);
		h.outsideNever(`in.${BAD}`, ADDRESS);
	}, 120_000);

	it("row C5: a zone with neither a readable name nor key is repaired by saving it with its id, and keeps its records", async () => {
		const id = await zone(BAD);
		await save(BAD, "in", address);
		await h.barrier();
		rewrite("zone", id, { name: LONG, key: LONG });
		await h.barrier();
		const value = { name: BAD, kind: "primary", soa: SOA, defaultTtl: 3600 };
		await expect(h.set(value), "C5 without its id").rejects.toMatchObject({ code: "ZONE_HAS_ORPHANS" });
		expect(heldNow(), "C5 nothing is held before").toEqual([]);
		const go = h.holdQueue();
		await h.set({ id, ...value });
		expect(heldNow().map((hold) => hold.zone), "C5 held like a new zone").toEqual([BAD]);
		go();
		const results = await h.barrier();
		expect(results.find((r) => r.zone === BAD), "C5 compiles").toMatchObject({ ok: true });
		const found = await h.t.api.zones.get(BAD);
		expect([found.id, found.rrsets.length], "C5 the same zone with its records").toEqual([id, 2]);
		expect(await h.t.api.zones.aside.list(), "C5 the list is empty").toEqual([]);
	}, 120_000);

	const value = { kind: "primary", soa: SOA, defaultTtl: 3600 };
	const serves = () =>
		h.until(async () => {
			await h.fire();
			return h.hasAddress(h.ask("lan", `in.${BAD}`), ADDRESS);
		}, true);
	/** A private zone in service, and what an outside client gets for its name then. */
	const privateZone = async () => {
		const id = await zone(BAD);
		const record = await save(BAD, "in", address);
		await serves();
		return { id, record, outside: h.ask("outside", `in.${BAD}`).rcode };
	};
	/** The name is ours: inside it is not "isn't ours", and outside gets no more than it did. */
	const stillOurs = (name, before, row) => {
		expect(h.ask("lan", name).rcode, `${row} inside`).not.toBe(REFUSED);
		expect([before, SERVFAIL], `${row} outside`).toContain(h.outsideNever(name, ADDRESS).rcode);
	};

	it("row C6: in a zone with a damaged name, records are saved, changed and deleted, and no write stores the key as its name", async () => {
		const id = await zone(BAD);
		const first = await save(BAD, "t", { view: "lan" });
		await h.barrier();
		rewrite("zone", id, { name: LONG });
		await h.barrier();
		const added = await save(BAD, "new");
		await h.set({ id: added, zone: BAD, name: `new.${BAD}`, type: 16, records: ['"changed"'] });
		await h.t.api.zones.record.remove({ id: added, type: "rrset" });
		expect((await h.t.api.zones.get(BAD)).rrsets.length, "C6 saved, changed, deleted").toBe(2);
		expect((await h.t.api.zones.get(BAD)).damaged, "C6 zones.get shows the stored text").toBe(LONG);
		expect((await h.t.api.zones.list()).map((row) => row.damaged), "C6 zones.list shows it").toEqual([LONG]);
		expect(await h.t.api.zones.check(BAD), "C6 check").toMatchObject({ ok: false, errors: [{ code: "BAD_ZONE" }] });
		const draft = { zone: BAD, name: `v.${BAD}`, type: 16, records: ['"text"'] };
		expect((await h.t.api.zones.visibility({ zone: BAD, change: { op: "set", rrset: draft } })).zone, "C6 visibility").toBe(BAD);
		const file = await h.t.actions.act("zones.export.file", [BAD], ADMIN);
		expect(file, "C6 export").toContain(BAD);
		await h.t.actions.act("zones.import.file", [`${file.replace(/\b7200\b/, "7201")}\nextra.${BAD} 300 IN TXT "x"\n`, { name: BAD, mode: "replace" }], ADMIN);
		expect([stored("zone", id).name, stored("zone", id).soa.refresh], "C6 import leaves the stored name").toEqual([LONG, 7201]);
		await h.t.actions.act("zones.view.resolve", [{ view: "lan", resolutions: { [BAD]: { replace: "qa" } } }], ADMIN);
		expect([stored("rrset", first).view, stored("zone", id).name], "C6 view removal").toEqual(["qa", LONG]);
	}, 120_000);

	it("row C7: a private zone with a damaged name is still ours after a restart", async () => {
		const { id, outside } = await privateZone();
		rewrite("zone", id, { name: LONG });
		await restart();
		stillOurs(`in.${BAD}`, outside, "C7");
	}, 120_000);

	it("row C8: a name that says another zone than the key deletes nothing and lets no name out, running and after a restart", async () => {
		const OTHER = "other.example.com.";
		const { id, outside } = await privateZone();
		rewrite("zone", id, { name: OTHER });
		await settle();
		expect(h.hasAddress(h.ask("lan", `in.${BAD}`), ADDRESS), "C8 running, the version stays").toBe(true);
		stillOurs(`in.${BAD}`, outside, "C8 running");
		await restart();
		stillOurs(`in.${BAD}`, outside, "C8 restarted");
		expect(live(), "C8 nothing is deleted").toBe(2);
	}, 120_000);

	it("row C9: beside an extra entry with its key, every read by key takes the readable zone", async () => {
		// The extra entry is made first, so a read by key meets it first.
		const extra = await zone("extra.example.com.");
		h.t.storage.raw.prepare("DELETE FROM store__records WHERE record_type = 'rrset'").run();
		const { outside } = await privateZone();
		rewrite("zone", extra, { name: LONG, key: BAD });
		await h.barrier();
		expect(await h.t.api.zones.check(BAD).catch((err) => err.message), "C9 check").toMatchObject({ errors: [] });
		const draft = { zone: BAD, name: `v.${BAD}`, type: 16, records: ['"text"'] };
		expect(await h.t.api.zones.visibility({ zone: BAD, change: { op: "set", rrset: draft } }).then((out) => out.zone, (err) => err.message), "C9 visibility").toBe(BAD);
		expect(await h.t.actions.act("zones.export.file", [BAD], ADMIN), "C9 export").toMatch(/^in\s/m);
		expect(await save(BAD, "new").then(() => "saved", (err) => err.message), "C9 save").toBe("saved");
		expect(stored("zone", extra).name, "C9 the extra entry is as it was").toBe(LONG);
		await restart();
		stillOurs(`in.${BAD}`, outside, "C9");
	}, 120_000);

	it("row C10: with neither name nor key readable, a running host keeps the zone's answers", async () => {
		const { id, outside } = await privateZone();
		rewrite("zone", id, { name: LONG, key: LONG });
		await settle();
		expect(h.hasAddress(h.ask("lan", `in.${BAD}`), ADDRESS), "C10 the version stays").toBe(true);
		stillOurs(`in.${BAD}`, outside, "C10");
	}, 120_000);

	it("row C11: with neither readable, after a restart the zone is left out and its names are looked up like anybody's", async () => {
		const { id } = await privateZone();
		rewrite("zone", id, { name: LONG, key: LONG });
		await restart();
		expect(h.ask("lan", `in.${BAD}`).rcode, "C11").toBe(REFUSED);
		expect(live(), "C11 nothing is deleted").toBe(2);
	}, 120_000);

	it("row C12: a record whose zone can't be read closes its name with an error, and the zone stays private", async () => {
		const { record, outside } = await privateZone();
		const change = { op: "set", rrset: { zone: BAD, name: `v.${BAD}`, type: 16, records: ['"text"'] } };
		const before = (await h.t.api.zones.visibility({ zone: BAD, change })).before;
		rewrite("rrset", record, { zone: 5 });
		await settle();
		expect((await h.t.api.zones.visibility({ zone: BAD, change })).before, "C12 visibility").toEqual(before);
		expect(h.ask("lan", `in.${BAD}`).rcode, "C12 an error").toBe(SERVFAIL);
		expect((await h.t.api.zones.check(BAD)).errors.map((entry) => [entry.code, entry.owner]), "C12 check").toEqual([["BAD_ZONE", `in.${BAD}`]]);
		stillOurs(`in.${BAD}`, outside, "C12");
		await restart();
		stillOurs(`in.${BAD}`, outside, "C12 restarted");
	}, 120_000);

	it("row C14: a zone whose key is the damaged one is repaired under its name, and keeps its records", async () => {
		const { id } = await privateZone();
		await h.quiet();
		rewrite("zone", id, { key: "other.example.com." });
		await settle();
		expect(heldNow(), "C14 nothing is held before").toEqual([]);
		const go = h.holdQueue();
		await h.set({ id, name: BAD, ...value });
		expect(heldNow().map((hold) => hold.zone), "C14 held like a new zone").toEqual([BAD]);
		go();
		const results = await settle();
		expect(results.find((r) => r.zone === BAD), "C14 compiles").toMatchObject({ ok: true });
		expect([(await h.t.api.zones.get(BAD)).id, stored("zone", id).key, live()], "C14 the same zone with its records").toEqual([id, BAD, 2]);
		// The same with no key at all.
		rewrite("zone", id, { key: null });
		await h.set({ id, name: BAD, ...value });
		await settle();
		expect([stored("zone", id).key, live()], "C14 without a key").toEqual([BAD, 2]);
	}, 120_000);

	it("row C13: a record damaged under a running host is found by the next pass by zone", async () => {
		const { record, outside } = await privateZone();
		await h.quiet();
		rewrite("rrset", record, { zone: 5 });
		await save(BAD, "other");
		await h.until(async () => {
			await h.fire();
			return h.ask("lan", `in.${BAD}`).rcode;
		}, SERVFAIL);
		stillOurs(`in.${BAD}`, outside, "C13");
	}, 120_000);

	/** A private zone whose only address record says it belongs to `other`; the other rows stay as they were written. */
	const astray = async (other) => {
		const made = await privateZone();
		const change = { op: "set", rrset: { zone: BAD, name: `v.${BAD}`, type: 16, records: ['"text"'] } };
		const before = (await h.t.api.zones.visibility({ zone: BAD, change })).before;
		await h.quiet();
		rewrite("rrset", made.record, { zone: other });
		await settle();
		expect((await h.t.api.zones.visibility({ zone: BAD, change })).before, "as private as before").toEqual(before);
		return made;
	};

	it("row C15: a record that says a zone that isn't stored stays its owner's, is not deleted, and closes its name", async () => {
		const { outside } = await astray("other.example.com.");
		expect([h.ask("lan", `in.${BAD}`).rcode, live()], "C15").toEqual([SERVFAIL, 2]);
		stillOurs(`in.${BAD}`, outside, "C15");
		await restart();
		expect([h.ask("lan", `in.${BAD}`).rcode, live()], "C15 restarted").toEqual([SERVFAIL, 2]);
		stillOurs(`in.${BAD}`, outside, "C15 restarted");
	}, 120_000);

	it("row C16: a record that says another stored zone isn't that zone's, and saving it under its own repairs it", async () => {
		await zone(GOOD);
		const { record, outside } = await astray(GOOD);
		expect(h.ask("lan", `in.${BAD}`).rcode, "C16 an error").toBe(SERVFAIL);
		stillOurs(`in.${BAD}`, outside, "C16");
		expect((await h.t.api.zones.get(GOOD)).rrsets.length, "C16 not the other zone's").toBe(1);
		await h.set({ id: record, zone: BAD, name: `in.${BAD}`, ...address });
		await settle();
		await serves();
		expect([stored("rrset", record).zone, await h.t.api.zones.aside.list()], "C16 repaired").toEqual([BAD, []]);
	}, 120_000);
});
