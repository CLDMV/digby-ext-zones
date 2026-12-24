/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/tick-rollback.test.vitest.mjs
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
 * @fileoverview CLDMV/digby#90: a zone is off the tick's list only when the action that served it has committed. The tick runs
 * inside the job's action, and when that action is rolled back (a deadline, a database error, a refused commit) everything the
 * attempt took off the list is on it again: the dirty zones, the full pass, the zones due now and the window of the first
 * unserved mark. Marks that arrived meanwhile are kept. The action is the stand-in of tests/helpers/rollback-sim.mjs, which does
 * what rummage's runner does with the two things that matter: the undo hooks of an attempt that did not commit run, newest first,
 * before the next attempt starts, and a commit drops them. Unit shape over an injected pass and clock; the snapshot rows are in
 * compile-rollback-snapshot.test.vitest.mjs, the app is compose-compile-rollback's.
 */

import { describe, expect, it } from "vitest";
import { compileTick } from "../../src/api/zones/zones.mjs";
import { conflictError, makeAction } from "../helpers/rollback-sim.mjs";

const A = "alpha.example.com.";
const B = "bravo.example.com.";
const C = "charlie.example.com.";
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A tick over a stub pass, the stand-in action and a clock the rows move. `pass(zones, opts, n)` answers the nth call after the boot
 * pass (`boot()`; 0 before it); the default serves every zone it is asked for.
 */
function setup({ pass, onRollback = true, pending = () => false } = {}) {
	let t = 1_000_000;
	const action = makeAction();
	const calls = [];
	const lines = [];
	const registered = { count: 0, atCall: [] };
	const state = { booted: false };
	// `onRollback`: true is the stand-in action, false none, a function the row's own.
	const counted = (fn) => {
		registered.count++;
		return action.onRollback(fn);
	};
	const hook = typeof onRollback === "function" ? onRollback : onRollback ? counted : null;
	const tick = compileTick({
		run: async (zones, opts) => {
			registered.atCall.push(registered.count);
			calls.push({ zones: zones === undefined ? "all" : [...zones].sort(), due: opts?.due === true });
			if (pass) return pass(zones, opts, state.booted ? calls.length : 0);
			return (zones ?? [A, B]).map((zone) => ({ zone, ok: true }));
		},
		readRow: async (_type, id) => ({ id, zone: id }),
		now: () => t,
		log: (line) => lines.push(line),
		pending,
		...(hook ? { onRollback: hook } : {})
	});
	const mark = async (...zones) => {
		for (const zone of zones) tick.markDirty({ type: "rrset", ids: [zone] });
		await flush();
	};
	/** One tick as one attempt of the job's action, ended as asked; `after` runs in the attempt once the tick has answered (a write that lands before the end). */
	const inAction = (end = "commit", after = null) =>
		action.attempt(
			async () => {
				await tick.tick();
				if (after !== null) await after();
			},
			() => end
		);
	const advance = (ms) => (t += ms);
	/** The boot pass, committed, and forgotten, so the rows see what they drive. */
	const boot = async () => {
		await inAction("commit");
		calls.length = 0;
		registered.atCall.length = 0;
		registered.count = 0;
		state.booted = true;
	};
	return { tick, action, calls, lines, registered, mark, inAction, advance, boot };
}

const rolledBackLines = (lines) => lines.filter((line) => line.includes("rolled back"));

