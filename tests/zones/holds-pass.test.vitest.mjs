/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/holds-pass.test.vitest.mjs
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
 * @fileoverview Where a hold ends (CLDMV/digby#13, section 4.7, steps 3 to 8; rows 9.24, 9.25, 9.30, 9.31, 9.38 and the brief's
 * points 4 and 5): the settle rules of the compile pass over an in-memory store and the lib state's holds, the `settled` numbers
 * of the push, and the due-now pass of the tick. A hold ends at its zone's own turn and nowhere else.
 */

import "../helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { compileAll, enqueue, isConflict } from "../../src/lib/compile-run.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { compileTick } from "../../src/api/zones/zones.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import { createHolds } from "../../src/lib/holds.mjs";
import { buildContainer, createPush } from "../../src/lib/push.mjs";
import {
	clearSnapshots,
	commitHold,
	failures,
	heldNow,
	holdsKept,
	older,
	placeHold,
	settleHolds,
	settledHolds,
	snapshotOf
} from "../../src/lib/state.mjs";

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
const zone = (id, name, over = {}) => ({
	id,
	rowVersion: 1,
	name,
	kind: "primary",
	soa: soa(name),
	defaultTtl: 3600,
	disabled: false,
	...over
});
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

/** An in-memory store. `broken` holds the ids whose write throws; `holdId` the id whose write waits for `gate`; `failSecondZoneRead` the second zone-list read of a pass. */
function store(zones, rrsets) {
	const s = {
		zones,
		rrsets,
		broken: new Set(),
		zoneReads: 0,
		failSecondZoneRead: false,
		query: async (type) => {
			if (type === "zone" && ++s.zoneReads === 2 && s.failSecondZoneRead)
				throw s.failSecondZoneRead === true ? new Error("the store is down") : s.failSecondZoneRead;
			return (type === "zone" ? s.zones : s.rrsets).map((row) => ({ ...row }));
		},
		apply: async (mutation) => {
			if (s.holdId === mutation.id) {
				s.reached?.();
				await s.gate;
			}
			if (s.broken.has(mutation.id)) throw new Error("the store is down");
			if (s.conflicts?.has(mutation.id)) {
				const conflict = Object.assign(new Error("the action read data that changed before its first write; it restarts"), {
					code: "action-conflict"
				});
				// What the driver does with the gate's refusals after the first conflict: wraps them, the original is the `cause`.
				if (s.wrapped?.has(mutation.id)) throw Object.assign(new Error("Failed query: update zone"), { cause: conflict });
				throw conflict;
			}
			const row = s.zones.find((z) => z.id === mutation.id);
			if (row && mutation.fields) Object.assign(row, mutation.fields);
			return { status: "applied", record: null };
		}
	};
	return s;
}
const pass = (s, extra = {}) =>
	compileAll({ query: s.query, apply: s.apply, options: { now: T }, log: () => {}, readSetting: async () => [], ...extra });
/** A committed hold on a zone, the way the commit callback leaves it. */
const hold = (number, name, everyone = false) => {
	placeHold({ number, zone: foldKey(name), everyone, since: 0 });
	commitHold(number);
};
const Z = "example.com.";
const good = () => store([zone("z1", Z)], [ns("n1", Z)]);

beforeEach(() => clearSnapshots());

