/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-recompile-job.test.vitest.mjs
 *	@Date: 2026-12-23T12:00:00-08:00 (1798056000)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T12:00:00-08:00 (1798056000)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `recompile()` asks the 250 ms job for its pass (CLDMV/digby#85, #73, #92), on a composed host with sqlite and
 * transactions on (tests/helpers/recompile-host.mjs). Each row has a host of its own.
 *
 * `h.t.api.zones.recompile()` is a call with no caller, outside every action; `h.act("recompile", [], who)` is a command of `who`.
 */

import { describe, expect, it } from "vitest";
import { ADMIN, nap, outcome, turn, withHost } from "./helpers/recompile-host.mjs";

const ALPHA = "alpha.example.com.";
const BRAVO = "bravo.example.com.";
const GONE = "gone.example.com.";
const NEW = "new.example.com.";
/** The short action deadline of the rows that let one pass. */
const SHORT = 3000;
const USER = { sub: "p_user", email: "user@example.com", deviceId: "d_user", isAdmin: false, roles: [] };
const READ_ONLY = { ...ADMIN, readOnly: true };
const AI = { ...ADMIN, mcp: { connectionId: "c_1", client: "example" } };

const row = (title, actions, body) => it(title, () => withHost(actions, body), 120_000);
const left = (h, zone) => ({ zone: h.zone(zone) !== undefined, records: h.rrsets(zone).length });

describe("recompile() through the 250 ms job", () => {
	row("row 1: an administrator's recompile of a changed zone saves its serial", {}, async (h) => {
		await h.ready(ALPHA);
		const before = h.serial(ALPHA);
		await h.addHost(ALPHA, "r1");
		const entry = (await h.act("recompile")).find((r) => r.zone === ALPHA);
		expect(entry, "R1: the entry of the changed zone").toMatchObject({ ok: true });
		expect(h.serial(ALPHA), "R1: the serial is stored").toBe(entry.serial);
		expect(entry.serial).toBeGreaterThan(before);
	});

	row("row 2: an administrator's own write of a serial is still refused", {}, async (h) => {
		await h.ready(ALPHA);
		const zone = h.zone(ALPHA);
		const mutation = { recordType: "zone", op: "update", id: zone.id, fields: { serial: zone.serial + 7 }, ifRevision: zone.rowVersion, base: { ...zone } };
		const out = await outcome(h.act("probe.apply", [mutation]));
		expect(out.error?.code ?? out.value?.status, "R2: the serial write is refused").toBe("SERIAL_SERVER_WRITTEN");
		expect(h.serial(ALPHA)).toBe(zone.serial);
	});

	row("row 3: a restore that lands at the clean-up's first delete keeps its zone and records", {}, async (h) => {
		await h.ready(GONE);
		const records = h.rrsets(GONE).length;
		const snap = await h.snapshot();
		await h.drop(GONE);
		expect(h.rrsets(GONE)).toHaveLength(records);
		const gate = h.firstDelete();
		const run = outcome(h.t.api.zones.recompile());
		await gate.reached;
		await h.restore(snap);
		gate.go();
		const out = await run;
		expect(left(h, GONE), "R3: the restored zone and records stay").toEqual({ zone: true, records });
		expect(out.error).toBeUndefined();
		// The clean-up's own action is started again after the restore, so nothing about the zone is reported as failed.
		expect(
			out.value.filter((entry) => entry.zone === GONE && !entry.ok),
			"R3: the clean-up started again and reports no failure"
		).toEqual([]);
	});

	row("row 4: a restore that lands after the pass's reads and before the clean-up keeps its records", {}, async (h) => {
		await h.ready(GONE);
		const records = h.rrsets(GONE).length;
		const snap = await h.snapshot();
		await h.drop(GONE);
		const gate = h.hold("query", ([type]) => type === "rrset", { after: true });
		const run = outcome(h.t.api.zones.recompile());
		await gate.reached;
		await h.restore(snap);
		gate.go();
		const out = await run;
		expect(left(h, GONE), "R4: the restored zone and records stay").toEqual({ zone: true, records });
		expect(out.error).toBeUndefined();
	});

	row("row 5: after a save, recompile is refused and memory never has the unsaved record", {}, async (h) => {
		await h.ready(ALPHA);
		const failed = await outcome(h.act("probe.undo", [h.host(ALPHA, "r5")], null));
		expect(globalThis.__zonesRefused, "R5: recompile is refused after the write").toBe("RECOMPILE_AFTER_WRITE");
		expect(h.inMemory(ALPHA, "r5"), "R5: memory lacks the record").toBe(false);
		expect(failed.error?.message).toContain("the caller fails after its recompile");
		expect(h.stored(ALPHA, "r5")).toBe(false);
	});

	row("row 6: a serial write that fails at its deadline leaves the first zone saved and in memory, the second in neither", { deadlineMs: SHORT }, async (h) => {
		await h.ready(ALPHA, BRAVO);
		const before = { [ALPHA]: h.serial(ALPHA), [BRAVO]: h.serial(BRAVO) };
		await h.addHost(ALPHA, "r6");
		await h.addHost(BRAVO, "r6");
		const written = [];
		const gate = h.hold("applyMutation", ([m]) => m?.op === "upsert" && m?.recordType === "zone" && written.push(m.id) === 2);
		const run = outcome(h.t.api.zones.recompile());
		await gate.reached;
		// The pass goes on by itself once the held write's action has passed its deadline; the wait is only a bound.
		await Promise.race([run, nap(SHORT * 2)]);
		gate.go();
		await run;
		const ids = { [h.zone(ALPHA).id]: ALPHA, [h.zone(BRAVO).id]: BRAVO };
		const [first, second] = written.map((id) => ids[id]);
		expect(h.serial(second), "R6: the second zone's serial is not stored").toBe(before[second]);
		expect(h.inMemory(second, "r6"), "R6: the second zone is not in memory").toBe(false);
		expect(h.serial(first), "R6: the first zone's serial is stored").toBeGreaterThan(before[first]);
		expect(h.state.snapshotOf(first).serial).toBe(h.serial(first));
		expect(h.inMemory(first, "r6")).toBe(true);
	});

	row("row 7: a recompile while a tick holds the database after a due zone: both finish with no deadline error", {}, async (h) => {
		await h.ready(ALPHA);
		await h.addHost(ALPHA, "r7");
		// A new private zone is due at once: the tick's pass of the due zones writes it, then queues its ordinary pass.
		await h.create(NEW, { visibility: "private" });
		await h.quiet();
		const gate = h.hold("applyMutation", ([m]) => m?.op === "upsert" && m?.recordType === "zone", { after: true });
		const tick = outcome(h.tick());
		await gate.reached;
		const run = outcome(h.t.api.zones.recompile());
		await h.asked;
		await turn();
		gate.go();
		const [ticked, answered] = await Promise.all([tick, run]);
		expect(
			h.lines.filter((line) => /passed its deadline|was rolled back/.test(line)),
			"R7: no deadline error"
		).toEqual([]);
		expect(ticked.error).toBeUndefined();
		expect(answered.error).toBeUndefined();
		expect(Number.isInteger(h.serial(NEW))).toBe(true);
		expect(h.inMemory(ALPHA, "r7")).toBe(true);
	});

	row("row 8: only an administrator who is not read-only and not an AI connection may compile", {}, async (h) => {
		await h.ready(ALPHA);
		const reads = h.countZoneReads();
		const answer = async (who) => {
			const out = await outcome(h.act("recompile", [], who));
			return out.error ? out.error.code : "answered";
		};
		expect(await answer(USER), "R8: a non-administrator is refused").toBe("PERMISSION_DENIED");
		expect(await answer(READ_ONLY), "R8: a read-only administrator is refused").toBe("read-only");
		// Refused until the gateway has permission settings for each key (CLDMV/rummage#757).
		expect(await answer(AI), "R8: an AI connection is refused").toBe("PERMISSION_DENIED");
		expect(reads.n, "R8: no pass ran").toBe(0);
		expect(await answer(ADMIN)).toBe("answered");
		expect(reads.n).toBeGreaterThan(0);
	});

	row("row 9: a privacy save during the pass keeps its hold", {}, async (h) => {
		await h.ready(ALPHA);
		const gate = h.hold("query", ([type]) => type === "rrset", { after: true });
		const run = outcome(h.t.api.zones.recompile());
		await gate.reached;
		await h.set({ name: ALPHA, visibility: "private" });
		const held = h.state.heldNow();
		expect(held.map((hold) => hold.zone)).toEqual([ALPHA]);
		gate.go();
		expect((await run).error).toBeUndefined();
		expect(h.state.heldNow(), "R9: the hold is still there").toEqual(held);
	});

	row("row 10: a clean-up that is not saved leaves the records and the snapshot, and the zone is reported not ok", { deadlineMs: SHORT }, async (h) => {
		await h.ready(GONE);
		const records = h.rrsets(GONE).length;
		await h.drop(GONE);
		const gate = h.firstDelete();
		const run = outcome(h.act("recompile"));
		await gate.reached;
		const out = await run;
		gate.go();
		await h.drain();
		expect(h.state.snapshotOf(GONE), "R10: the snapshot stays").not.toBeNull();
		expect(h.rrsets(GONE), "R10: the records stay").toHaveLength(records);
		expect(out.value, "R10: the zone is reported not ok").toContainEqual(expect.objectContaining({ zone: GONE, ok: false }));
	});

	row("row 11: a request during a tick's second attempt: the third runs the tick, and the request gets its own pass", {}, async (h) => {
		await h.ready(ALPHA);
		await h.addHost(ALPHA, "r11");
		await h.quiet();
		h.passes.length = 0;
		const isSerialWrite = ([m]) => m?.op === "upsert" && m?.recordType === "zone";
		const first = h.hold("applyMutation", isSerialWrite);
		let second;
		let run;
		// Each held serial write is made to conflict by a save from here (not from inside the held action). The tick's debounce
		// has to be quiet again when the job's action starts over, hence the wait before the write goes on.
		const saves = [
			first.reached.then(async () => {
				second = h.hold("applyMutation", isSerialWrite);
				await h.addHost(ALPHA, "r11-a");
				await h.quiet();
				first.go();
				await second.reached;
				run = outcome(h.t.api.zones.recompile());
				await h.asked;
				await h.addHost(ALPHA, "r11-b");
				await h.quiet();
				second.go();
			})
		];
		const ticks = [outcome(h.tick())];
		await Promise.all(saves);
		await Promise.all(ticks);
		const out = await run;
		expect(h.passes.slice(0, 4), "R11: the request got its own pass").toEqual([
			{ request: false, writing: false },
			{ request: false, writing: false },
			{ request: false, writing: true },
			{ request: true, writing: false }
		]);
		expect(out.value).toContainEqual(expect.objectContaining({ zone: ALPHA, ok: true }));
	});

	row("row 12: a settings read that fails rejects the call, and the snapshots stay", {}, async (h) => {
		await h.ready(ALPHA);
		const before = h.state.snapshotOf(ALPHA);
		globalThis.__zonesSettingsFault = true;
		const out = await outcome(h.t.api.zones.recompile());
		globalThis.__zonesSettingsFault = false;
		expect(out.error?.message ?? "answered", "R12: the call is rejected").toContain("settings store not ready");
		expect(h.state.snapshotOf(ALPHA)).toBe(before);
	});

	row("row 13: an action cannot save after recompile()", {}, async (h) => {
		await h.ready(ALPHA);
		const out = await h.act("probe.sealed", [h.host(ALPHA, "r13")]);
		expect(out.saved, "R13: the later save is refused").toBe(false);
		expect(out.codes).toContain("io-sealed");
		expect(h.stored(ALPHA, "r13")).toBe(false);
	});

	row("row 14: the push goes out on the run after the one whose pass finished", {}, async (h) => {
		await h.ready(ALPHA);
		const before = h.serial(ALPHA);
		await h.addHost(ALPHA, "r14");
		await h.quiet();
		await h.tick();
		await h.until(() => h.serial(ALPHA) > before, h.tick, "the tick's pass");
		await h.drain();
		expect(h.pushes.length, "R14: nothing goes out on the run of the pass").toBe(0);
		await h.tick();
		await h.drain();
		expect(h.pushes.length, "R14: the next run sends it").toBe(1);
	});
});