describe("a rolled-back pass is repeated in full (CLDMV/digby#90)", () => {
	it("one failed commit: both zones the pass served are tried again, after the usual 5 s", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A, B);
		s.advance(300);
		expect(await s.inAction("rollback")).toBe(true);
		expect(s.calls).toEqual([{ zones: [A, B], due: false }]);
		expect(s.tick.isDirty()).toBe(true);
		s.advance(1000);
		await s.inAction("commit");
		expect(s.calls).toHaveLength(1); // still backing off
		s.advance(4000);
		expect(await s.inAction("commit")).toBe(false);
		expect(s.calls).toEqual([
			{ zones: [A, B], due: false },
			{ zones: [A, B], due: false }
		]);
		expect(s.tick.isDirty()).toBe(false);
	});

	it("a rollback after a full pass: the full pass is repeated", async () => {
		const s = setup();
		await s.inAction("rollback"); // the boot pass: everything
		expect(s.calls).toEqual([{ zones: "all", due: false }]);
		expect(s.tick.isDirty()).toBe(true);
		s.advance(5000);
		await s.inAction("commit");
		expect(s.calls).toEqual([
			{ zones: "all", due: false },
			{ zones: "all", due: false }
		]);
		expect(s.tick.isDirty()).toBe(false);
	});

	it("a mark that arrives during the attempt is kept: the repeat covers it as well", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 1) await s.mark(C); // lands while the pass runs
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(A, B);
		s.advance(300);
		await s.inAction("rollback");
		expect(s.calls).toEqual([{ zones: [A, B], due: false }]);
		s.advance(5000);
		await s.inAction("commit");
		expect(s.calls).toEqual([
			{ zones: [A, B], due: false },
			{ zones: [A, B, C], due: false }
		]);
		expect(s.tick.isDirty()).toBe(false);
	});

	it("a mark that arrives during an attempt that commits is still served by the next pass, once", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 1) await s.mark(C);
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(A);
		s.advance(300);
		await s.inAction("commit");
		s.advance(300);
		await s.inAction("commit");
		expect(s.calls).toEqual([
			{ zones: [A], due: false },
			{ zones: [C], due: false }
		]);
	});

	it("the pass asks for its rollback callback before it reads anything", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A);
		s.advance(300);
		await s.inAction("commit");
		expect(s.registered.atCall).toEqual([1]); // one callback was asked for by the time the pass started
		expect(s.calls).toEqual([{ zones: [A], due: false }]);
	});

	it("the window of the first unserved mark is back: constant marks do not push the retry past the maximum wait", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A); // t0: the first unserved mark
		s.advance(300);
		await s.inAction("rollback"); // at t0 + 300; the retry waits until t0 + 5300
		expect(s.calls).toHaveLength(1);
		// A mark every 50 ms keeps the quiet window shut. The retry is let through by the first mark's age (5 s), which only the put-back
		// window carries: the marks after the rollback start their own window 50 ms later.
		for (let at = 350; at <= 5300; at += 50) {
			s.advance(50);
			await s.mark(B);
			await s.inAction("commit");
			if (at < 5300) expect(s.calls).toHaveLength(1);
		}
		expect(s.calls).toEqual([
			{ zones: [A], due: false },
			{ zones: [A, B], due: false }
		]);
	});

	it("a mark that lands after the pass but before the rollback does not move the window: the conflict repeat runs at once", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 1) throw conflictError();
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(A);
		s.advance(5000); // the first mark is 5 s old
		await s.inAction("rollback", async () => {
			s.advance(100);
			await s.mark(B); // 100 ms before the rollback: the quiet window is shut
		});
		expect(await s.inAction("commit")).toBe(false);
		expect(s.calls).toEqual([
			{ zones: [A], due: false },
			{ zones: [A, B], due: false }
		]);
	});

	it("a mark that arrives during a pass that meets a conflict restart: the repeat, at once, serves both zones", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 1) {
					await s.mark(B);
					throw conflictError();
				}
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(A);
		s.advance(5000);
		expect(await s.inAction("rollback")).toBe(true);
		expect(await s.inAction("commit")).toBe(false);
		expect(s.calls).toEqual([
			{ zones: [A], due: false },
			{ zones: [A, B], due: false }
		]);
		expect(rolledBackLines(s.lines)).toEqual([]);
	});
});

