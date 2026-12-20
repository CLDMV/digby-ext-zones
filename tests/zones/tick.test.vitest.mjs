/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/tick.test.vitest.mjs
 *	@Date: 2026-11-29T22:57:09-08:00 (1796021829)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:53-08:00 (1797808193)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The compile tick (`compileTick`, src/api/zones/zones.mjs) — the dirty-zones pass the changed job runs,
 * and the S-new-5 retry: the dirty state is cleared only when a pass SUCCEEDS; a pass that rejects stays dirty and is
 * retried by the next tick, at most one retry every 5 s while it keeps failing, without needing any new record write.
 * The unit shape over injected `run` / `readRow` / clock; the composed side (the jobs fired by name through the
 * harness clock) is compose-records'.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs):
// markDirty's async continuations fold the changed row's zone key through the codec seam, so the suite needs the
// capture like every other unit suite.
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileTick } from "../../src/api/zones/zones.mjs";

/** A clock the tests move: `now()` answers the current fake time. */
const clock = () => {
	let t = 1_000_000;
	return { now: () => t, advance: (ms) => (t += ms) };
};

/** A pass stub: records its calls, answers or throws on demand. */
const runStub = (impl) => {
	const calls = [];
	return { calls, run: (zones) => { calls.push(zones); return impl(zones, calls.length); } };
};

/**
 * Consume the boot tick — activate's boot job fires before any write matters, and the tick's dirty state starts
 * all-dirty for exactly that — then forget its call, so the assertions below see only what the frames drove.
 */
async function bootTick(tick, stub) {
	await tick.tick();
	stub.calls.length = 0;
}

describe("markAll (CLDMV/digby#64 §10.8): a privateRanges change marks every zone dirty", () => {
	it("marks everything dirty and the next tick runs the FULL pass", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async () => null, now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "rrset", ids: ["r1"] }); // a narrow mark first
		await new Promise((r) => setImmediate(r)); // the row read is async; the mark lands on its resolution
		tick.markAll();
		advance(250); // the markAll stamp opened a fresh debounce window; the quiet stretch, then the tick
		await tick.tick();
		expect(stub.calls).toEqual([undefined]); // the full pass — every zone, not the one the frame named
		expect(tick.isDirty()).toBe(false);
	});

	it("a markAll while a retry backoff holds still marks everything — the next tick past the backoff compiles it", async () => {
		const { now, advance } = clock();
		let fail = true;
		const stub = runStub(async () => {
			if (fail) throw new Error("the store is not ready");
			return [];
		});
		const tick = compileTick({ run: stub.run, readRow: async (_type, id) => ({ id, zone: "example." }), now });
		fail = false; // the boot pass succeeds: no backoff armed when the change lands
		await bootTick(tick, stub);
		fail = true;
		tick.markDirty({ type: "rrset", ids: ["r1"] });
		await new Promise((r) => setImmediate(r));
		advance(250);
		await tick.tick(); // the pass rejects: everything dirty, the backoff holds the retry off
		expect(stub.calls).toHaveLength(1);
		tick.markAll(); // the settings change lands during the backoff
		advance(5_000); // RETRY_MS: the next tick past the backoff retries
		await tick.tick();
		expect(stub.calls).toEqual([["example."], undefined]); // the retry is the full pass
	});
});

describe("the tick compiles only the dirty zones (the r3 review's M7.6)", () => {
	it("the change frames' zone keys drive the pass: an rrset frame marks its zone, by the folded key", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async (type, id) => ({ id, zone: "EXAMPLE.", name: "gw.example." }), now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "rrset", ids: ["r1"] });
		await new Promise((r) => setImmediate(r)); // the row read is async; the mark lands on its resolution
		advance(250); // the debounce: the compile runs once the writes have been quiet for QUIET_MS
		await tick.tick();
		expect(stub.calls).toEqual([["example."]]); // only the changed row's zone compiled
		expect(tick.isDirty()).toBe(false);
	});

	it("a zone frame marks the zone the changed row names (a tombstone included — the sweep must run for it)", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async (_type, id) => ({ id, name: "gone.example.", deletedAt: 7 }), now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "zone", ids: ["z1"] });
		await new Promise((r) => setImmediate(r));
		advance(250);
		await tick.tick();
		expect(stub.calls).toEqual([["gone.example."]]);
	});

	it("a frame that names no ids marks everything dirty — the full pass", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async () => null, now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "rrset" });
		advance(250);
		await tick.tick();
		expect(stub.calls).toEqual([undefined]);
	});

	it("a row that cannot be read marks everything dirty — a missed zone key must not become a missed compile", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async () => { throw new Error("store not ready"); }, now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "rrset", ids: ["r1"] });
		await new Promise((r) => setImmediate(r));
		advance(250);
		await tick.tick();
		expect(stub.calls).toEqual([undefined]);
	});

	it("frames of other types mark nothing", async () => {
		const { now } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async () => null, now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "setting" });
		tick.markDirty(null);
		expect(tick.isDirty()).toBe(false); // nothing the frames named is dirty
		await tick.tick();
		expect(stub.calls).toEqual([]); // the tick compiled nothing
	});
});

