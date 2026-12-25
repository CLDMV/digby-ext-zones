/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-aside-saves.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#77, saving, over the composed host: the master-file import, a view removal, the editor's
 * visibility warning and the privacy switch beside a record that is set aside. A stored record becomes a refused one the
 * way a stricter rule leaves it: it is saved, then its row is rewritten in the store, past the validate leaf.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ADMIN, SOA, startHost } from "./helpers/holds-host.mjs";

const A = 1;
const NS = 2;
const CNAME = 5;
const TXT = 16;
const AAAA = 28;

let h;
beforeAll(async () => {
	h = await startHost();
}, 300_000);
afterEach(() => h?.reset());
afterAll(() => h?.t.close());

const at = (name, zone) => `${name}.${zone}`;

/** Save one rrset; returns its id. */
const save = async (zone, name, type, records, over = {}) => (await h.set({ zone, name, type, records, ...over })).record.id;

/** A primary zone with its apex NS. */
const primary = async (zone) => {
	h.ids[zone] = (await h.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 })).record.id;
	return save(zone, zone, NS, ["ns1.example.com."]);
};

const stored = (id) => {
	const found = h.t.storage.raw.prepare("SELECT data, deleted_at FROM store__records WHERE record_type = 'rrset' AND id = ?").get(id);
	return found && found.deleted_at === null ? JSON.parse(found.data) : undefined;
};

/** Rewrite a stored rrset past the validate leaf, its derived key with it. */
const rewrite = (id, patch) => {
	const next = { ...stored(id), ...patch };
	next.key = `${next.owner}|${next.type}|${JSON.stringify(next.view ?? null)}|${next.source}`;
	h.t.storage.raw.prepare("UPDATE store__records SET data = ? WHERE record_type = 'rrset' AND id = ?").run(JSON.stringify(next), id);
};

/** A record that is set aside: a TXT saved, then given a ttl below nothing. */
const badTxt = async (zone, name, over = {}) => {
	const id = await save(zone, name, TXT, ['"seed"'], over);
	rewrite(id, { ttl: -1 });
	return id;
};

/** A master file of `zone` with these record lines. */
const file = (zone, lines, { refresh = SOA.refresh } = {}) =>
	[`$ORIGIN ${zone}`, "$TTL 3600", `@ SOA ${SOA.mname} ${SOA.rname} 1 ${refresh} ${SOA.retry} ${SOA.expire} ${SOA.minimum}`, ...lines].join("\n") + "\n";
const APEX = "@ NS ns1.example.com.";

const replace = (text, zone, over = {}) => h.t.actions.act("zones.import.file", [text, { name: zone, mode: "replace", ...over }], ADMIN);
const dry = (text, zone) => replace(text, zone, { dryRun: true });
const brief = (errors) => errors.map((e) => [e.code, e.owner, e.type]);
const warned = (result, code) => result.warnings.filter((w) => w.code === code).map((w) => [w.owner, w.type]);