describe("the compile pass ends a hold at its zone's own turn (section 4.7, step 7)", () => {
	it("a zone that compiled ends its hold", async () => {
		const s = good();
		hold(1, Z);
		await pass(s);
		expect(heldNow()).toEqual([]);
		expect(settledHolds()).toEqual([1]);
	});

	it("a zone that is not on the pass's list keeps its hold, whatever the pass read", async () => {
		const s = store([zone("z1", Z), zone("z2", "example.net.")], [ns("n1", Z), ns("n2", "example.net.")]);
		hold(1, Z);
		await pass(s, { zones: ["example.net."] });
		expect(heldNow()).toEqual([{ number: 1, zone: foldKey(Z) }]);
	});

	it("a hold committed after the pass started is not settled by it", async () => {
		const s = good();
		let go;
		s.gate = new Promise((resolve) => (go = resolve));
		s.holdId = "z1";
		const reached = new Promise((resolve) => (s.reached = resolve));
		const running = pass(s);
		await reached;
		hold(1, Z);
		go();
		await running;
		expect(heldNow()).toEqual([{ number: 1, zone: foldKey(Z) }]);
		expect(settledHolds()).toEqual([]);
		await pass(s);
		expect(settledHolds()).toEqual([1]);
	});

	it("a fault in the zone (its serial write fails) keeps the hold; the next good pass ends it", async () => {
		const s = good();
		s.broken.add("z1");
		hold(1, Z);
		await pass(s);
		expect(heldNow()).toHaveLength(1);
		s.broken.clear();
		await pass(s);
		expect(heldNow()).toEqual([]);
	});

	it("a changed view list with a fault in the pass: the hold stays (S9a does nothing there, the hold carries it)", async () => {
		const fwd = zone("f1", "fwd.example.com.", { kind: "forward", soa: undefined, forward: { to: ["203.0.113.53"], views: ["lan"] } });
		const s = store([fwd], []);
		await pass(s);
		fwd.forward = { to: ["203.0.113.53"], views: ["guest"] };
		s.broken.add("f1");
		hold(1, "fwd.example.com.", true);
		await pass(s);
		expect(heldNow()).toHaveLength(1);
		s.broken.clear();
		await pass(s);
		expect(heldNow()).toEqual([]);
	});

	it("a zone refused by the compiler is marked failed: that is its turn, and the hold ends", async () => {
		const s = store([zone("z1", Z)], []);
		hold(1, Z);
		await pass(s);
		expect(heldNow()).toEqual([]);
	});

	it("a zone deleted and created again (a new id) with a store error in the pass keeps its hold", async () => {
		const s = good();
		await pass(s);
		s.zones[0] = zone("z9", Z);
		s.broken.add("z9");
		hold(1, Z, true);
		await pass(s);
		expect(heldNow()).toHaveLength(1);
		s.broken.clear();
		await pass(s);
		expect(heldNow()).toEqual([]);
	});

	it("a zone that is no longer stored ends its hold once the second zone read has said so", async () => {
		const s = good();
		await pass(s);
		s.zones.length = 0;
		hold(1, Z);
		await pass(s);
		expect(heldNow()).toEqual([]);
	});

	it("digby#84: when the second zone read fails the zone is marked faulty and the hold stays", async () => {
		const s = good();
		await pass(s);
		s.zones.length = 0;
		s.zoneReads = 0;
		s.failSecondZoneRead = true;
		hold(1, Z);
		await pass(s).then(
			() => undefined,
			() => undefined
		);
		expect(heldNow()).toHaveLength(1);
	});

	it("a zone that is not stored and not on the pass's list keeps its hold: the pass does not speak for it", async () => {
		const s = store([zone("z2", "example.net.")], [ns("n2", "example.net.")]);
		hold(1, Z);
		await pass(s, { zones: ["example.net."] });
		expect(heldNow()).toEqual([{ number: 1, zone: foldKey(Z) }]);
		await pass(s);
		expect(heldNow()).toEqual([]);
	});

	it("a zone never compiled, with no rrsets, and no longer stored: the hold stays while the second zone read fails", async () => {
		const s = store([], []);
		s.failSecondZoneRead = true;
		hold(1, Z);
		await pass(s).then(
			() => undefined,
			() => undefined
		);
		expect(heldNow()).toHaveLength(1);
	});

	it("DUE pass: the second zone read refused after a conflict (wrapped) is a conflict: no line, the hold stays; the ordinary pass logs it as on dev", async () => {
		const wrapped = () =>
			Object.assign(new Error("Failed query: select"), {
				cause: Object.assign(new Error("the action read data that changed before its first write; it restarts"), {
					code: "action-conflict"
				})
			});
		for (const due of [true, false]) {
			clearSnapshots();
			const s = store([], []);
			s.failSecondZoneRead = wrapped();
			hold(1, Z);
			const lines = [];
			const results = await pass(s, { due, log: (line) => lines.push(line) });
			expect(results).toEqual([expect.objectContaining({ ok: false, fault: true })]);
			expect(isConflict(results[0].error)).toBe(true);
			expect(lines.filter((line) => /could not read the zone list again/.test(line))).toHaveLength(due ? 0 : 1);
			expect(heldNow()).toHaveLength(1);
		}
	});

	it("DUE pass: a conflict restart at the zone's write is no fault: reported as a conflict, no line, no marks, the hold stays", async () => {
		const s = good();
		s.conflicts = new Set(["z1"]);
		hold(1, Z);
		const lines = [];
		const results = await pass(s, { due: true, log: (line) => lines.push(line) });
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ zone: Z, ok: false, fault: true, conflict: true });
		expect(lines.filter((line) => /fault|could not/.test(line))).toEqual([]);
		expect(older().size).toBe(0);
		expect(failures().size).toBe(0);
		expect(snapshotOf(Z)).toBe(null);
		expect(heldNow()).toHaveLength(1);
		s.conflicts.clear();
		await pass(s, { due: true });
		expect(heldNow()).toEqual([]);
	});

	it("ordinary pass: the same conflict is a fault as on dev: reported without the conflict flag, with its line, the hold stays", async () => {
		const s = good();
		s.conflicts = new Set(["z1"]);
		hold(1, Z);
		const lines = [];
		const results = await pass(s, { log: (line) => lines.push(line) });
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ zone: Z, ok: false, fault: true });
		expect(results[0].conflict).toBeUndefined();
		expect(lines.filter((line) => /operational fault|changed before its first write/.test(line))).toHaveLength(1);
		expect(heldNow()).toHaveLength(1);
	});

	it("DUE pass: the refusals after the first conflict come WRAPPED (the original is the cause) and are conflicts too: several zones, all conflicts, no line, no hold settled", async () => {
		const s = store([zone("z1", Z), zone("z2", "example.net.")], [ns("n1", Z), ns("n2", "example.net.")]);
		s.conflicts = new Set(["z1", "z2"]);
		s.wrapped = new Set(["z2"]);
		hold(1, Z);
		hold(2, "example.net.");
		const lines = [];
		const results = await pass(s, { due: true, log: (line) => lines.push(line) });
		expect(results).toHaveLength(2);
		for (const r of results) expect(r).toMatchObject({ ok: false, fault: true, conflict: true });
		expect(lines.filter((line) => /fault|could not|Failed/.test(line))).toEqual([]);
		expect(heldNow().map((h) => h.number)).toEqual([1, 2]);
		expect(older().size).toBe(0);
		expect(failures().size).toBe(0);
	});

	it("isConflict follows the cause chain, bounded, and nothing else", () => {
		const conflict = Object.assign(new Error("x"), { code: "action-conflict" });
		expect(isConflict(conflict)).toBe(true);
		expect(isConflict(Object.assign(new Error("wrapped"), { cause: conflict }))).toBe(true);
		expect(isConflict(Object.assign(new Error("a"), { cause: Object.assign(new Error("b"), { cause: conflict }) }))).toBe(true);
		expect(isConflict(new Error("down"))).toBe(false);
		expect(isConflict(Object.assign(new Error("wrapped"), { cause: new Error("down") }))).toBe(false);
		expect(isConflict(null)).toBe(false);
		expect(isConflict("action-conflict")).toBe(false);
		const loop = new Error("loop");
		loop.cause = loop;
		expect(isConflict(loop)).toBe(false);
	});

	it("the visibility line is written before the zone's write, also when the write does not land (as on dev); the repeated attempt writes it again", async () => {
		const s = good();
		s.conflicts = new Set(["z1"]);
		const lines = [];
		const log = (line) => lines.push(line);
		await pass(s, { due: true, log });
		expect(lines.filter((line) => /visibility/.test(line))).toHaveLength(1);
		s.conflicts.clear();
		await pass(s, { due: true, log });
		expect(lines.filter((line) => /visibility/.test(line))).toHaveLength(2);
	});

	it("DUE pass: a conflict restart at the clean-up's tombstone is reported as a conflict, with no line about it", async () => {
		const s = store([], [ns("n1", Z)]);
		s.conflicts = new Set(["n1"]);
		const lines = [];
		const results = await pass(s, { due: true, log: (line) => lines.push(line) });
		expect(results).toEqual([expect.objectContaining({ zone: Z, ok: false, fault: true, conflict: true })]);
		expect(lines.filter((line) => !/private-range/.test(line))).toEqual([]);
	});

	it("ordinary pass: the same conflict at the tombstone is logged, as on dev", async () => {
		const s = store([], [ns("n1", Z)]);
		s.conflicts = new Set(["n1"]);
		const lines = [];
		await pass(s, { log: (line) => lines.push(line) });
		expect(lines.filter((line) => /could not tombstone/.test(line))).toHaveLength(1);
		expect(lines.filter((line) => /1 faulted/.test(line))).toHaveLength(1);
	});

	it("a new activation starts with no holds: the server ends the old ones with its first push", () => {
		hold(1, Z);
		clearSnapshots();
		expect(holdsKept()).toEqual([]);
	});
});