describe("the due zones (CLDMV/digby#90)", () => {
	for (const held of [true, false]) {
		it(`a due zone whose pass is rolled back is due again after 5 s, not at once (its hold ${held ? "still stands" : "was settled by the pass"})`, async () => {
			const s = setup({ pending: () => held });
			await s.boot();
			s.tick.due(A);
			await s.inAction("rollback");
			expect(s.calls).toEqual([{ zones: [A], due: true }]);
			await s.inAction("commit");
			expect(s.calls).toHaveLength(1); // its own 5 s
			s.advance(4999);
			await s.inAction("commit");
			expect(s.calls).toHaveLength(1);
			s.advance(1);
			await s.inAction("commit");
			expect(s.calls.slice(1, 2)).toEqual([{ zones: [A], due: true }]);
		});
	}

	it("a zone made due and dirty by one save: a rollback puts back the due mark and the dirty mark", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A);
		s.tick.due(A);
		await s.inAction("rollback");
		expect(s.calls).toEqual([{ zones: [A], due: true }]);
		expect(s.tick.isDirty()).toBe(true);
		s.advance(5000);
		await s.inAction("commit");
		// The due pass again, and it serves the dirty mark of its own zone, so the regular pass has nothing left.
		expect(s.calls).toEqual([
			{ zones: [A], due: true },
			{ zones: [A], due: true }
		]);
		expect(s.tick.isDirty()).toBe(false);
	});

	it("both passes of one tick are rolled back: both come back, and the attempt leaves one line", async () => {
		const s = setup();
		await s.boot();
		await s.mark(B);
		s.tick.due(A);
		s.advance(300);
		await s.inAction("rollback");
		expect(s.calls).toEqual([
			{ zones: [A], due: true },
			{ zones: [B], due: false }
		]);
		expect(rolledBackLines(s.lines)).toHaveLength(1);
		s.advance(5000);
		await s.inAction("commit");
		expect(s.calls.slice(2)).toEqual([
			{ zones: [A], due: true },
			{ zones: [B], due: false }
		]);
		expect(s.tick.isDirty()).toBe(false);
	});
});

describe("the conflict restart stays as it is (CLDMV/digby#90)", () => {
	it("a due pass that went well and an ordinary pass that meets it: both are repeated at once", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 2) throw conflictError(); // the due pass is the first call of the attempt, the ordinary pass the second
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(B);
		s.tick.due(A);
		s.advance(300);
		expect(await s.inAction("rollback")).toBe(true);
		expect(await s.inAction("commit")).toBe(false);
		expect(s.calls).toEqual([
			{ zones: [A], due: true },
			{ zones: [B], due: false },
			{ zones: [A], due: true },
			{ zones: [B], due: false }
		]);
		expect(rolledBackLines(s.lines)).toEqual([]);
		expect(s.tick.isDirty()).toBe(false);
	});

	it("a due pass that meets it: repeated at once, nothing doubled, no line, no delay", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 1) throw conflictError();
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(A);
		s.tick.due(A);
		expect(await s.inAction("rollback")).toBe(true); // the runner rolls the attempt back and repeats the handler at once
		expect(await s.inAction("commit")).toBe(false);
		expect(s.calls).toEqual([
			{ zones: [A], due: true },
			{ zones: [A], due: true }
		]);
		expect(s.lines).toEqual([]);
		expect(s.tick.isDirty()).toBe(false);
		await s.inAction("commit");
		expect(s.calls).toHaveLength(2); // nothing left over
	});

	it("an ordinary pass that meets it: every zone of the pass, also the ones that went well, is repeated at once with no back-off", async () => {
		const s = setup({
			pass: async (zones, _opts, n) =>
				(zones ?? []).map((zone) => (n === 1 && zone === B ? { zone, ok: false, fault: true, error: conflictError() } : { zone, ok: true }))
		});
		await s.boot();
		await s.mark(A, B);
		s.advance(300);
		expect(await s.inAction("rollback")).toBe(true);
		expect(await s.inAction("commit")).toBe(false); // at once: no 5 s in between
		expect(s.calls).toEqual([
			{ zones: [A, B], due: false },
			{ zones: [A, B], due: false }
		]);
		expect(rolledBackLines(s.lines)).toEqual([]);
		expect(s.tick.isDirty()).toBe(false);
	});

	it("an ordinary pass whose rejection is the conflict: repeated at once as well", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 1) throw conflictError();
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(A, B);
		s.advance(300);
		await s.inAction("rollback");
		await s.inAction("commit");
		expect(s.calls).toEqual([
			{ zones: [A, B], due: false },
			{ zones: [A, B], due: false }
		]);
	});

	it("a conflict restart the pass did not see (the commit itself restarted) is only delayed by the 5 s, nothing is lost", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A);
		s.advance(300);
		await s.inAction("rollback");
		s.advance(5000);
		await s.inAction("commit");
		expect(s.calls).toEqual([
			{ zones: [A], due: false },
			{ zones: [A], due: false }
		]);
	});
});

