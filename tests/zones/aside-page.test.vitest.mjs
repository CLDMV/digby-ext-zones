/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/aside-page.test.vitest.mjs
 *	@Date: 2026-12-24T00:00:00-08:00 (1798099200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-24T00:00:00-08:00 (1798099200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77, slice 2b, what needs no composed app: the page's texts and what it decides
 * (src/view/zones/page.mjs), the announcement (src/lib/aside-announce.mjs), the job body and the published files.
 */

import "../helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { createAsideAnnounce } from "../../src/lib/aside-announce.mjs";
import { asideStatus, clearAside, setFailing, writeAside } from "../../src/lib/aside-state.mjs";
import { clearSnapshots } from "../../src/lib/state.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";
import { changedJob } from "../../src/api/zones/zones.mjs";
import { also, card, headline } from "../../src/view/zones/page.mjs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
/** The bundle is one object literal under its header comment. */
const texts = () => new Function(`return (${read("i18n/en-us.jsonv")}\n)`)().zones.aside;
/** The translator the page gets, without the plural rules: the key's text, or `undefined` when there is none. */
const lookup = (key) => key.split(".").reduce((at, part) => at?.[part], texts());

const row = (over) => ({ id: "r1", zone: "example.com.", disabled: false, held: false, owner: "www.example.com.", type: "A", view: null, source: "manual", code: "BAD_TTL", field: null, message: "m", where: ["all"], apex: false, ...over });
const state = (over) => ({ id: "aside", ready: true, failing: false, unchecked: [], held: [], rows: [], ...over });
const online = { stale: false, offline: false };

describe("the texts", () => {
	it("row P12: every rule that sets a record aside has a sentence of its own", () => {
		const codes = ["BAD_OWNER", "BAD_WILDCARD", "BAD_VIEW", "BAD_TTL", "BAD_SOURCE", "BAD_RECORD", "CNAME_AT_APEX", "CNAME_COEXISTENCE", "CNAME_MULTIPLE"];
		for (const name of codes) {
			const code = ZoneErrorCode[name];
			const sentence = texts().reason[code];
			expect(typeof sentence, `P12 a sentence for ${name}`).toBe("string");
			expect(card(row({ code }), lookup).title, `P12 the title for ${name}`).toBe(sentence);
		}
		const wildcard = card(row({ code: "BAD_WILDCARD", field: "type" }), lookup).title;
		expect(wildcard, "P12 a name server at a wildcard").toBe("A name with * can't be handed to other name servers. Name the subdomain itself.");
		expect(wildcard).not.toBe(texts().reason.BAD_WILDCARD);
		expect(card(row({ code: "SOMETHING_NEW" }), (key, params) => `${key} ${params?.code ?? ""}`).title).toBe("reason.other SOMETHING_NEW");
	});

	it("row T1: the text on top is the first that fits", () => {
		const offline = { stale: true, offline: true };
		const cases = [
			[undefined, online, "loading"],
			[null, online, "unread"],
			[state({ ready: false, failing: true }), online, "notready.failing"],
			[state({ ready: false }), online, "notready.checking"],
			[state(), online, "none.sure"],
			[state(), { stale: true, offline: false }, "none.known"],
			[state(), { stale: false, offline: true }, "none.known"],
			[state(), offline, "none.known"],
			[state({ failing: true }), online, "none.known"],
			[state({ unchecked: ["example.com."] }), online, "none.known"],
			[state({ rows: [row()] }), online, "some.broken"],
			[state({ rows: [row({ where: [] }), row({ disabled: true })] }), online, "some.quiet"],
			[state({ held: ["example.com."], rows: [row({ where: [], held: true })] }), online, "some.held"],
			[state({ held: ["example.com."], rows: [row({ held: true })] }), online, "some.broken"]
		];
		expect(cases.map(([value, link]) => headline(value, link).key), "T1 the text on top").toEqual(cases.map(([, , key]) => key));
		expect(headline(state({ rows: [row(), row({ where: [] })] }), online).params).toEqual({ count: 1 });
		expect(headline(state({ rows: [row({ where: [] }), row({ where: [] })] }), online).params).toEqual({ count: 2 });
	});

	it("row T2: the lines under it, in their order", () => {
		const keys = (value, link) => Object.values(also(value, link, (key) => key)).map((line) => line?.key ?? null);
		const trouble = { held: ["h.example.com."], failing: true, unchecked: ["a.example.com.", "b.example.com.", "c.example.com.", "d.example.com.", "e.example.com."] };
		expect(keys(state(trouble), { stale: true, offline: true })).toEqual(["stale.offline", "held", "failing", "unchecked"]);
		expect(keys(state(), { stale: true, offline: false })).toEqual(["stale.online", null, null, null]);
		expect(keys(state({ ready: false, ...trouble }), { stale: true, offline: true })).toEqual(["stale.offline", null, null, null]);
		expect(keys(state({ ready: false }), { stale: true, offline: false })).toEqual([null, null, null, null]);
		expect(keys(null, { stale: false, offline: true })).toEqual([null, null, null, null]);
		const named = also(state(trouble), online, (key, params) => `${params.names} +${params.rest}`).unchecked.params;
		expect(named).toEqual({ count: 5, names: "a.example.com, b.example.com, c.example.com +2" });
	});

	it("row N10: the texts are published with the package", () => {
		expect(JSON.parse(read("package.json")).files, "N10 files").toContain("i18n/");
	});
});

describe("the version", () => {
	it("row V1: it goes up once for each thing the page shows, when only that changes, and not when nothing does", () => {
		clearAside();
		const zone = (over) => ({ name: "v1.example.com.", id: "z1", disabled: false, held: false, rows: [{ id: "r1", owner: "t.v1.example.com.", type: 16, view: null, source: "manual", code: "BAD_TTL", field: null, message: "m", where: ["all"] }], ...over });
		const write = (zones) => writeAside({ zones, gone: { only: new Set(), stored: new Set() }, ready: true, served: true }, () => {});
		const up = (change) => {
			const before = asideStatus().version;
			change();
			return asideStatus().version - before;
		};
		const counted = {
			ready: up(() => write([])),
			failing: up(() => setFailing()),
			"no longer failing": up(() => write([])),
			rows: up(() => write([zone()])),
			nothing: up(() => write([zone()])),
			"switched off": up(() => write([zone({ disabled: true })])),
			"switched on": up(() => write([zone()])),
			held: up(() => write([zone({ held: true })])),
			unchecked: up(() => write([zone({ rows: null })]))
		};
		clearAside();
		expect(counted, "V1 what the version counts").toEqual({ ready: 1, failing: 1, "no longer failing": 1, rows: 1, nothing: 0, "switched off": 1, "switched on": 1, held: 1, unchecked: 1 });
	});
});

/** An announcement under way, ended by the row. */
function announcer({ version = () => 1 } = {}) {
	const sent = [];
	const clock = { t: 1000 };
	const hooks = [];
	const log = [];
	const action = { open: false };
	const made = createAsideAnnounce({
		announce: () => {
			const call = Promise.withResolvers();
			sent.push(call);
			return call.promise;
		},
		afterCommit: (fn) => (action.open ? (hooks.push(fn), true) : false),
		version,
		now: () => clock.t,
		log: (line) => log.push(line)
	});
	/** Every microtask that is due has run. */
	const settled = () => new Promise((resolve) => setImmediate(resolve));
	return { made, sent, clock, hooks, log, action, settled };
}

describe("the announcement", () => {
	it("row N11: a call that throws doesn't reach the job, and is made again after 5 s", async () => {
		let calls = 0;
		const clock = { t: 1000 };
		const made = createAsideAnnounce({
			announce: () => {
				calls++;
				if (calls === 1) throw new Error("no bus");
			},
			version: () => 1,
			now: () => clock.t,
			log: () => {}
		});
		expect(() => made.run(), "N11 a throwing announcement").not.toThrow();
		await new Promise((resolve) => setImmediate(resolve));
		made.run();
		expect(calls, "N11 not before 5 s").toBe(1);
		clock.t += 5000;
		made.run();
		await new Promise((resolve) => setImmediate(resolve));
		expect(calls, "N11 sent again after 5 s").toBe(2);
	});

	it("row N11: a call that rejects is logged and made again after 5 s; one that succeeded is not", async () => {
		const a = announcer();
		a.made.run();
		await a.settled();
		a.made.run();
		expect(a.sent.length, "N11 no second call while one is under way").toBe(1);
		a.sent[0].reject(new Error("refused"));
		await a.settled();
		expect(a.log.length, "N11 logged").toBe(1);
		a.clock.t += 5000;
		a.made.run();
		await a.settled();
		expect(a.sent.length, "N11 sent again after the rejection").toBe(2);
		a.sent[1].resolve();
		await a.settled();
		a.made.run();
		await a.settled();
		expect(a.sent.length, "N11 not sent again once it succeeded").toBe(2);
	});

	it("row Q2: the job's action ends before the call is answered: sent again only after a rollback", async () => {
		const sends = async (end) => {
			const a = announcer();
			a.action.open = true;
			a.made.run();
			await a.settled();
			a.action.open = false;
			if (end === "commit") for (const fn of a.hooks) fn();
			a.sent[0].resolve();
			await a.settled();
			a.made.run();
			await a.settled();
			return a.sent.length;
		};
		expect([await sends("commit"), await sends("rollback")], "Q2 calls after a commit and after a rollback").toEqual([1, 2]);
	});

	it("row Q2: a stopped announcer sends nothing", async () => {
		const a = announcer();
		a.made.stop();
		a.made.run();
		await a.settled();
		expect(a.sent.length).toBe(0);
	});

	it("row J1: the job's body runs the announcement after the push, and answers the tick's own promise", () => {
		const order = [];
		const pass = Promise.resolve("the pass");
		const answer = changedJob({
			holds: { expire: () => order.push("expire") },
			tick: { tick: () => (order.push("tick"), pass) },
			push: { run: () => order.push("push") },
			announce: { run: () => order.push("announce") }
		});
		expect(answer).toBe(pass);
		expect(order, "J1 order").toEqual(["expire", "tick", "push", "announce"]);
	});
});

describe("a pass rolled back with its action", () => {
	beforeEach(() => {
		clearSnapshots();
		clearAside();
	});

	it("row N8: announces no list, and the state stays not ready", async () => {
		const zone = { id: "z1", rowVersion: 1, name: "n8.example.com.", kind: "primary", soa: { mname: "ns1.example.com.", rname: "host.example.com.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600, disabled: false };
		const rrset = { rowVersion: 1, zone: zone.name, view: null, comment: null, source: "manual" };
		const rrsets = [
			{ ...rrset, id: "r1", name: zone.name, type: 2, ttl: null, records: ["ns1.example.com."] },
			{ ...rrset, id: "r2", name: `t.${zone.name}`, type: 16, ttl: -1, records: ['"text"'] }
		];
		let calls = 0;
		const announce = createAsideAnnounce({ announce: () => void calls++, log: () => {} });
		const settled = () => new Promise((resolve) => setImmediate(resolve));
		announce.run();
		await settled();
		expect(calls, "the first announcement after start").toBe(1);
		// The action takes the callback and is rolled back: it never runs it.
		await compileAll({
			query: async (type) => structuredClone(type === "zone" ? [zone] : rrsets),
			find: async (type) => structuredClone(type === "zone" ? [zone] : rrsets),
			apply: async () => ({ status: "applied" }),
			options: { now: new Date(Date.UTC(2026, 11, 22)) },
			log: () => {},
			afterCommit: () => true
		});
		announce.run();
		await settled();
		expect([asideStatus().ready, calls], "N8 ready and announcements after the rolled-back pass").toEqual([false, 1]);
	});
});
