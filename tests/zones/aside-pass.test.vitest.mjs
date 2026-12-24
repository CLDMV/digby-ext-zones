/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/aside-pass.test.vitest.mjs
 *	@Date: 2026-12-23T21:57:51-08:00 (1798091871)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T21:57:51-08:00 (1798091871)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77 in the persisted compile pass: what is kept about set-aside records, when it is written and
 * when it is not. Over an in-memory store, the lib state's snapshots and marks, the real compile tick and a stand-in for the
 * job's action with both of its callbacks. The row numbers are the design's (section 10). Every row that says nothing
 * changes first checks what was there.
 */

import "../helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { compileAll, enqueue, isConflict } from "../../src/lib/compile-run.mjs";
import { asideRows, asideStatus, setFailing } from "../../src/lib/aside-state.mjs";
import { compileTick } from "../../src/api/zones/zones.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import {
	clearSnapshots,
	epoch,
	failures,
	finish,
	heldNow,
	metaOf,
	older,
	setFailed,
	setOlder,
	settleHolds
} from "../../src/lib/state.mjs";

/** The error the gate raises for a conflict restart, as the driver wraps it. */
const conflictError = () => Object.assign(new Error("Failed query: select"), { cause: Object.assign(new Error("it restarts"), { code: "action-conflict" }) });
const NS = 2;
const A = 1;
const TXT = 16;
const T = new Date(Date.UTC(2026, 11, 22));
const ALPHA = "alpha.example.com.";
const BRAVO = "bravo.example.com.";
const CHARLIE = "charlie.example.com.";
const DELTA = "delta.example.com.";
const soa = (name) => ({ mname: `ns1.${name}`, rname: `host.${name}`, serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 });
const zoneRow = (id, name) => ({ id, rowVersion: 1, name, kind: "primary", soa: soa(name), defaultTtl: 3600, disabled: false });
let made = 0;
const row = (zone, name, type, records, over = {}) => ({ id: `r${String(++made).padStart(4, "0")}`, rowVersion: 1, zone, name, type, view: null, ttl: null, records, comment: null, source: "manual", ...over });
const apexNs = (zone, over = {}) => row(zone, zone, NS, [`ns1.${zone}`], over);
/** A row that is set aside: a ttl below nothing. */
const bad = (zone, host = "x") => row(zone, `${host}.${zone}`, TXT, ['"text"'], { ttl: -1 });

/** An in-memory store of zones, each with its apex NS and the bad rows named. */
function store(...names) {
	const s = { zones: [], rrsets: [], lines: [], failWrite: null, onDelete: null };
	for (const name of names) {
		s.zones.push(zoneRow(`z-${name}`, name));
		s.rrsets.push(apexNs(name), bad(name));
	}
	s.query = async (type) => structuredClone(type === "zone" ? s.zones : s.rrsets);
	s.find = async (_type, filter) => structuredClone(s.rrsets.filter((r) => foldKey(r.zone) === filter.zone));
	s.apply = async (mutation) => {
		if (mutation.op === "delete") {
			await s.onDelete?.(mutation);
			const at = s.rrsets.findIndex((r) => r.id === mutation.id);
			if (at < 0) return { status: "noop" };
			s.rrsets.splice(at, 1);
			return { status: "tombstoned" };
		}
		if (s.failWrite?.(mutation)) throw new Error("the store is down");
		Object.assign(
			s.zones.find((z) => z.id === mutation.id),
			mutation.fields
		);
		return { status: "applied" };
	};
	return s;
}

const pass = (s, over = {}) => compileAll({ query: s.query, find: s.find, apply: s.apply, options: { now: T }, log: (line) => s.lines.push(line), ...over });
const asideLines = (s) => s.lines.filter((line) => line.includes("set aside"));
/** The kept rows of a zone, as ids. */
const kept = (name) => asideRows(name).map((r) => r.id);
const unchecked = () => [...asideStatus().unchecked].sort();

/** The job's action: the callbacks of an attempt that commits run; those of one that is rolled back are undone. */
function makeAction() {
	let open = null;
	return {
		onRollback: (fn) => (open === null ? false : (open.undo.push(fn), true)),
		afterCommit: (fn) => (open === null ? false : (open.done.push(fn), true)),
		async attempt(handler, end = "commit") {
			open = { undo: [], done: [] };
			await handler();
			const hooks = open;
			open = null;
			for (const fn of end === "commit" ? hooks.done : hooks.undo.reverse()) fn();
		}
	};
}