describe("the older version of a zone whose visibility can't be worked out (section 4.6, line 3; brief point 3)", () => {
	const unknown = () => null;
	const edit = async (withHold) => {
		const s = good();
		await pass(s, { visibility: unknown });
		// A bad edit: the zone loses its NS and no longer compiles. Its last good version stays in service.
		s.rrsets.length = 0;
		if (withHold) hold(1, Z);
		await pass(s, { visibility: unknown });
		return older().get(foldKey(Z));
	};

	it("without a hold the older version is not LAN-only: the visibility is unknown and nothing says it changed", async () => {
		expect((await edit(false)).lan).toBe(false);
	});

	it("when the pass ends a hold on the zone it is LAN-only: outside gets nothing of the older version, the LAN is served as before", async () => {
		expect((await edit(true)).lan).toBe(true);
	});
});

describe("settled in the push (section 4.7, step 8; rows 9.25, 9.30)", () => {
	it("the container names the settled holds; a push the server accepted drops them; a refused one leaves them named for the next", async () => {
		const s = good();
		hold(1, Z);
		await pass(s);
		const sent = [];
		let refuse = true;
		const push = createPush({
			push: async (container) => {
				sent.push(container.settled);
				if (refuse) throw new Error("refused");
			},
			container: () => buildContainer({ activation: "a", version: 1 }),
			complete: () => true,
			changes: () => 1 + sent.length * 0,
			enqueue: async (job) => job(),
			now: () => 0,
			log: () => {}
		});
		push.run();
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		expect(sent).toEqual([[1]]);
		expect(settledHolds()).toEqual([1]);
		refuse = false;
		const again = createPush({
			push: async (container) => void sent.push(container.settled),
			container: () => buildContainer({ activation: "a", version: 2 }),
			complete: () => true,
			changes: () => 7,
			enqueue: async (job) => job(),
			now: () => 0,
			log: () => {}
		});
		again.run();
		await new Promise((resolve) => setImmediate(resolve));
		expect(sent).toEqual([[1], [1]]);
		expect(settledHolds()).toEqual([]);
		expect(holdsKept()).toEqual([]);
	});

	it("a hold settled after the container was built is not named in that push, is not dropped by it, and is named by the next one", async () => {
		hold(1, Z);
		const sent = [];
		const push = createPush({
			push: async (container) => {
				sent.push(container.settled);
				settleHolds([1]); // a pass settles the hold while the push is under way
			},
			container: () => buildContainer({ activation: "a", version: sent.length + 1 }),
			complete: () => true,
			enqueue: (job) => enqueue(job),
			now: () => 0,
			log: () => {}
		});
		push.run();
		await expect.poll(() => sent.length).toBe(1);
		await new Promise((resolve) => setImmediate(resolve));
		expect(sent).toEqual([[]]);
		expect(settledHolds()).toEqual([1]);
		// The real change counter: the settle after the container was built is a change the first push didn't carry, so the next run sends again.
		push.run();
		await expect.poll(() => sent.length).toBe(2);
		await new Promise((resolve) => setImmediate(resolve));
		expect(sent).toEqual([[], [1]]);
		expect(settledHolds()).toEqual([]);
		expect(holdsKept()).toEqual([]);
	});
});

