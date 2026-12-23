/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/push.test.vitest.mjs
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
 * @fileoverview The push (CLDMV/digby#13, section 4.6; rows 9.1-9.5, 9.8-9.10, 9.14, clause 7): `createPush` over the real
 * lib state, the real compile pass and the one queue they share, with a recording stand-in for the server's leaf. Every wait
 * is on a job in the queue or on a gate the test holds; nothing sleeps.
 */

import "../helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { compileAll, enqueue } from "../../src/lib/compile-run.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { buildContainer, createPush } from "../../src/lib/push.mjs";
import { clearSnapshots } from "../../src/lib/state.mjs";

const T = new Date(Date.UTC(2026, 11, 1));
const soa = (name) => ({
	mname: `ns1.${name}`,
	rname: `host.${name}`,
	serial: 5,
	refresh: 7200,
	retry: 900,
	expire: 1209600,
	minimum: 3600
});
const zone = (id, name) => ({ id, rowVersion: 1, name, kind: "primary", soa: soa(name), defaultTtl: 3600, disabled: false });
const ns = (id, name) => ({
	id,
	rowVersion: 1,
	zone: name,
	name,
	type: TYPE.NS,
	view: null,
	ttl: null,
	records: [{ target: `ns1.${name}` }],
	comment: null,
	source: "manual"
});

function store(zones, rrsets, hold = {}) {
	const s = {
		zones,
		rrsets,
		ranges: [],
		query: async (type) => (type === "zone" ? s.zones : s.rrsets).map((row) => ({ ...row })),
		apply: async (mutation) => {
			await hold[mutation.id];
			const row = s.zones.find((z) => z.id === mutation.id);
			if (row && mutation.fields) Object.assign(row, mutation.fields);
			return { status: "applied", record: null };
		}
	};
	return s;
}
const pass = (s, extra = {}) =>
	compileAll({ query: s.query, apply: s.apply, options: { now: T }, log: () => {}, readSetting: async () => s.ranges, ...extra });
const gate = () => {
	let open;
	const promise = new Promise((resolve) => (open = resolve));
	return { promise, open };
};
/** Wait until every job queued so far has run. */
const settled = () => enqueue(() => {});

/** A push with a recording stand-in for the server, a clock the test moves and the lib state's own counters. */
function harness(over = {}) {
	const h = { sent: [], clock: 0, lines: [], refuse: 0 };
	h.push = createPush({
		push: async (container) => {
			h.sent.push(container);
			if (h.refuse > 0) {
				h.refuse--;
				throw new Error("refused");
			}
			return { ok: true };
		},
		container: () => buildContainer({ activation: "act", version: h.sent.length + 1 }),
		enqueue,
		now: () => h.clock,
		log: (line) => h.lines.push(line),
		...over
	});
	return h;
}

beforeEach(() => clearSnapshots());

describe("what goes out and when (rows 9.1-9.5)", () => {
	it("9.1 boot with stored zones: one push, all of them", async () => {
		const s = store([zone("z1", "example.com."), zone("z2", "example.net.")], [ns("r1", "example.com."), ns("r2", "example.net.")]);
		const h = harness();
		await pass(s);
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(1);
		expect(Object.keys(h.sent[0].zones)).toEqual(["example.com.", "example.net."]);
		expect(Object.isFrozen(h.sent[0])).toBe(true);
	});

	it("9.3 nothing changed: no push, however often it is asked", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const h = harness();
		await pass(s);
		h.push.run();
		await settled();
		h.push.run();
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(1);
	});

	it("9.2 a record change, a zone removed and a recompile each make a push", async () => {
		const s = store([zone("z1", "example.com."), zone("z2", "example.net.")], [ns("r1", "example.com."), ns("r2", "example.net.")]);
		const h = harness();
		await pass(s);
		h.push.run();
		await settled();
		s.rrsets.push({ ...ns("r3", "example.com."), name: "www.example.com.", type: TYPE.CNAME, records: [{ target: "example.com." }] });
		await pass(s, { zones: ["example.com."] });
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(2);
		s.zones.pop();
		await pass(s);
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(3);
		expect(Object.keys(h.sent[2].zones)).toEqual(["example.com."]);
		await pass(s);
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(4);
	});

	it("9.5 only privateRanges changes: a push, although no serial moved", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const h = harness();
		await pass(s);
		h.push.run();
		await settled();
		const serial = h.sent[0].zones["example.com."].serial;
		s.ranges = ["10.0.10.0/24"];
		await pass(s);
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(2);
		expect(h.sent[1].zones["example.com."].serial).toBe(serial);
	});

	it("9.4 a refused push is sent again after 5 s, with the current set", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const h = harness();
		h.refuse = 1;
		await pass(s);
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(1);
		expect(h.lines).toHaveLength(1);
		h.clock = 4999;
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(1);
		s.zones.push(zone("z2", "example.net."));
		s.rrsets.push(ns("r2", "example.net."));
		await pass(s);
		h.clock = 5000;
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(2);
		expect(Object.keys(h.sent[1].zones)).toEqual(["example.com.", "example.net."]);
	});

	it("an accepted push ends the backoff: a clock set back afterwards doesn't hold the next push", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const h = harness();
		h.refuse = 1;
		h.clock = 1000;
		await pass(s);
		h.push.run();
		await settled(); // refused: held back until 6000
		h.clock = 6000;
		h.push.run();
		await settled(); // accepted
		expect(h.sent).toHaveLength(2);
		s.zones.push(zone("z2", "example.net."));
		s.rrsets.push(ns("r2", "example.net."));
		await pass(s);
		h.clock = 10; // a clock that was set back
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(3);
	});

	it("a log sink that throws doesn't leave a rejected job behind: the default sink is the guarded one", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const warn = console.warn;
		console.warn = () => {
			throw new Error("the console is closed");
		};
		try {
			const jobs = [];
			const h = harness({
				log: undefined,
				enqueue: (job) => {
					const queued = enqueue(job);
					jobs.push(queued);
					return queued;
				}
			});
			h.refuse = 1;
			await pass(s);
			h.push.run();
			await settled();
			expect(h.sent).toHaveLength(1);
			expect((await Promise.allSettled(jobs)).map((result) => result.status)).toEqual(["fulfilled"]);
		} finally {
			console.warn = warn;
		}
	});

	it("a push whose container can't be made is logged and retried like a refused one", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		let broken = true;
		const h = harness({
			container: () => {
				if (broken) throw new Error("no container");
				return buildContainer({ activation: "act", version: 1 });
			}
		});
		await pass(s);
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(0);
		expect(h.lines).toHaveLength(1);
		broken = false;
		h.clock = 5000;
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(1);
	});
});