describe("the replace import beside a record that is set aside", () => {
	it("row 14: with a changed SOA the bad record goes, and the zone is written first", async () => {
		const zone = "soa.example.com.";
		await primary(zone);
		const bad = await badTxt(zone, at("old", zone));
		const text = file(zone, [APEX, "www A 203.0.113.9"], { refresh: 3600 });
		const report = await dry(text, zone);
		expect(report.check.errors).toEqual([]);
		expect(warned(report, "REMOVES_SET_ASIDE")).toEqual([[at("old", zone), TXT]]);
		const done = await replace(text, zone).catch((err) => err);
		expect(done).toMatchObject({ dryRun: false });
		expect(warned(done, "REMOVES_SET_ASIDE")).toEqual([[at("old", zone), TXT]]);
		expect(stored(bad)).toBeUndefined();
		expect((await h.t.api.zones.get(zone)).soa.refresh).toBe(3600);
	}, 120_000);

	it("row 15.1: beside a bad tagged record the import passes and warns SET_ASIDE", async () => {
		const zone = "tagged.example.com.";
		await primary(zone);
		await badTxt(zone, at("www", zone), { view: "lan" });
		const text = file(zone, [APEX, "www A 203.0.113.9"]);
		const report = await dry(text, zone);
		expect(report.check.ok).toBe(true);
		expect(warned(report, "SET_ASIDE")).toEqual([[at("www", zone), TXT]]);
		expect(warned(await replace(text, zone), "SET_ASIDE")).toEqual([[at("www", zone), TXT]]);
	}, 120_000);

	it("row 15.2: a bad record in the file is refused", async () => {
		const zone = "infile.example.com.";
		await primary(zone);
		const text = file(zone, [APEX, "* NS ns1.example.com."]);
		expect(brief((await dry(text, zone)).check.errors)).toEqual([["BAD_WILDCARD", at("*", zone), NS]]);
		await expect(replace(text, zone)).rejects.toMatchObject({ code: "IMPORT_REFUSED" });
	}, 120_000);

	it("row 30: with an old bad tagged record and a bad record of the file at one name, the file's is named", async () => {
		const zone = "both.example.com.";
		await primary(zone);
		await badTxt(zone, at("*", zone), { view: "lan" });
		const report = await dry(file(zone, [APEX, "* NS ns1.example.com."]), zone);
		expect(brief(report.check.errors)).toEqual([["BAD_WILDCARD", at("*", zone), NS]]);
	}, 120_000);

	it("row 31: importing the zone's own export warns for the stored record and the good one closed with it", async () => {
		const zone = "round.example.com.";
		await primary(zone);
		await save(zone, at("c", zone), A, ["203.0.113.9"]);
		const alias = await save(zone, at("c", zone), TXT, ['"seed"']);
		rewrite(alias, { type: CNAME, records: [at("www", zone)] });
		await save(zone, at("d", zone), A, ["203.0.113.10"]);
		rewrite(await save(zone, at("d", zone), A, ["203.0.113.11"], { view: "lan" }), { view: "all", ttl: -1 });
		await h.barrier();
		const text = await h.t.actions.act("zones.export.file", [zone], ADMIN);
		expect(text).toContain("; set aside:");
		const report = await dry(text, zone);
		expect(warned(report, "REMOVES_SET_ASIDE").sort((x, y) => x[0].localeCompare(y[0]))).toEqual([
			[at("c", zone), CNAME],
			[at("d", zone), A]
		]);
	}, 120_000);

	it("row 68: a bad record at the apex doesn't hide a missing apex NS", async () => {
		const zone = "nons.example.com.";
		await primary(zone);
		await badTxt(zone, zone, { view: "lan" });
		const text = file(zone, ["www A 203.0.113.9"]);
		expect((await dry(text, zone)).check.errors.map((e) => e.code)).toEqual(["APEX_NS_REQUIRED"]);
		await expect(replace(text, zone)).rejects.toMatchObject({ code: "IMPORT_REFUSED", fields: { rule: "APEX_NS_REQUIRED" } });
	}, 120_000);

	it("row 69: an unchanged record of the file that is bad is refused", async () => {
		const zone = "same.example.com.";
		rewrite(await primary(zone), { ttl: 3600 });
		const id = await save(zone, at("*", zone), TXT, ['"seed"']);
		rewrite(id, { type: NS, records: ["ns1.example.com."], ttl: 3600 });
		const report = await dry(file(zone, [APEX, "* NS ns1.example.com."]), zone);
		expect(report.plan.update).toBe(0);
		expect(brief(report.check.errors)).toEqual([["BAD_WILDCARD", at("*", zone), NS]]);
	}, 120_000);

	it("row 72: with every stored apex NS tagged, a clash the file brings with a sourced CNAME is refused", async () => {
		const zone = "clash.example.com.";
		const ns = await primary(zone);
		const alias = await save(zone, at("www", zone), CNAME, ["other.example.com."]);
		rewrite(alias, { source: "machines" });
		rewrite(ns, { view: "lan" });
		const report = await dry(file(zone, [APEX, "www A 203.0.113.9"]), zone);
		expect(brief(report.check.errors)).toEqual([["CNAME_COEXISTENCE", at("www", zone), CNAME]]);
	}, 120_000);
});