describe("holds that outlive their save's activation or its unclear answer (section 4.7, steps 1, 5 to 8)", () => {
	/** The holds of one activation over stand-ins for the server's leaves and the host's callbacks. */
	const holdsOf = ({ hold = async () => {}, release = async () => {} } = {}) => {
		const s = { commits: [], rollbacks: [], due: [], logs: [] };
		s.made = createHolds({
			activation: "act-1",
			hold,
			release,
			afterCommit: (fn) => (s.commits.push(fn), true),
			onRollback: (fn) => (s.rollbacks.push(fn), true),
			due: (name) => s.due.push(name),
			readSetting: async () => [],
			now: () => 0,
			log: (message) => s.logs.push(message)
		});
		/** The save that turns the zone private, as the zone leaf's `validate` hands it over. */
		s.save = () => s.made.zoneWrite({ mutation: { op: "update" }, current: zone("z1", Z), fields: { visibility: "private" } });
		return s;
	};
	/** The first pass and push of an activation after the commit: the pass settles the hold, the accepted push ends it. */
	/** A pass and the push after it; the push names `count` settled holds, and none is left in zones. */
	const passAndPush = async (count = 1) => {
		await pass(good());
		const settled = settledHolds();
		const sent = [];
		const push = createPush({
			push: async (container) => void sent.push(container.settled),
			container: () => buildContainer({ activation: "act-2", version: 1 }),
			complete: () => true,
			enqueue: (job) => enqueue(job),
			now: () => 0,
			log: () => {}
		});
		push.run();
		await expect.poll(() => sent.length).toBe(1);
		await new Promise((resolve) => setImmediate(resolve));
		expect(sent).toEqual([settled]);
		expect(settled).toHaveLength(count);
		expect(holdsKept()).toEqual([]);
	};
	const down = async () => {
		throw Object.assign(new Error("the server went away"), { code: "DOWN" });
	};

	it("a save that validated before stop() and commits after it: its hold stays and its zone is due; the next activation starts empty, and its first push names no number (it frees the hold by being from another activation)", async () => {
		const s = holdsOf();
		await s.save();
		s.made.stop();
		s.commits[0]();
		expect(s.due).toEqual(["example.com."]);
		expect(heldNow()).toHaveLength(1);
		clearSnapshots(); // as activate() does
		expect(holdsKept()).toEqual([]);
		await passAndPush(0);
	});

	it("an unclear answer to the hold and a release that fails as well: the hold counts as committed, its zone is due, and a pass and a push end it", async () => {
		const s = holdsOf({
			hold: down,
			release: async () => {
				throw new Error("server away");
			}
		});
		await expect(s.save()).rejects.toMatchObject({ code: "DOWN" });
		await s.rollbacks[0]();
		expect(s.logs.join("\n")).toMatch(/server away/);
		expect(s.due).toEqual(["example.com."]);
		expect(heldNow()).toHaveLength(1);
		await passAndPush();
	});

	it("an unclear answer to the hold and a caller that catches the refusal while its action commits: the hold counts as committed, its zone is due, and a pass and a push end it", async () => {
		const s = holdsOf({ hold: down });
		await expect(s.save()).rejects.toMatchObject({ code: "DOWN" });
		s.commits[0]();
		expect(s.due).toEqual(["example.com."]);
		expect(heldNow()).toHaveLength(1);
		await passAndPush();
	});
});