describe("an action that keeps failing, one that never fails, and no action (CLDMV/digby#90)", () => {
	it("every attempt rolled back, polled every 250 ms for 20 s: at most one try per 5 s, and it keeps trying", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A, B);
		for (let i = 0; i < 80; i++) {
			s.advance(250);
			await s.inAction("rollback");
		}
		expect(s.calls.length).toBeGreaterThanOrEqual(3);
		expect(s.calls.length).toBeLessThanOrEqual(5);
		for (const call of s.calls) expect(call).toEqual({ zones: [A, B], due: false });
		expect(rolledBackLines(s.lines)).toHaveLength(s.calls.length); // one line per rolled-back attempt, not one per zone
	});

	it("a successful action: nothing is repeated", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A, B);
		s.advance(300);
		await s.inAction("commit");
		s.advance(10_000);
		await s.inAction("commit");
		expect(s.calls).toEqual([{ zones: [A, B], due: false }]);
		expect(s.tick.isDirty()).toBe(false);
		expect(s.lines).toEqual([]);
	});

	it("a pass that rejects in an action that commits: one retry after the 5 s, as before", async () => {
		const s = setup({
			pass: async (zones, _opts, n) => {
				if (n === 1) throw new Error("the store is down");
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		await s.mark(A);
		s.advance(300);
		await s.inAction("commit");
		s.advance(4000);
		await s.inAction("commit");
		expect(s.calls).toHaveLength(1);
		s.advance(1000);
		await s.inAction("commit");
		expect(s.calls).toEqual([
			{ zones: [A], due: false },
			{ zones: [A], due: false }
		]);
		expect(s.tick.isDirty()).toBe(false);
	});

	it("a pass still running when its action is rolled back (the deadline): the back-off set by the rollback holds when the pass then answers", async () => {
		const hooks = [];
		const gate = Promise.withResolvers();
		const s = setup({
			onRollback: (fn) => hooks.push(fn) > 0,
			pass: async (zones, _opts, n) => {
				if (n === 1) await gate.promise;
				return (zones ?? []).map((zone) => ({ zone, ok: true }));
			}
		});
		await s.boot();
		hooks.length = 0;
		await s.mark(A);
		s.advance(300);
		const running = s.tick.tick();
		await flush();
		for (const fn of hooks.splice(0).reverse()) fn(); // the deadline: the action is rolled back while the pass runs
		gate.resolve();
		await running; // the pass answers, with every zone served
		expect(s.calls).toHaveLength(1);
		s.advance(1000);
		await s.tick.tick();
		expect(s.calls).toHaveLength(1); // the rollback's back-off holds
		s.advance(4000);
		await s.tick.tick();
		expect(s.calls).toEqual([
			{ zones: [A], due: false },
			{ zones: [A], due: false }
		]);
	});

	it("no action around the pass (onRollback answers false): as before, a served zone is off the list", async () => {
		const s = setup({ onRollback: false });
		s.tick.markAll();
		s.advance(250);
		await s.tick.tick();
		expect(s.calls).toEqual([{ zones: "all", due: false }]);
		expect(s.tick.isDirty()).toBe(false);
		expect(s.lines).toEqual([]);
	});

	it("an action that took no callback (the host answers false outside an action) leaves the lists as the pass left them", async () => {
		const s = setup();
		await s.boot();
		await s.mark(A);
		s.advance(300);
		await s.tick.tick(); // outside every attempt: the stand-in answers false
		expect(s.calls).toEqual([{ zones: [A], due: false }]);
		expect(s.tick.isDirty()).toBe(false);
	});
});