describe("a view removal's replace beside a record that is set aside", () => {
	const plan = async (zone, conflicts = []) =>
		(await h.t.api.zones.view.resolve({ view: "office", resolutions: { [zone]: { replace: "guest" } }, conflicts, dryRun: true }));
	const run = (zone) => h.t.actions.act("zones.view.resolve", [{ view: "office", resolutions: { [zone]: { replace: "guest" } } }], ADMIN);
	const refusals = (result, zone) => result.zones.find((z) => z.zone === zone).refusals.map((r) => r.code);

	it("row 67.1: a good record beside a bad one is moved", async () => {
		const zone = "move.example.com.";
		await primary(zone);
		const moved = await save(zone, at("w", zone), A, ["203.0.113.9"], { view: "office" });
		await badTxt(zone, at("w", zone));
		expect(refusals(await plan(zone), zone)).toEqual([]);
		expect((await run(zone)).status).toBe("resolved");
		expect(stored(moved).view).toBe("guest");
	}, 120_000);

	it("row 67.2: a record that a bad NS keeps from being served is not moved", async () => {
		const zone = "movebad.example.com.";
		await primary(zone);
		const moved = await save(zone, at("*", zone), A, ["203.0.113.9"], { view: "office" });
		rewrite(await save(zone, at("*", zone), TXT, ['"seed"']), { type: NS, records: ["ns1.example.com."] });
		expect(refusals(await plan(zone), zone)).toEqual(["BAD_WILDCARD"]);
		await expect(run(zone)).rejects.toMatchObject({ code: "BAD_WILDCARD" });
		expect(stored(moved).view).toBe("office");
	}, 120_000);

	it("row 67.3: an overwrite is refused where the staying record is bad too", async () => {
		const zone = "over.example.com.";
		await primary(zone);
		await badTxt(zone, at("w", zone), { view: "office" });
		await badTxt(zone, at("w", zone), { view: "guest" });
		const { conflicts } = (await plan(zone)).zones.find((z) => z.zone === zone);
		expect(conflicts).toHaveLength(1);
		const result = await plan(zone, [{ ...conflicts[0], choice: "overwrite" }]);
		expect(refusals(result, zone)).toEqual(["BAD_TTL"]);
	}, 120_000);

	it("row 67.4: a record whose value can't be read is not moved", async () => {
		const zone = "odd.example.com.";
		await primary(zone);
		const moved = await save(zone, at("w", zone), A, ["203.0.113.9"], { view: "office" });
		rewrite(moved, { records: ["not-an-address"] });
		expect(refusals(await plan(zone), zone)).toEqual(["BAD_RECORD"]);
		expect(stored(moved).view).toBe("office");
	}, 120_000);
});

describe("the editor's visibility warning beside a record that is set aside", () => {
	const ask = (zone, op, rrset) => h.t.api.zones.visibility({ zone, change: { op, rrset: { zone, ...rrset } } });

	it("row 66: it answers before and after, and a bad draft is refused with its code", async () => {
		const zone = "warn.example.com.";
		await primary(zone);
		const www = await save(zone, at("www", zone), A, ["203.0.113.9"]);
		await save(zone, at("lan", zone), A, ["10.0.10.5"]);
		await badTxt(zone, at("old", zone));
		const answer = await ask(zone, "delete", { id: www, name: at("www", zone), type: A });
		expect([answer.before.effective, answer.after.effective]).toEqual(["all", "private"]);
		await expect(ask(zone, "set", { name: at("www", zone), type: CNAME, records: ["other.example.com."] })).rejects.toMatchObject({
			code: "CNAME_COEXISTENCE"
		});
	}, 120_000);

	/** A good CNAME that hides a refused one with two targets, written by another extension. */
	const covered = async (zone) => {
		await primary(zone);
		const under = await save(zone, at("c", zone), TXT, ['"seed"']);
		rewrite(under, { type: CNAME, source: "machines", records: ["one.example.com.", "two.example.com."] });
		return save(zone, at("c", zone), CNAME, ["other.example.com."]);
	};

	it("row 77: a draft that renames a record is refused for what stays at the old name", async () => {
		const zone = "leave.example.com.";
		const id = await covered(zone);
		await expect(ask(zone, "set", { id, name: at("d", zone), type: CNAME, records: ["other.example.com."] })).rejects.toMatchObject({
			code: "CNAME_MULTIPLE"
		});
	}, 120_000);

	it("row 78: a delete is refused for what stays behind", async () => {
		const zone = "gone.example.com.";
		const id = await covered(zone);
		await expect(ask(zone, "delete", { id, name: at("c", zone), type: CNAME })).rejects.toMatchObject({ code: "CNAME_MULTIPLE" });
	}, 120_000);

	it("row 76: a disabled zone where nobody can say is answered private", async () => {
		const zone = "off.example.com.";
		await primary(zone);
		const odd = await save(zone, at("odd", zone), A, ["10.0.10.9"]);
		await h.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600, disabled: true });
		rewrite(odd, { records: ["not-an-address"] });
		const answer = await ask(zone, "set", { name: at("note", zone), type: TXT, records: ['"x"'] });
		expect(answer.before).toEqual({ effective: "private", reason: "AUTO_UNKNOWN" });
		expect(answer.after).toEqual({ effective: "private", reason: "AUTO_UNKNOWN" });
	}, 120_000);
});