describe("the due-now pass of the tick (section 4.7, step 5; row 9.38)", () => {
	const clock = () => {
		let t = 1_000_000;
		return { now: () => t, advance: (ms) => (t += ms) };
	};

	it("a zone made due is compiled by the next tick whatever the debounce and the back-off say, alone, and changes nobody else's back-off", async () => {
		const { now, advance } = clock();
		const calls = [];
		let fail = true;
		const tick = compileTick({
			run: async (zones) => {
				calls.push(zones);
				if (fail) throw new Error("down");
				return [];
			},
			readRow: async () => null,
			now,
			pending: () => false,
			log: () => {}
		});
		await tick.tick(); // the boot pass fails: everything is dirty and backing off for 5 s
		expect(calls).toEqual([undefined]);
		fail = false;
		tick.due("example.com.");
		await tick.tick();
		expect(calls).toEqual([undefined, ["example.com."]]);
		await tick.tick(); // still backing off: nothing but the due zone ever ran
		expect(calls).toHaveLength(2);
		advance(5000);
		await tick.tick();
		expect(calls).toEqual([undefined, ["example.com."], undefined]);
	});

	it("a zone whose hold the pass did not settle waits 5 s, then is asked for again, until it is settled", async () => {
		const { now, advance } = clock();
		const calls = [];
		let open = true;
		const tick = compileTick({
			run: async (zones) => {
				calls.push(zones);
				return [];
			},
			readRow: async () => null,
			now,
			pending: () => open,
			log: () => {}
		});
		await tick.tick();
		calls.length = 0;
		tick.due("example.com.");
		await tick.tick();
		expect(calls).toEqual([["example.com."]]);
		advance(4999);
		await tick.tick();
		expect(calls).toHaveLength(1);
		advance(1);
		await tick.tick();
		expect(calls).toHaveLength(2);
		open = false; // settled from now on: the entry queued after the second run still runs once, and nothing is queued after it
		advance(5000);
		await tick.tick();
		expect(calls).toHaveLength(3);
		advance(5000);
		await tick.tick();
		expect(calls).toHaveLength(3);
	});

	it("a pass that throws where it is called does not lose the due zone: it is asked for again after 5 s", async () => {
		const { now, advance } = clock();
		const calls = [];
		let boom = true;
		const tick = compileTick({
			run: (zones) => {
				calls.push(zones);
				if (boom && zones?.[0] === "example.com.") throw new Error("thrown at the call");
				return Promise.resolve([]);
			},
			readRow: async () => null,
			now,
			pending: () => true,
			log: () => {}
		});
		await tick.tick();
		calls.length = 0;
		tick.due("example.com.");
		await expect(tick.tick()).resolves.toBeUndefined();
		expect(calls).toEqual([["example.com."]]);
		boom = false;
		advance(5000);
		await tick.tick();
		expect(calls).toEqual([["example.com."], ["example.com."]]);
	});

	it("a zone made due while its own pass runs is due again at once, not 5 s later", async () => {
		const { now } = clock();
		const calls = [];
		let hold;
		let reached;
		const inside = new Promise((resolve) => (reached = resolve));
		let gated = false;
		const tick = compileTick({
			run: async (zones) => {
				calls.push(zones);
				if (gated) {
					reached();
					await new Promise((resolve) => (hold = resolve));
				}
				return [];
			},
			readRow: async () => null,
			now,
			pending: () => true,
			log: () => {}
		});
		await tick.tick();
		calls.length = 0;
		gated = true;
		tick.due("example.com.");
		const running = tick.tick();
		await inside;
		tick.due("example.com."); // a second commit lands while the pass runs
		gated = false;
		hold();
		await running;
		await tick.tick(); // no time has passed: the zone is due now
		expect(calls).toEqual([["example.com."], ["example.com."]]);
	});

	it("a second commit for a zone that is already waiting its 5 s makes it due now", async () => {
		const { now, advance } = clock();
		const calls = [];
		const tick = compileTick({
			run: async (zones) => void calls.push(zones),
			readRow: async () => null,
			now,
			pending: () => true,
			log: () => {}
		});
		await tick.tick();
		calls.length = 0;
		tick.due("example.com.");
		await tick.tick();
		advance(1000);
		tick.due("example.com.");
		await tick.tick();
		expect(calls).toHaveLength(2);
	});

	// A created zone is due at once AND dirty (its own save marked it): the tick must compile it once, not twice in a row
	// (compose-rdata: the second pass met the first one's late commits and the zone waited out the 5 s back-off).
	const marked = async (tick, zone) => {
		tick.markDirty({ type: "zone", ids: ["z1"] });
		// markDirty reads the row asynchronously: wait, with an end, until the mark has landed.
		for (let i = 0; i < 200 && !tick.isDirty(); i++) await new Promise((resolve) => setImmediate(resolve));
		expect(tick.isDirty(), `the mark for ${zone} landed`).toBe(true);
	};

	it("a zone that is due and dirty is compiled once by the tick: the due pass serves its mark", async () => {
		const { now, advance } = clock();
		const calls = [];
		const tick = compileTick({
			run: async (zones) => {
				calls.push(zones);
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			},
			readRow: async () => ({ name: "example.com." }),
			now,
			pending: () => false,
			log: () => {}
		});
		await tick.tick(); // the boot pass
		calls.length = 0;
		await marked(tick, "example.com.");
		tick.due("example.com.");
		advance(1000);
		await tick.tick();
		expect(calls).toEqual([["example.com."]]);
		expect(tick.isDirty()).toBe(false);
	});

	it("a due zone the pass could not compile keeps its mark: the regular pass compiles it after the quiet window, with no back-off", async () => {
		const { now, advance } = clock();
		const calls = [];
		let fail = true;
		const tick = compileTick({
			run: async (zones) => {
				calls.push(zones);
				return (zones ?? []).map((zone) => (fail ? { zone, ok: false, fault: true } : { zone, ok: true }));
			},
			readRow: async () => ({ name: "example.com." }),
			now,
			pending: () => false,
			log: () => {}
		});
		await tick.tick();
		calls.length = 0;
		await marked(tick, "example.com.");
		tick.due("example.com.");
		advance(1000);
		await tick.tick();
		expect(calls).toEqual([["example.com."]]);
		expect(tick.isDirty()).toBe(true);
		fail = false;
		await tick.tick(); // inside the quiet window of the failed attempt: nothing yet
		expect(calls).toHaveLength(1);
		advance(250);
		await tick.tick();
		expect(calls).toEqual([["example.com."], ["example.com."]]);
		expect(tick.isDirty()).toBe(false);
	});

	// THE CONFLICT RESTART (rummage src/ext-host/action.mjs:645-700): the tick runs inside the job's action, a write that meets a commit made
	// since the action's first read fails with `action-conflict`, and the runner runs the job's handler again by itself. The stand-in below does
	// the same: it repeats the handler whenever a pass met a conflict, lets the third attempt through, and (as the gate does) refuses every
	// further pass of an attempt that has met one, with the error wrapped.
	const CONFLICT = () =>
		Object.assign(new Error("the action read data that changed before its first write; it restarts"), { code: "action-conflict" });
	const WRAPPED = () => Object.assign(new Error("Failed query: select"), { cause: CONFLICT() });
	const withRunner = ({
		conflicts,
		on = "due",
		pending = () => false,
		then: after = (zones) => (zones ?? []).map((zone) => ({ zone, ok: true })),
		reject = false
	}) => {
		const { now, advance } = clock();
		const calls = [];
		const lines = [];
		const state = { attempt: 0, met: false, armed: false, refused: 0 };
		const tick = compileTick({
			run: async (zones, opts) => {
				calls.push(zones);
				if (state.armed && state.met) {
					state.refused++;
					throw WRAPPED();
				}
				const kind = opts?.due ? "due" : "regular";
				if (state.armed && state.attempt < conflicts && kind === on) {
					state.met = true;
					if (reject) throw WRAPPED();
					return (zones ?? ["all.example."]).map((zone) =>
						opts?.due
							? { zone, ok: false, fault: true, conflict: true, error: CONFLICT() }
							: { zone, ok: false, fault: true, error: CONFLICT() }
					);
				}
				return after(zones, state.attempt);
			},
			readRow: async () => ({ name: "example.com." }),
			now,
			pending,
			log: (line) => lines.push(line)
		});
		/** The job's action: the handler, run again after a conflict, at most 2 restarts (the 3rd attempt takes the gate and cannot conflict). */
		const job = async () => {
			state.armed = true;
			for (state.attempt = 0; state.attempt <= 2; state.attempt++) {
				state.met = false;
				await tick.tick();
				if (!state.met) break;
			}
			state.armed = false;
		};
		return { tick, job, calls, lines, now, advance, state };
	};

	it("ordinary pass: a conflict is what dev does, a fault with its line and the 5 s back-off, and nothing is compiled by the repeated handler", async () => {
		const t = withRunner({ conflicts: 1, on: "regular" });
		await t.tick.tick(); // boot
		t.calls.length = 0;
		await marked(t.tick, "example.com.");
		t.advance(1000);
		await t.job();
		expect(t.calls).toEqual([["example.com."]]);
		expect(t.lines).toHaveLength(1);
		expect(t.lines[0]).toMatch(/operational fault/);
		expect(t.tick.isDirty()).toBe(true);
		t.advance(5000);
		await t.tick.tick();
		expect(t.calls).toHaveLength(2);
	});

	it("DUE pass: a conflict leaves the zone due now for the repeated handler, with no back-off and no line", async () => {
		const t = withRunner({ conflicts: 1 });
		await t.tick.tick();
		t.calls.length = 0;
		t.tick.due("example.com.");
		await t.job();
		expect(t.calls).toEqual([["example.com."], ["example.com."]]);
		expect(t.lines).toEqual([]);
		await t.tick.tick();
		expect(t.calls).toHaveLength(2); // nothing is left due
	});

	it("DUE pass conflict with other zones dirty and waiting: the ordinary pass does not run in that attempt, the marks stay, no back-off; the repeat serves the due zone and then the others", async () => {
		const t = withRunner({ conflicts: 1 });
		await t.tick.tick();
		t.calls.length = 0;
		await marked(t.tick, "example.com.");
		t.tick.due("example.net.");
		t.advance(1000);
		await t.job();
		expect(t.state.refused).toBe(0); // the ordinary pass never met the refusals of the attempt
		expect(t.calls).toEqual([["example.net."], ["example.net."], ["example.com."]]);
		expect(t.lines).toEqual([]);
		expect(t.tick.isDirty()).toBe(false);
	});

	it("DUE pass over several zones, the conflict at the first: all of them are due again, none is a fault", async () => {
		const t = withRunner({ conflicts: 1 });
		await t.tick.tick();
		t.calls.length = 0;
		t.tick.due("a.example.");
		t.tick.due("b.example.");
		await t.job();
		expect(t.calls).toEqual([
			["a.example.", "b.example."],
			["a.example.", "b.example."]
		]);
		expect(t.lines).toEqual([]);
	});

	it("DUE pass that REJECTS with the wrapped conflict is repeated the same way", async () => {
		const t = withRunner({ conflicts: 1, reject: true });
		await t.tick.tick();
		t.calls.length = 0;
		t.tick.due("example.com.");
		await t.job();
		expect(t.calls).toEqual([["example.com."], ["example.com."]]);
		expect(t.lines).toEqual([]);
	});

	it("two conflicts in a row (the most rummage lets happen): each repeat does the work again, the third attempt gets through", async () => {
		const t = withRunner({ conflicts: 2 });
		await t.tick.tick();
		t.calls.length = 0;
		t.tick.due("example.com.");
		await t.job();
		expect(t.calls).toHaveLength(3);
		expect(t.lines).toEqual([]);
	});

	it("a conflict and then a real fault in the due pass: no line, and the zone, its hold still standing, is asked for again after the 5 s, as before", async () => {
		const t = withRunner({
			conflicts: 1,
			pending: () => true,
			then: (zones) => (zones ?? []).map((zone) => ({ zone, ok: false, fault: true, error: new Error("down") }))
		});
		await t.tick.tick();
		t.calls.length = 0;
		t.tick.due("example.com.");
		await t.job();
		expect(t.calls).toEqual([["example.com."], ["example.com."]]);
		await t.tick.tick(); // backing off: the hold's zone is due again in 5 s, not now
		expect(t.calls).toHaveLength(2);
		t.advance(5000);
		await t.tick.tick();
		expect(t.calls).toHaveLength(3);
	});

	it("without an action to repeat it (no runner), the due zone is run again by the next tick at once, not after 5 s, and its dirty mark is still there meanwhile", async () => {
		const t = withRunner({ conflicts: 1 });
		await t.tick.tick();
		t.calls.length = 0;
		await marked(t.tick, "example.com.");
		t.tick.due("example.com.");
		t.advance(1000);
		t.state.armed = true;
		await t.tick.tick(); // the pass meets the conflict; nobody repeats the handler
		expect(t.tick.isDirty()).toBe(true);
		t.state.attempt = 1;
		t.state.met = false;
		await t.tick.tick();
		expect(t.calls).toEqual([["example.com."], ["example.com."]]);
		expect(t.tick.isDirty()).toBe(false);
		expect(t.lines).toEqual([]);
	});
});