/** The real compile tick over the store, the action and a clock the row moves. */
function ticking(s, { run } = {}) {
	const action = makeAction();
	const clock = { t: 1_000_000 };
	const startEpoch = epoch();
	const tick = compileTick({
		run: run ?? ((zones, extra = {}) => pass(s, { ...extra, afterCommit: action.afterCommit, ...(zones ? { zones } : {}) })),
		readRow: async (_type, id) => ({ id, name: id }),
		log: (line) => s.lines.push(line),
		now: () => clock.t,
		pending: () => false,
		onRollback: action.onRollback,
		failed: () => {
			if (epoch() === startEpoch) setFailing();
		}
	});
	const mark = async (name) => {
		tick.markDirty({ type: "zone", ids: [name] });
		await new Promise((resolve) => setImmediate(resolve));
		clock.t += 10_000;
	};
	const attempt = (end) => action.attempt(() => tick.tick(), end);
	return { tick, action, clock, mark, attempt };
}

beforeEach(() => {
	clearSnapshots();
});

describe("the log", () => {
	it("row 20: one line when a zone's list changes, at most 10 records, and one when it is empty again", async () => {
		const s = store(ALPHA);
		for (let i = 0; i < 11; i++) s.rrsets.push(bad(ALPHA, `x${i}`));
		await pass(s);
		await pass(s);
		expect(asideLines(s)).toHaveLength(1);
		const [line] = asideLines(s);
		expect(line.startsWith(`zone "${ALPHA}": 12 records are set aside: "x.${ALPHA}" TXT, `)).toBe(true);
		expect(line.match(/" TXT, /g)).toHaveLength(10);
		expect(line.endsWith("; and 2 more")).toBe(true);
		s.rrsets = s.rrsets.filter((r) => r.ttl !== -1);
		await pass(s);
		expect(asideLines(s).slice(1)).toEqual([`zone "${ALPHA}": no record is set aside any more`]);
	});
});

describe("what is kept", () => {
	it("row 36: a zone that could not be checked keeps its rows, a removed one goes", async () => {
		const s = store(ALPHA, BRAVO, CHARLIE, DELTA);
		await pass(s);
		expect([asideStatus().ready, unchecked(), kept(DELTA).length]).toEqual([true, [], 1]);
		// alpha is refused, bravo has no apex NS left and keeps its last version, charlie's serial can't be saved, delta goes.
		s.rrsets.find((r) => r.name === ALPHA).view = "lan";
		s.rrsets = s.rrsets.filter((r) => r.name !== BRAVO && r.zone !== DELTA);
		s.rrsets.push(row(CHARLIE, `www.${CHARLIE}`, A, ["10.0.10.1"]));
		s.failWrite = (mutation) => mutation.id === `z-${CHARLIE}`;
		s.zones = s.zones.filter((z) => z.name !== DELTA);
		await pass(s);
		expect(unchecked()).toEqual([ALPHA, BRAVO, CHARLIE]);
		expect([kept(ALPHA).length, kept(BRAVO).length, kept(CHARLIE).length, kept(DELTA).length]).toEqual([1, 1, 1, 0]);
	});

	it("row 36: a full pass sets ready also when one zone failed", async () => {
		const s = store(ALPHA, BRAVO);
		s.rrsets = s.rrsets.filter((r) => r.name !== BRAVO);
		await pass(s);
		expect([asideStatus().ready, unchecked()]).toEqual([true, [BRAVO]]);
	});

	it("row 37: the version goes up when a zone with rows is switched off, on or removed, not when nothing changes", async () => {
		const s = store(ALPHA);
		await pass(s);
		const version = () => asideStatus().version;
		const v0 = version();
		await pass(s);
		expect(version()).toBe(v0);
		s.zones[0].disabled = true;
		await pass(s);
		expect(version()).toBe(v0 + 1);
		s.zones[0].disabled = false;
		await pass(s);
		expect(version()).toBe(v0 + 2);
		s.zones.length = 0;
		await pass(s);
		expect([version(), kept(ALPHA)]).toEqual([v0 + 3, []]);
	});

	it("row 45: a zone made again under its name starts empty", async () => {
		const s = store(ALPHA);
		await pass(s);
		expect(kept(ALPHA)).toHaveLength(1);
		s.zones = [zoneRow("z-again", ALPHA)];
		s.rrsets = [];
		await pass(s);
		expect([kept(ALPHA), unchecked()]).toEqual([[], [ALPHA]]);
	});
});

describe("only what is committed counts", () => {
	/** A store whose boot tick has committed, so there is something to lose. */
	async function booted() {
		const s = store(ALPHA);
		const job = ticking(s);
		await job.attempt("commit");
		expect([asideStatus().ready, kept(ALPHA).length, asideStatus().failing]).toEqual([true, 1, false]);
		return { s, job };
	}

	it("row 38: a rolled back pass leaves ready and the rows, and failing is true until a pass works", async () => {
		const { s, job } = await booted();
		s.rrsets.push(bad(ALPHA, "y"));
		await job.mark(ALPHA);
		await job.attempt("rollback");
		expect([asideStatus().ready, kept(ALPHA).length, asideStatus().failing]).toEqual([true, 1, true]);
		job.clock.t += 10_000;
		await job.attempt("commit");
		expect([kept(ALPHA).length, asideStatus().failing]).toEqual([2, false]);
	});

	it("row 38: a rejected pass leaves the rows, and failing is true", async () => {
		const { s, job } = await booted();
		s.query = async () => {
			throw new Error("the store is down");
		};
		await job.mark(ALPHA);
		await job.attempt("commit");
		expect([kept(ALPHA).length, asideStatus().failing]).toEqual([1, true]);
	});

	it("row 39: a requested pass whose outer action is rolled back after its saves still has its rows", async () => {
		const s = store(ALPHA);
		// An action that takes the callback and never commits.
		await pass(s, { item: (fn) => fn(), afterCommit: () => true });
		expect([asideStatus().ready, kept(ALPHA).length]).toEqual([true, 1]);
	});

	it("row 40: a pass rejected halfway inside an action that commits changes nothing", async () => {
		const s = store(ALPHA);
		await pass(s);
		expect(kept(ALPHA)).toHaveLength(1);
		s.rrsets.push(bad(ALPHA, "y"));
		const action = makeAction();
		// The lib state's marks, with the last step of a pass failing.
		const marks = {
			epoch,
			finish,
			metaOf,
			failures,
			setFailed,
			older,
			setOlder,
			heldNow,
			settle: settleHolds,
			keepFailed: () => {
				throw new Error("halfway");
			}
		};
		let failure = null;
		await action.attempt(async () => {
			failure = await pass(s, { marks, afterCommit: action.afterCommit }).then(
				() => null,
				(err) => err.message
			);
		}, "commit");
		expect([failure, kept(ALPHA).length]).toEqual(["halfway", 1]);
	});

	it("row 41: a due pass and a regular one in one action count one change once", async () => {
		const s = store(ALPHA);
		await pass(s);
		expect(kept(ALPHA)).toHaveLength(1);
		s.rrsets.push(bad(ALPHA, "y"));
		const v0 = asideStatus().version;
		s.lines.length = 0;
		const action = makeAction();
		await action.attempt(async () => {
			await pass(s, { zones: [ALPHA], due: true, afterCommit: action.afterCommit });
			await pass(s, { zones: [ALPHA], afterCommit: action.afterCommit });
		});
		expect([asideStatus().version, asideLines(s).length, kept(ALPHA).length]).toEqual([v0 + 1, 1, 2]);
	});

	it("row 42: a pass that waited in the queue until its action was rolled back changes nothing", async () => {
		const s = store(ALPHA);
		await pass(s);
		setFailing();
		expect([kept(ALPHA).length, asideStatus().failing]).toEqual([1, true]);
		s.rrsets = s.rrsets.filter((r) => r.ttl !== -1);
		let release;
		const gate = new Promise((resolve) => (release = resolve));
		void enqueue(() => gate);
		const action = makeAction();
		let waiting;
		await action.attempt(async () => {
			waiting = pass(s, { afterCommit: action.afterCommit });
		}, "rollback");
		release();
		await waiting;
		expect([kept(ALPHA).length, asideStatus().failing]).toEqual([1, true]);
	});

	it("row 43: a rolled back or rejected pass of the due zones leaves failing false", async () => {
		const { s, job } = await booted();
		job.tick.due(ALPHA);
		await job.attempt("rollback");
		expect(asideStatus().failing).toBe(false);
		s.query = async () => {
			throw new Error("the store is down");
		};
		job.tick.due(ALPHA);
		await job.attempt("commit");
		expect(asideStatus().failing).toBe(false);
	});

	it("row 44: a pass that was running when the state was cleared writes nothing", async () => {
		const s = store(ALPHA);
		await pass(s);
		expect([asideStatus().ready, kept(ALPHA).length]).toEqual([true, 1]);
		let release;
		const gate = new Promise((resolve) => (release = resolve));
		const query = s.query;
		s.query = async (type) => {
			await gate;
			return query(type);
		};
		const running = pass(s);
		clearSnapshots();
		release();
		await running;
		expect([asideStatus().ready, kept(ALPHA)]).toEqual([false, []]);
	});

	it("row 46: a conflict restart leaves failing false, and the repeated pass writes once", async () => {
		const { s, job } = await booted();
		s.rrsets.push(bad(ALPHA, "y"));
		const v0 = asideStatus().version;
		const query = s.query;
		let conflicts = 1;
		s.query = async (type) => {
			if (conflicts-- > 0) throw conflictError();
			return query(type);
		};
		await job.mark(ALPHA);
		await job.attempt("rollback");
		expect([asideStatus().failing, kept(ALPHA).length]).toEqual([false, 1]);
		await job.attempt("commit");
		expect([asideStatus().failing, kept(ALPHA).length, asideStatus().version]).toEqual([false, 2, v0 + 1]);
	});
});

describe("a requested pass", () => {
	/** Two zones compiled once, and a second bad row in each. */
	async function two() {
		const s = store(ALPHA, BRAVO);
		await pass(s);
		expect([kept(ALPHA).length, kept(BRAVO).length]).toEqual([1, 1]);
		s.rrsets.push(bad(ALPHA, "y"), bad(BRAVO, "y"));
		return s;
	}

	it("row 52: a zone whose serial can't be saved is not checked and keeps its rows", async () => {
		const s = await two();
		s.failWrite = (mutation) => mutation.id === `z-${BRAVO}`;
		await pass(s, { item: (fn) => fn() });
		expect([kept(ALPHA).length, kept(BRAVO).length, unchecked()]).toEqual([2, 1, [BRAVO]]);
	});

	it("row 53: a removed zone's entry stays until a clean-up is saved", async () => {
		const s = store(ALPHA, BRAVO);
		await pass(s);
		expect(kept(BRAVO)).toHaveLength(1);
		s.zones = s.zones.filter((z) => z.name !== BRAVO);
		await pass(s, { item: (fn) => (fn.name === "cleanUp" ? Promise.reject(new Error("the store is down")) : fn()) });
		expect(kept(BRAVO)).toHaveLength(1);
		await pass(s, { item: (fn) => fn() });
		expect(kept(BRAVO)).toEqual([]);
	});

	it("row 54: a clean-up restarted by a conflict counts one change once", async () => {
		const s = store(ALPHA, BRAVO);
		await pass(s);
		expect([kept(ALPHA).length, kept(BRAVO).length]).toEqual([1, 1]);
		const bravo = s.zones.find((z) => z.name === BRAVO);
		s.zones = s.zones.filter((z) => z !== bravo);
		s.rrsets.push(bad(ALPHA, "y"));
		s.lines.length = 0;
		const v0 = asideStatus().version;
		// The change that restarts the clean-up brings the removed zone back.
		s.onDelete = () => {
			s.onDelete = null;
			s.zones.push(bravo);
			throw conflictError();
		};
		const item = async (fn) => {
			try {
				return await fn();
			} catch (err) {
				if (!isConflict(err)) throw err;
				return fn();
			}
		};
		await pass(s, { item });
		expect([kept(ALPHA).length, kept(BRAVO).length, asideStatus().version, asideLines(s).length]).toEqual([2, 1, v0 + 1, 1]);
	});
});