describe("the privacy switch beside a record that is set aside", () => {
	/** Run one save with the passes held, and say whether it left a hold; then wait until nothing is held. */
	const holds = async (zone, write) => {
		const queue = h.holdQueue();
		await write();
		const open = h.opens(zone).length > 0;
		queue();
		await h.untilEnded(zone);
		return open;
	};
	const address = (zone, name, value) => () => h.set({ zone, name: at(name, zone), type: A, records: [value] });
	const removal = (id) => () => h.t.actions.act("zones.record.remove", [{ id, type: "rrset" }], ADMIN);
	/** A record whose address can't be read, at `name`. */
	const unreadable = async (zone, name, patch = {}) => {
		const id = await save(zone, at(name, zone), AAAA, ["2001:db8::1"]);
		rewrite(id, { records: ["not-an-address"], ...patch });
		return id;
	};

	it("row 22.1: adding a private address holds nothing", async () => {
		const zone = "h22a.example.com.";
		await h.makeZone(zone);
		await badTxt(zone, at("www", zone));
		await badTxt(zone, at("lan", zone));
		expect(await holds(zone, address(zone, "more", "10.0.10.7"))).toBe(false);
	}, 180_000);

	it("row 22.2: removing one of two public addresses holds nothing", async () => {
		const zone = "h22b.example.com.";
		await h.makeZone(zone, { extra: [["two", "203.0.113.10"]] });
		await badTxt(zone, at("www", zone));
		expect(await holds(zone, removal(h.ids[at("two", zone)]))).toBe(false);
	}, 180_000);

	it("row 35.1: with no public address known, a private save at another name holds", async () => {
		const zone = "h35a.example.com.";
		await primary(zone);
		await h.untilEnded(zone);
		await unreadable(zone, "odd");
		expect(await holds(zone, address(zone, "more", "10.0.10.7"))).toBe(true);
	}, 180_000);

	it("row 35.2: removing the public address and leaving only an unreadable one holds", async () => {
		const zone = "h35b.example.com.";
		await primary(zone);
		const www = await save(zone, at("www", zone), A, ["203.0.113.9"]);
		await h.untilEnded(zone);
		await unreadable(zone, "odd");
		expect(await holds(zone, removal(www))).toBe(true);
	}, 180_000);

	it("row 35.3: with a public address known, unreadable ones hold nothing", async () => {
		const zone = "h35c.example.com.";
		await h.makeZone(zone);
		await unreadable(zone, "www", { ttl: -1 });
		await unreadable(zone, "lan", { ttl: -1 });
		expect(await holds(zone, address(zone, "more", "10.0.10.7"))).toBe(false);
	}, 180_000);

	it("row 60: a save at the bad record's own name holds each time", async () => {
		const zone = "h60.example.com.";
		await h.makeZone(zone);
		await badTxt(zone, at("x", zone));
		expect(await holds(zone, address(zone, "x", "10.0.10.7"))).toBe(true);
		expect(await holds(zone, address(zone, "x", "10.0.10.8"))).toBe(true);
	}, 180_000);

	it("row 75: a private address at a name that can't be read doesn't stop a save that reads the whole zone", async () => {
		const zone = "h75.example.com.";
		await primary(zone);
		const odd = await save(zone, at("odd", zone), A, ["10.0.10.9"]);
		await h.untilEnded(zone);
		const name = `a..b.${zone}`;
		rewrite(odd, { name, owner: `${zone}|${name}` });
		let outcome;
		await holds(zone, async () => (outcome = await save(zone, at("more", zone), A, ["10.0.10.7"]).catch((err) => err)));
		// The record's id, not the error of a save that failed.
		expect(outcome).toBeTypeOf("string");
	}, 180_000);
});