describe("never half a set (rows 9.8-9.10, 9.14)", () => {
	it("9.8 two zones, the store held after the first, the job fired three times: no push; released: one push with both", async () => {
		const g = gate();
		const s = store([zone("z1", "example.com."), zone("z2", "example.net.")], [ns("r1", "example.com."), ns("r2", "example.net.")], {
			z2: g.promise
		});
		const h = harness();
		const running = pass(s);
		for (let i = 0; i < 3; i++) {
			h.push.run();
			await Promise.resolve();
		}
		expect(h.sent).toHaveLength(0);
		g.open();
		await running;
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(1);
		expect(Object.keys(h.sent[0].zones)).toEqual(["example.com.", "example.net."]);
	});

	it("9.9 a pass held half way through a changed set: no push during it, one after, all new", async () => {
		const s = store([zone("z1", "example.com."), zone("z2", "example.net.")], [ns("r1", "example.com."), ns("r2", "example.net.")]);
		const h = harness();
		await pass(s);
		h.push.run();
		await settled();
		const g = gate();
		const held = store(s.zones, s.rrsets, { z2: g.promise });
		held.rrsets.push({ ...ns("r3", "example.com."), name: "www.example.com.", type: TYPE.CNAME, records: [{ target: "example.com." }] });
		held.rrsets.push({ ...ns("r4", "example.net."), name: "www.example.net.", type: TYPE.CNAME, records: [{ target: "example.net." }] });
		const running = pass(held);
		h.push.run();
		await Promise.resolve();
		expect(h.sent).toHaveLength(1);
		g.open();
		await running;
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(2);
		expect(Object.keys(h.sent[1].zones["example.net."].variants.all.nodes)).toContain("www.example.net.");
		expect(Object.keys(h.sent[1].zones["example.com."].variants.all.nodes)).toContain("www.example.com.");
	});

	it("9.10 a push held, then a pass: the pass starts after the push settles", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const g = gate();
		const order = [];
		const h = harness({
			push: async () => {
				order.push("push start");
				await g.promise;
				order.push("push end");
			}
		});
		await pass(s);
		h.push.run();
		// "pass start" is the pass's first read of the store, so it marks when the pass really begins to run (a log line would
		// also be written mid-pass, which says nothing about where the pass began).
		let begun = false;
		const next = pass(s, {
			query: async (type) => {
				if (!begun) {
					begun = true;
					order.push("pass start");
				}
				return s.query(type);
			}
		}).then(() => order.push("pass done"));
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(order).toEqual(["push start"]);
		g.open();
		await next;
		expect(order).toEqual(["push start", "push end", "pass start", "pass done"]);
	});

	it("9.14 a push queued behind a pass when zones is switched off never goes out (clause 7)", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const h = harness();
		await pass(s);
		const g = gate();
		void enqueue(() => g.promise);
		h.push.run();
		h.push.stop();
		g.open();
		await settled();
		expect(h.sent).toHaveLength(0);
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(0);
	});

	it("9.14 nothing goes out until the activation's own full pass has ended, and run() adds one job at most", async () => {
		const s = store([zone("z1", "example.com.")], [ns("r1", "example.com.")]);
		const old = harness();
		await pass(s);
		old.push.stop();
		clearSnapshots();
		const h = harness();
		h.push.run();
		await settled();
		expect(h.sent).toHaveLength(0);
		await pass(s);
		const g = gate();
		void enqueue(() => g.promise);
		for (let i = 0; i < 5; i++) h.push.run();
		g.open();
		await settled();
		expect(h.sent).toHaveLength(1);
	});
});
