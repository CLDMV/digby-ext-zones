/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-revision.test.vitest.mjs
 *	@Date: 2026-12-25T13:06:22-08:00 (1798232782)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T13:06:22-08:00 (1798232782)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A write that says which version of a record it is based on (CLDMV/digby#125), composed on the real sqlite
 * store with transactions on. The hosts are those of the recompile rows (`helpers/recompile-host.mjs`): the compile
 * runs only when a row asks for it, so no version rises behind a row's back. Two writers at once are ordered by holding
 * one of them at its write.
 */

import { describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { UUID } from "@cldmv/rummage/uuid";
import { createRequire } from "node:module";
import path from "node:path";
import { SOA, outcome, withHost } from "./helpers/recompile-host.mjs";
import { removeMachinesStandin, writeMachinesStandin } from "./helpers/machines-standin.mjs";

const ALPHA = "alpha.example.com.";
const BRAVO = "bravo.example.com.";
const MESSAGE = "This record has changed since you read it. Nothing was saved.";
const REFUSED = { code: "conflict", field: "revision", message: MESSAGE };

const row = (title, body) => it(title, () => withHost({}, body), 120_000);
const uuid = () => UUID.TB().toString();

const entry = (label, last) => ({ zone: ALPHA, name: `${label}.${ALPHA}`, type: 1, records: [{ address: `10.0.10.${last}` }] });
const zoneValue = (name, more = {}) => ({ name, kind: "primary", soa: SOA, defaultTtl: 3600, ...more });
const save = (h, mutation, revision) => outcome(h.act("record.set", revision === undefined ? [mutation] : [mutation, { revision }]));
const drop = (h, what) => outcome(h.act("record.remove", [what]));
const said = (out) => out.value?.status ?? out.error?.code;
const find = (h, label) => h.live("rrset").find((r) => r.name === `${label}.${ALPHA}`);
const versions = (h, id) => h.t.storage.raw.prepare("SELECT COUNT(*) AS n FROM store__versions WHERE record_id = ?").get(id).n;

/** Count the repository calls of these methods from now on. */
const counted = (h, ...methods) => {
	const seen = { n: 0 };
	for (const method of methods)
		h.hold(method, () => {
			seen.n++;
			return false;
		});
	return seen;
};

/** A compiled zone whose number has risen by the compile alone since `read`. */
async function compiledSince(h) {
	await h.ready(ALPHA);
	const read = h.zone(ALPHA);
	await h.addHost(ALPHA, "later");
	await h.act("recompile");
	expect(h.zone(ALPHA).rowVersion, "the compile wrote the zone").toBeGreaterThan(read.rowVersion);
	return read;
}

describe("a write on the version the caller read", () => {
	row("row 1: two callers read an entry, the second save is refused", async (h) => {
		await h.create(ALPHA);
		await h.set(entry("www", 1));
		const read = find(h, "www");
		const first = await save(h, { ...entry("www", 2), id: read.id }, read.rowVersion);
		expect(said(first), "R1: the first save").toBe("applied");
		const held = find(h, "www");
		const count = versions(h, read.id);
		const second = await save(h, { ...entry("www", 3), id: read.id }, read.rowVersion);
		expect(second.error, "R1: the second save is refused").toMatchObject(REFUSED);
		expect(second.error.current, "R1: current is the first one's record").toEqual(held);
		expect(find(h, "www")).toEqual(held);
		expect(held.records).toEqual(["10.0.10.2"]);
		expect(versions(h, read.id), "R1: no further version").toBe(count);
	});

	row("row 2: a remove on an old version is refused and the entry is still served", async (h) => {
		await h.ready(ALPHA);
		const read = find(h, "www");
		expect(said(await save(h, { ...entry("www", 2), id: read.id }, read.rowVersion))).toBe("applied");
		const held = find(h, "www");
		const out = await drop(h, { id: read.id, type: "rrset", revision: read.rowVersion });
		expect(out.error, "R2: the remove is refused").toMatchObject(REFUSED);
		expect(out.error.current).toEqual(held);
		expect(find(h, "www"), "R2: still there").toEqual(held);
		await h.act("recompile");
		expect(h.inMemory(ALPHA, "www"), "R2: still served").toBe(true);
	});

	row("row 3: the current version saves and removes", async (h) => {
		await h.create(ALPHA);
		await h.set(entry("www", 1));
		const read = find(h, "www");
		expect(said(await save(h, { ...entry("www", 2), id: read.id }, read.rowVersion)), "R3: saved").toBe("applied");
		const next = find(h, "www");
		expect(said(await drop(h, { id: read.id, type: "rrset", revision: next.rowVersion })), "R3: removed").toBe("tombstoned");
		expect(find(h, "www")).toBeUndefined();
	});

	row("row 4: without a revision the mutations rummage gets are the ones it got before", async (h) => {
		await h.ready(ALPHA);
		const seen = [];
		h.t.fault("host.records.apply", {
			promise: true, // the leaf hands on the record service's promise without being declared async
			answer: (value, args) => {
				seen.push(structuredClone(args[0]));
				return value;
			}
		});
		const update = (type, stored, mutation) => {
			const fields = { ...stored, ...mutation };
			for (const key of ["id", "rowVersion", "serial", "fingerprint"]) delete fields[key];
			return { recordType: type, op: "update", id: stored.id, fields, ifRevision: stored.rowVersion, base: stored };
		};

		const zone = h.zone(ALPHA);
		expect(Number.isInteger(zone.serial), "R4: the zone carries a serial").toBe(true);
		await h.set({ name: ALPHA, defaultTtl: 600 });
		expect(seen.at(-1), "R4: the zone update").toStrictEqual(update("zone", zone, { name: ALPHA, defaultTtl: 600 }));

		const www = find(h, "www");
		await h.set(entry("www", 2));
		expect(seen.at(-1), "R4: the update by key").toStrictEqual(update("rrset", www, entry("www", 2)));

		const again = find(h, "www");
		const byId = { ...entry("www", 3), id: again.id };
		await h.set(byId);
		expect(seen.at(-1), "R4: the update by id").toStrictEqual(update("rrset", again, byId));

		await h.set(entry("fresh", 4));
		expect(seen.at(-1), "R4: the create").toStrictEqual({ recordType: "rrset", op: "create", id: expect.any(String), fields: entry("fresh", 4) });

		await h.act("record.remove", [{ id: again.id }]);
		expect(seen.at(-1), "R4: the delete").toStrictEqual({ recordType: "rrset", op: "delete", id: again.id });
	});

	row("row 5: a zone the compile has written since still takes a change on the old version", async (h) => {
		const read = await compiledSince(h);
		const out = await save(h, { id: read.id, name: ALPHA, defaultTtl: 7200 }, read.rowVersion);
		expect(said(out), "R5: saved").toBe("applied");
		expect(h.zone(ALPHA).defaultTtl).toBe(7200);
	});

	row("row 6: a setting somebody changed before the compile wrote is a conflict", async (h) => {
		await h.ready(ALPHA);
		const read = h.zone(ALPHA);
		await h.set({ name: ALPHA, disabled: true });
		const between = h.zone(ALPHA);
		await h.act("recompile");
		expect(h.zone(ALPHA).rowVersion, "R6: the compile wrote the zone").toBeGreaterThan(between.rowVersion);
		const held = h.zone(ALPHA);
		const out = await save(h, { id: read.id, name: ALPHA, defaultTtl: 7200 }, read.rowVersion);
		expect(out.error, "R6: refused").toMatchObject(REFUSED);
		expect(out.error.current).toEqual(held);
		expect(h.zone(ALPHA)).toEqual(held);
	});

	row("row 8: a zone removed and created again under the same name is not the one that was read", async (h) => {
		await h.set(zoneValue(ALPHA));
		const old = h.zone(ALPHA);
		await h.act("record.remove", [{ id: old.id, type: "zone" }]);
		await h.set(zoneValue(ALPHA));
		const now = h.zone(ALPHA);
		expect([old.rowVersion, now.rowVersion], "R8: both at version 1").toEqual([1, 1]);
		const out = await save(h, { id: old.id, name: ALPHA, defaultTtl: 60 }, old.rowVersion);
		expect(out.error, "R8: refused").toMatchObject(REFUSED);
		expect(out.error.current).toBeNull();
		expect(h.zone(ALPHA)).toEqual(now);
	});

	row("row 9: an entry that is gone, or never was, is not created again", async (h) => {
		await h.create(ALPHA);
		await h.set(entry("www", 1));
		const read = find(h, "www");
		await h.act("record.remove", [{ id: read.id }]);
		const count = h.live("rrset").length;
		for (const [what, id] of [["the removed id", read.id], ["an id that never was", uuid()]]) {
			const out = await save(h, { ...entry("www", 2), id }, read.rowVersion);
			expect(out.error, `R9: ${what}`).toMatchObject(REFUSED);
			expect(out.error.current).toBeNull();
		}
		expect(h.live("rrset"), "R9: nothing created").toHaveLength(count);
	});

	row("row 10: revision 0 creates, and only what is not there yet", async (h) => {
		const ns = { zone: BRAVO, name: BRAVO, type: 2, records: [{ target: "ns1.example.net." }] };
		expect(said(await save(h, zoneValue(BRAVO), 0)), "R10: a new zone").toBe("applied");
		expect(said(await save(h, ns, 0)), "R10: a new entry").toBe("applied");
		const zones = h.live("zone");
		const rrsets = h.live("rrset");

		const capitals = await save(h, zoneValue(BRAVO.toUpperCase(), { defaultTtl: 60 }), 0);
		expect(capitals.error, "R10: the same zone in capitals").toMatchObject(REFUSED);
		expect(capitals.error.current).toEqual(zones[0]);
		const twice = await save(h, ns, 0);
		expect(twice.error, "R10: the same entry").toMatchObject(REFUSED);
		expect(twice.error.current).toEqual(rrsets[0]);
		const renamed = await save(h, { ...zoneValue("other.example.com."), id: zones[0].id }, 0);
		expect(renamed.error, "R10: a zone's id under another name").toMatchObject(REFUSED);
		const unknown = await save(h, { ...ns, id: uuid() }, 0);
		expect(unknown.error, "R10: an unknown id with a stored key").toMatchObject(REFUSED);

		expect(h.live("zone")).toEqual(zones);
		expect(h.live("rrset")).toEqual(rrsets);
	});

	// Two saves on the same number, each order: the held one has read the record, the other one saves meanwhile.
	for (const [name, held, free] of [
		["11a", 2, 3],
		["11b", 3, 2]
	]) {
		row(`row ${name}: two saves on one version, the one for .${free} lands first`, async (h) => {
			await h.ready(ALPHA);
			const read = find(h, "www");
			const count = versions(h, read.id);
			const gate = h.hold("applyMutation", ([m]) => m?.fields?.records?.includes(`10.0.10.${held}`));
			const slow = save(h, { ...entry("www", held), id: read.id }, read.rowVersion);
			await gate.reached;
			const fast = await save(h, { ...entry("www", free), id: read.id }, read.rowVersion);
			gate.go();
			const late = await slow;
			expect(said(fast), `R${name}: one is saved`).toBe("applied");
			expect(late.error, `R${name}: the other is refused`).toMatchObject(REFUSED);
			expect(late.error.current.records).toEqual([`10.0.10.${free}`]);
			expect(find(h, "www").records, `R${name}: the winner's value`).toEqual([`10.0.10.${free}`]);
			expect(versions(h, read.id)).toBe(count + 1);
		});
	}

	// Two creates that have both read "nothing there": the record's unique key refuses the second, with the store's answer.
	for (const [name, held, free] of [
		["11c", 2, 3],
		["11d", 3, 2]
	]) {
		row(`row ${name}: two creates at once, the one for .${free} lands first`, async (h) => {
			await h.ready(ALPHA);
			const gate = h.hold("applyMutation", ([m]) => m?.fields?.records?.includes(`10.0.10.${held}`));
			const slow = save(h, entry("new", held), 0);
			await gate.reached;
			const fast = await save(h, entry("new", free), 0);
			gate.go();
			const late = await slow;
			expect(said(fast), `R${name}: one is saved`).toBe("applied");
			expect(said(late), `R${name}: the other is refused`).toBe("conflict");
			const stored = h.live("rrset").filter((r) => r.name === `new.${ALPHA}`);
			expect(stored.map((r) => r.records), `R${name}: the winner's value alone`).toEqual([[`10.0.10.${free}`]]);
		});
	}

	row("row 12: an unusable revision, and a number without an id, are refused before anything is read", async (h) => {
		// Settled first: the change listener reads each written record by id, a moment after the write returns.
		await h.ready(ALPHA);
		const read = find(h, "www");
		const stored = [h.live("zone"), h.live("rrset")];
		const calls = counted(h, "get", "findByFields", "versions", "applyMutation");
		for (const bad of [null, "7", 1.5, -1, Number.NaN]) {
			const out = await save(h, { ...entry("www", 2), id: read.id }, bad);
			expect(out.error, `R12: set with ${String(bad)}`).toMatchObject({ code: "invalid-request", field: "revision" });
		}
		for (const bad of [null, "7", 1.5, -1, Number.NaN, 0]) {
			const out = await drop(h, { id: read.id, type: "rrset", revision: bad });
			expect(out.error, `R12: remove with ${String(bad)}`).toMatchObject({ code: "invalid-request", field: "revision" });
		}
		for (const mutation of [entry("www", 2), zoneValue(ALPHA)]) {
			const out = await save(h, mutation, 7);
			expect(out.error, "R12: a number without an id").toMatchObject({ code: "invalid-request", field: "id" });
		}
		expect(calls.n, "R12: nothing read, nothing written").toBe(0);
		expect([h.live("zone"), h.live("rrset")]).toEqual(stored);
	});

	row("row 12b: a misspelled or misplaced revision is refused, never written unchecked", async (h) => {
		// Settled first: the change listener reads each written record by id, a moment after the write returns.
		await h.ready(ALPHA);
		const read = find(h, "www");
		const stored = [h.live("zone"), h.live("rrset")];
		const calls = counted(h, "get", "findByFields", "versions", "applyMutation");
		const change = { ...entry("www", 2), id: read.id };
		for (const [what, args, field] of [
			["revison", [change, { revison: 1 }], "revison"],
			["a number", [change, 1], "revision"],
			["a text", [change, "1"], "revision"],
			["null", [change, null], "revision"],
			["a list", [change, [1]], "revision"],
			["a revision inside the value", [{ ...change, revision: 1 }], "revision"]
		]) {
			const out = await outcome(h.act("record.set", args));
			expect(out.error, `R12b: set with ${what}`).toMatchObject({ code: "invalid-request", field });
		}
		for (const name of ["revison", "rowVersion"]) {
			const out = await drop(h, { id: read.id, type: "rrset", [name]: 1 });
			expect(out.error, `R12b: remove with ${name}`).toMatchObject({ code: "invalid-request", field: name });
		}
		expect(calls.n, "R12b: nothing read, nothing written").toBe(0);
		expect([h.live("zone"), h.live("rrset")]).toEqual(stored);
	});

	row("row 13: a version above the current one, or one the history lacks, is refused", async (h) => {
		const read = await compiledSince(h);
		const held = h.zone(ALPHA);
		const above = await save(h, { id: read.id, name: ALPHA, defaultTtl: 60 }, held.rowVersion + 5);
		expect(above.error, "R13: above the current one").toMatchObject(REFUSED);
		const gone = h.t.storage.raw.prepare("DELETE FROM store__versions WHERE record_id = ? AND row_version = ?").run(read.id, read.rowVersion);
		expect(Number(gone.changes), "R13: the version is taken out").toBe(1);
		const missing = await save(h, { id: read.id, name: ALPHA, defaultTtl: 60 }, read.rowVersion);
		expect(missing.error, "R13: not in the history").toMatchObject(REFUSED);
		expect(h.zone(ALPHA)).toEqual(held);
	});

	row("row 14: a write on the current number reads no history", async (h) => {
		await h.ready(ALPHA);
		const reads = counted(h, "versions");
		const www = find(h, "www");
		expect(said(await save(h, { ...entry("www", 2), id: www.id }, www.rowVersion))).toBe("applied");
		expect(reads.n, "R14: an entry").toBe(0);
		const zone = h.zone(ALPHA);
		expect(said(await save(h, { id: zone.id, name: ALPHA, defaultTtl: 60 }, zone.rowVersion))).toBe("applied");
		expect(reads.n, "R14: a zone").toBe(0);
		expect(said(await drop(h, { id: www.id, type: "rrset", revision: find(h, "www").rowVersion }))).toBe("tombstoned");
		expect(reads.n, "R14: a remove").toBe(0);
	});

	row("row 15: a store read that fails comes out as it is, and nothing is written", async (h) => {
		const read = await compiledSince(h);
		const www = find(h, "www");
		const stored = [h.live("zone"), h.live("rrset")];
		const failing = async (method, what, run) => {
			const off = h.t.fault("store.partition", { methods: { [`repository.${method}`]: Object.assign(new Error(`${method}: disk I/O error`), { code: "SQLITE_IOERR" }) } });
			const out = await run();
			off();
			expect(out.error, `R15: ${what}`).toMatchObject({ code: "SQLITE_IOERR" });
		};
		await failing("versions", "the history read fails", () => save(h, { id: read.id, name: ALPHA, defaultTtl: 60 }, read.rowVersion));
		await failing("findByFields", "the zone read fails", () => save(h, { id: read.id, name: ALPHA, defaultTtl: 60 }, read.rowVersion));
		await failing("get", "the entry read fails", () => save(h, { ...entry("www", 2), id: www.id }, www.rowVersion));
		await failing("get", "the read of a remove fails", () => drop(h, { id: www.id, type: "rrset", revision: www.rowVersion }));
		expect([h.live("zone"), h.live("rrset")], "R15: nothing saved, nothing removed").toEqual(stored);
	});

	row("row 16: removing what is already gone is noop, with any revision", async (h) => {
		await h.create(ALPHA);
		await h.set(entry("www", 1));
		const read = find(h, "www");
		await h.act("record.remove", [{ id: read.id }]);
		expect(said(await drop(h, { id: read.id, type: "rrset", revision: read.rowVersion })), "R16: gone already").toBe("noop");
		expect(said(await drop(h, { id: uuid(), type: "rrset", revision: 3 })), "R16: never there").toBe("noop");
	});

	row("row 16a: a save that lands between the comparison and the delete makes the remove a conflict", async (h) => {
		await h.ready(ALPHA);
		await h.addHost(ALPHA, "keep");
		const read = find(h, "www");
		const gate = h.firstDelete();
		const slow = drop(h, { id: read.id, type: "rrset", revision: read.rowVersion });
		await gate.reached;
		const fast = await save(h, { ...entry("www", 8), id: read.id });
		gate.go();
		const late = await slow;
		expect(said(fast)).toBe("applied");
		expect(late.error, "R16a: refused").toMatchObject(REFUSED);
		expect(find(h, "www")?.records, "R16a: the entry is still there").toEqual(["10.0.10.8"]);
	});
});

describe("an entry another extension owns", () => {
	it("row 17: the current revision does not let zones change or remove it", async () => {
		const req = createRequire(import.meta.url);
		const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
		const pkg = (name) => path.join(rummageDir, "packages", name);
		const machinesDir = writeMachinesStandin();
		let t;
		try {
			t = await composeTestHost({
				ext: new URL("..", import.meta.url),
				packages: [pkg("rummage-ext-store"), pkg("rummage-ext-store-driver-sqlite"), machinesDir],
				store: "sqlite",
				app: "digby",
				actions: { transactions: true, effects: true }
			});
			await t.api.zones.record.set(zoneValue("example.net."));
			const fields = { zone: "example.net.", name: "box.example.net.", type: 1, view: null, ttl: null, records: [{ address: "10.0.10.9" }], comment: null, source: "machines" };
			await t.api.machines.apply({ recordType: "rrset", op: "create", id: uuid(), fields });
			const box = async () => (await t.api.zones.get("example.net.")).rrsets.find((r) => r.name === "box.example.net.");
			const read = await box();
			expect(Number.isInteger(read.rowVersion), "R17: the row carries its version").toBe(true);
			const change = { id: read.id, zone: fields.zone, name: fields.name, type: 1, records: [{ address: "10.0.10.10" }] };
			const write = await outcome(t.api.zones.record.set(change, { revision: read.rowVersion }));
			expect(write.error, "R17: the save").toMatchObject({ code: "BAD_SOURCE" });
			const removal = await outcome(t.api.zones.record.remove({ id: read.id, type: "rrset", revision: read.rowVersion }));
			expect(removal.error, "R17: the remove").toMatchObject({ code: "BAD_SOURCE" });
			expect(await box()).toEqual(read);
		} finally {
			await t?.close();
			removeMachinesStandin(machinesDir);
		}
	}, 300_000);
});