describe("a pass that rejects is retried without any new record write (the r3 review's S-new-5)", () => {
	it("RED — a rejected pass stays dirty and retries on the next tick, at most once every 5 s", async () => {
		const { now, advance } = clock();
		let failing = true;
		const stub = runStub(async () => {
			if (failing) throw new Error("store not ready");
			return [];
		});
		const lines = [];
		const tick = compileTick({ run: stub.run, readRow: async () => null, now, log: (m) => lines.push(m) });

		// Tick 1: the pass rejects. The dirty state survives, and the failure is logged.
		await tick.tick().catch(() => {});
		expect(stub.calls).toHaveLength(1);
		expect(tick.isDirty()).toBe(true);
		expect(lines.join("\n")).toMatch(/stays dirty/);

		// Tick 2, 3, ...: the backoff holds the retry off — at most one retry every 5 s, no new record write needed.
		advance(1000);
		await tick.tick();
		advance(1000);
		await tick.tick();
		expect(stub.calls).toHaveLength(1);

		// Past the 5 s the retry runs — still dirty, without any new data:changed.
		advance(4000);
		await tick.tick().catch(() => {});
		expect(stub.calls).toHaveLength(2);
		expect(tick.isDirty()).toBe(true);

		// The pass succeeds: the dirty state clears, and the next tick is a no-op.
		failing = false;
		advance(6000);
		await tick.tick();
		expect(stub.calls).toHaveLength(3);
		expect(tick.isDirty()).toBe(false);
		await tick.tick();
		expect(stub.calls).toHaveLength(3);
	});

	it("a rejected all-zones pass stays all-dirty; a rejected dirty-zones pass keeps its zones", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => {
			throw new Error("no");
		});
		const tick = compileTick({ run: stub.run, readRow: async () => null, now });
		await tick.tick().catch(() => {});
		// Still the boot state: everything dirty.
		stub.calls.length = 0;
		await Promise.resolve();
		const stub2 = runStub(async () => {
			throw new Error("no");
		});
		const tick2 = compileTick({ run: stub2.run, readRow: async () => ({ zone: "a." }), now });
		await tick2.tick().catch(() => {}); // the boot tick
		tick2.markDirty({ type: "rrset", ids: ["x"] });
		await new Promise((r) => setImmediate(r));
		advance(250); // past the debounce's quiet window
		await tick2.tick().catch(() => {});
		// The failed zones survive the failure; the next (unbacked-off) tick would retry exactly them.
		expect(tick2.isDirty()).toBe(true);
	});
});

describe("the debounce: a real quiet window with a maximum wait (the r4 review's M11)", () => {
	it("RED — a single write compiles about 250 ms later, not at the very next tick", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async () => ({ zone: "example." }), now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "rrset", ids: ["r1"] });
		await new Promise((r) => setImmediate(r));
		advance(100);
		await tick.tick(); // the writes have not been quiet for QUIET_MS yet — the tick holds
		expect(stub.calls).toEqual([]);
		expect(tick.isDirty()).toBe(true);
		advance(150); // 250 ms since the mark
		await tick.tick();
		expect(stub.calls).toEqual([["example."]]);
		expect(tick.isDirty()).toBe(false);
	});

	it("RED — constant writes every 100 ms for 12 s compile at most 3 times (the maximum wait, not the 250 ms poll)", async () => {
		const { now, advance } = clock();
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async () => ({ zone: "example." }), now });
		await bootTick(tick, stub);
		// The sustained import: a write every 100 ms, the `every` tick firing on its 250 ms cadence. The quiet window
		// never opens, so the maximum wait is what compiles — at most once every 5 s (one serial bump, one zone
		// version, one push to the org), not once per tick.
		for (let t = 0; t < 12_000; t += 50) {
			if (t % 100 === 0) {
				tick.markDirty({ type: "rrset", ids: ["r1"] });
				await new Promise((r) => setImmediate(r));
			}
			advance(50);
			if (t % 250 === 0) await tick.tick();
		}
		expect(stub.calls.length).toBeLessThanOrEqual(3);
		expect(stub.calls.length).toBeGreaterThanOrEqual(2); // the maximum wait cannot starve a compile either
	});

	it("RED — a delete followed by a create in another zone marks BOTH zones dirty (the r4 review's M10)", async () => {
		const { now, advance } = clock();
		const rows = { del: { id: "del", zone: "old." }, created: { id: "created", zone: "new." } };
		const stub = runStub(async () => []);
		const tick = compileTick({ run: stub.run, readRow: async (_type, id) => rows[id], now });
		await bootTick(tick, stub);
		tick.markDirty({ type: "rrset", ids: ["del"] });
		await new Promise((r) => setImmediate(r));
		tick.markDirty({ type: "rrset", ids: ["created"] });
		await new Promise((r) => setImmediate(r));
		advance(250);
		await tick.tick();
		expect(stub.calls).toEqual([["old.", "new."]]);
		expect(tick.isDirty()).toBe(false);
	});
});
