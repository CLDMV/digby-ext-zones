/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/rollback-sim.mjs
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
 * @fileoverview A stand-in for the job's action and a small random run over the compile tick (CLDMV/digby#90). The stand-in
 * does what rummage's runner does with the two callbacks that matter here (src/ext-host/action.mjs: `runUndo` runs the
 * undo hooks of an attempt that did not commit, newest first, before the next attempt starts; a commit drops them). It
 * imports no test runner, so the unit rows and the random run share it.
 */

import "../setup-wire.mjs";

import { compileTick } from "../../src/api/zones/zones.mjs";

/**
 * A small seeded generator (mulberry32): 2^32 states, no short cycle.
 * @param {number} seed
 * @returns {() => number} numbers in [0, 1)
 */
export function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The error the gate raises for a conflict restart, the way the driver wraps it after the first refusal. */
export const conflictError = () =>
	Object.assign(new Error("Failed query: select"), {
		cause: Object.assign(new Error("the action read data that changed before its first write; it restarts"), { code: "action-conflict" })
	});

/**
 * The job's action as the tick sees it.
 * @returns {{ onRollback(fn: () => unknown): boolean, attempt(handler: () => unknown, end: () => "commit"|"rollback"): Promise<boolean> }}
 */
export function makeAction() {
	/** The undo hooks of the open attempt, or null outside an action. */
	let undo = null;
	return {
		onRollback(fn) {
			if (undo === null) return false;
			undo.push(fn);
			return true;
		},
		/**
		 * One attempt: the handler runs inside the action; a commit drops the hooks, a rollback (asked for, or the handler throwing) runs
		 * them newest first before this answers. `end` is read after the handler has finished.
		 * @param {() => unknown} handler
		 * @param {() => "commit"|"rollback"} end
		 * @returns {Promise<boolean>} whether the attempt was rolled back
		 */
		async attempt(handler, end) {
			undo = [];
			let failed = false;
			try {
				await handler();
			} catch {
				failed = true;
			}
			const hooks = undo;
			undo = null;
			const rolledBack = failed || end() === "rollback";
			if (rolledBack) for (const fn of hooks.reverse()) fn();
			return rolledBack;
		}
	};
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * One random run: marks, due zones, ticks, rollbacks, conflict restarts and commits in any order, against the reference "every
 * mark is served by a COMMITTED pass that began after it".
 * @param {object} args
 * @param {number} args.seed
 * @param {number} [args.steps] - how many random events
 * @param {"none"|"all"|"alternate"} [args.fault] - a fault built into the stand-in, so a run can show that it finds one: "all" takes every hook
 *   and never runs it, "alternate" takes every second one only. The run must then report violations.
 * @returns {Promise<{ violations: string[], key: string, committed: number, rolledBack: number }>} `key` names the draws of the run
 */
export async function simulate({ seed, steps = 40, fault = "none" }) {
	const rand = mulberry32(seed);
	const pick = (list) => list[Math.floor(rand() * list.length)];
	const names = ["a.example.", "b.example.", "c.example."];
	let t = 1_000_000;
	let order = 0;
	const marks = [{ zone: null, at: 0 }]; // the boot state: everything
	const passes = [];
	const dueUnmet = new Set();
	const action = makeAction();
	let calm = false;
	let attemptPasses = [];
	let conflictNext = false;
	let met = false;
	let during = [];
	let draws = "";
	let registrations = 0;
	const draw = (list) => {
		const value = pick(list);
		draws += `${value},`;
		return value;
	};

	const tick = compileTick({
		run: async (zones, opts) => {
			const pass = { began: ++order, all: zones === undefined, zones: new Set(zones ?? names), served: new Set(), committed: false, due: opts?.due === true };
			passes.push(pass);
			attemptPasses.push(pass);
			if (conflictNext) {
				conflictNext = false;
				met = true;
				throw conflictError();
			}
			while (during.length > 0) await land(during.shift());
			if (!calm && rand() < 0.06) throw new Error("the store is down");
			const results = [];
			for (const zone of pass.zones) {
				if (!calm && rand() < 0.08) results.push({ zone, ok: false, fault: true, error: new Error("down") });
				else {
					pass.served.add(zone);
					dueUnmet.delete(zone);
					results.push({ zone, ok: true });
				}
			}
			return results;
		},
		readRow: async (_type, id) => ({ id, zone: id }),
		now: () => t,
		log: () => {},
		pending: (zone) => dueUnmet.has(zone),
		onRollback: (fn) => {
			if (fault === "all") return true;
			if (fault === "alternate" && registrations++ % 2 === 0) return true;
			return action.onRollback(fn);
		}
	});

	async function land(zone) {
		marks.push({ zone, at: ++order });
		tick.markDirty({ type: "rrset", ids: [zone] });
		await flush();
	}

	/** One tick in an action: the attempt ends as asked, and a conflict the pass met repeats the handler at once. */
	async function tickIn(end, conflicts) {
		for (let restarts = 0; ; restarts++) {
			attemptPasses = [];
			met = false;
			conflictNext = conflicts && restarts < 2;
			// A pass that met a conflict ends its attempt in a rollback whatever was asked; the runner then repeats the handler at once.
			const rolledBack = await action.attempt(
				() => tick.tick(),
				() => (met ? "rollback" : end)
			);
			conflictNext = false;
			const restart = met && restarts < 2;
			if (!rolledBack && !restart) for (const pass of attemptPasses) pass.committed = true;
			if (!restart) return rolledBack;
		}
	}

	let committed = 0;
	let rolledBackCount = 0;
	for (let step = 0; step < steps; step++) {
		const event = draw(["mark", "mark", "mark", "all", "due", "tick", "tick", "tick", "tick", "tick", "tick"]);
		if (event === "mark") await land(draw(names));
		else if (event === "all") {
			marks.push({ zone: null, at: ++order });
			tick.markAll();
		} else if (event === "due") {
			const zone = draw(names);
			marks.push({ zone, at: ++order });
			dueUnmet.add(zone);
			tick.due(zone);
		} else {
			const end = draw(["commit", "commit", "commit", "rollback", "rollback"]);
			const conflicts = draw(["no", "no", "no", "yes"]) === "yes";
			during = draw(["none", "none", "none", "one"]) === "one" ? [draw(names)] : [];
			if (await tickIn(end, conflicts)) rolledBackCount++;
			else committed++;
		}
		t += draw([0, 100, 300, 1000, 5000]);
	}

	// Everything calms down: no more faults, the clock moves on, the ticks commit, until two in a row have nothing to run.
	calm = true;
	during = [];
	let idle = 0;
	for (let i = 0; i < 60 && idle < 2; i++) {
		t += 6000;
		const before = passes.length;
		await tickIn("commit", false);
		idle = passes.length === before ? idle + 1 : 0;
	}

	const violations = [];
	for (const mark of marks) {
		const servedBy = (zone) => passes.some((pass) => pass.committed && pass.began > mark.at && pass.served.has(zone));
		const covered = mark.zone === null ? names.every(servedBy) : servedBy(mark.zone);
		if (!covered) violations.push(`${mark.zone ?? "all"} marked at ${mark.at} was never served by a committed pass that began after it`);
	}
	return { violations, key: draws, committed, rolledBack: rolledBackCount };
}
