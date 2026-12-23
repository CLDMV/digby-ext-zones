/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-holds.test.vitest.mjs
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
 * @fileoverview The privacy switch over the composed host, with the real server, sqlite and transactions (CLDMV/digby#13,
 * section 4.7; rows 9.22 to 9.25, 9.27, 9.28, 9.30, 9.31, 9.36, and the two saves at once). There is no listener yet, so "a query
 * from outside" is the server's own index with the engine's `answer`, asked at every point a row names and never allowed to carry
 * the old address. The pass queue or a store write is held where a row needs the state between two steps, so the host's own 250 ms
 * timer can't compile and push in between.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { activeHolds } from "../src/lib/holds.mjs";
import { heldNow } from "../src/lib/state.mjs";
import { ADMIN, OK, REFUSED, SERVFAIL, SOA, serverDir, startHost, uuid } from "./helpers/holds-host.mjs";

const OLD = "203.0.113.9";
let h;
beforeAll(async () => {
	h = await startHost();
}, 300_000);
afterEach(() => h.reset());
afterAll(() => h?.t.close());

const visibilityOn = (id, visibility) => ({ recordType: "zone", op: "update", id, fields: { visibility } });
const touches = (m) => m?.recordType === "zone" && m?.fields?.visibility !== undefined;
const www = (zone) => `www.${zone}`;
const zonesId = () =>
	h.t.hostEvents
		.filter((e) => e.event === "ext:activated")
		.map((e) => e.payload?.id)
		.find((x) => /(^|\.)zones$/.test(x ?? ""));

describe("the privacy save: the old address never goes outside (rows 9.22, 9.23)", () => {
	it("9.22 before; inside the action after validate; right after the save; after the next pass and push: the address, SERVFAIL, SERVFAIL, no zone. The LAN gets the address at every point", async () => {
		const Z = "s22.example.com.";
		await h.makeZone(Z);
		expect(h.hasAddress(h.ask("outside", www(Z)), OLD)).toBe(true);
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
		const store = h.gateWrite(touches);
		const queue = h.holdQueue();
		const save = h.applyAs(visibilityOn(h.ids[Z], "private"));
		await store.reached;
		// Inside the action: validate has run, the hold is in place, nothing is written.
		expect(h.heldOf(Z)).toBe("outside");
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
		store.go();
		await save;
		expect(h.heldOf(Z)).toBe("outside");
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
		queue();
		await h.untilEnded(Z, [[www(Z), OLD]]);
		const after = h.ask("outside", www(Z));
		expect(after.rcode).toBe(REFUSED);
		expect(after.answers).toEqual([]);
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
	}, 180_000);

	it("9.22 record.set (the leaf the editor calls) is a transaction too: the privacy save is held, not refused NO_TRANSACTION", async () => {
		const Z = "s22b.example.com.";
		await h.makeZone(Z);
		const queue = h.holdQueue();
		await h.set({ name: Z, kind: "primary", soa: SOA, defaultTtl: 3600, visibility: "private" });
		expect(h.heldOf(Z)).toBe("outside");
		h.outsideNever(www(Z), OLD);
		queue();
		await h.untilEnded(Z, [[www(Z), OLD]]);
	}, 180_000);

	it("9.23 the save rolled back (a refused item after it): the hold is open inside the action, then released; the old version is there for everyone and nothing is left to settle", async () => {
		const Z = "s23a.example.com.";
		await h.makeZone(Z);
		const store = h.gateWrite(touches);
		const queue = h.holdQueue();
		const batch = h
			.applyAs({
				recordType: "zone",
				op: "batch",
				items: [
					{ op: "update", id: h.ids[Z], fields: { visibility: "private" } },
					{ op: "update", id: h.ids[Z], fields: { defaultTtl: -1 } }
				]
			})
			.then(
				() => "applied",
				(err) => err?.code ?? "refused"
			);
		await store.reached;
		expect(h.opens(Z)).toMatchObject([{ zone: Z, everyone: false }]);
		expect(h.heldOf(Z)).toBe("outside");
		h.outsideNever(www(Z), OLD);
		store.go();
		expect(await batch).not.toBe("applied");
		// The release runs after the gate is free: wait for it.
		await h.until(() => h.opens(Z).length, 0, { timeout: 20_000, interval: 50 });
		expect(h.heldOf(Z)).toBe(null);
		expect(heldNow()).toEqual([]);
		expect(h.hasAddress(h.ask("outside", www(Z)), OLD)).toBe(true);
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
		queue();
	}, 180_000);

	it("9.23 a create of a name that exists is refused (by the rules or the unique check): no hold is left behind and the zone is served as it was", async () => {
		const Z = "s23b.example.com.";
		await h.makeZone(Z);
		const out = await h
			.applyAs({ recordType: "zone", op: "create", id: uuid(), fields: { name: Z, kind: "primary", soa: SOA, defaultTtl: 3600 } })
			.then(
				() => "applied",
				(err) => err?.code ?? "refused"
			);
		expect(out).not.toBe("applied");
		await h.until(() => h.opens(Z).length, 0, { timeout: 20_000, interval: 50 });
		expect(h.heldOf(Z)).toBe(null);
		expect(h.hasAddress(h.ask("outside", www(Z)), OLD)).toBe(true);
	}, 180_000);

	it("9.23 a save based on an old revision (a conflict) and then the same save repeated: no hold is left, and the second one switches the zone", async () => {
		const Z = "s23c.example.com.";
		await h.makeZone(Z);
		const seen = (await h.t.api.zones.get(Z)).rowVersion;
		await h.applyAs({ recordType: "zone", op: "update", id: h.ids[Z], fields: { defaultTtl: 3601 } });
		const first = await h.applyAs({ ...visibilityOn(h.ids[Z], "private"), ifRevision: seen }).then(
			() => "applied",
			() => "refused"
		);
		// A save with a stale revision is a conflict: it is refused, its hold is released and nothing was switched.
		expect(first).toBe("refused");
		await h.until(() => h.opens(Z).length, 0, { timeout: 20_000, interval: 50 });
		expect(h.hasAddress(h.ask("outside", www(Z)), OLD)).toBe(true);
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		expect(h.heldOf(Z)).toBe("outside");
		h.outsideNever(www(Z), OLD);
		await h.untilEnded(Z, [[www(Z), OLD]]);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
	}, 180_000);
});

describe("the hold against a pass and a push in flight (rows 9.24, 9.25)", () => {
	it("9.24 the save lands while a pass that read the old record is held: outside gets nothing at every point, and the zone ends private", async () => {
		const Z = "s24a.example.com.";
		await h.makeZone(Z);
		// A pass that is not inside the job's action (a recompile) is not restarted by a commit that lands meanwhile, so it really goes on
		// with the record it read: the case this row is about. (The job's own pass would be rolled back and run again by rummage.)
		let mine = false;
		const pass = h.gateWrite((m) => mine && h.isServing(m));
		await h.set({ zone: Z, name: www(Z), type: 1, records: [{ address: "203.0.113.11" }] });
		mine = true;
		const running = h.barrier();
		void running.catch(() => {}); // a failure is reported where it is awaited below
		await h.waitFor(pass.reached, "the recompile's serial write of the zone to reach the store");
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		expect(h.heldOf(Z)).toBe("outside");
		for (const address of [OLD, "203.0.113.11"]) h.outsideNever(www(Z), address);
		pass.go();
		await h.waitFor(running, "the held recompile to finish");
		for (const address of [OLD, "203.0.113.11"]) h.outsideNever(www(Z), address);
		const number = h.opens(Z)[0]?.number;
		await h.untilEnded(Z, [
			[www(Z), OLD],
			[www(Z), "203.0.113.11"]
		]);
		expect(h.pushes.some((p) => p.settled.includes(number))).toBe(true);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
	}, 180_000);

	it("9.24 two saves in a row, private and back: both holds end with the version of the second save", async () => {
		const Z = "s24c.example.com.";
		await h.makeZone(Z);
		const queue = h.holdQueue();
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		await h.applyAs(visibilityOn(h.ids[Z], "auto"));
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		const numbers = h.opens(Z).map((hold) => hold.number);
		expect(numbers).toHaveLength(2);
		queue();
		const before = h.pushes.length;
		await h.untilEnded(Z, []);
		const named = h.pushes.slice(before).flatMap((p) => p.settled);
		for (const number of numbers) expect(named).toContain(number);
		// Back to automatic: the zone has a public address again and goes outside again.
		expect(h.hasAddress(h.ask("outside", www(Z)), OLD)).toBe(true);
	}, 180_000);

	it("9.25 the push is refused after a privacy save, then accepted: held until the accepted push, outside never gets the address", async () => {
		const Z = "s25a.example.com.";
		await h.makeZone(Z);
		const queue = h.holdQueue();
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		const number = h.opens(Z)[0].number;
		h.refuseNext();
		queue();
		await h.untilEnded(Z, [[www(Z), OLD]]);
		expect(h.pushes.some((p) => p.settled.includes(number))).toBe(true);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
	}, 180_000);

	it("9.25 the store fails for the zone's serial write in the pass: the hold stays; when the store works the next pass ends it", async () => {
		const Z = "s25b.example.com.";
		await h.makeZone(Z);
		const queue = h.holdQueue();
		await h.set({ zone: Z, name: www(Z), type: 1, records: [{ address: "203.0.113.12" }] });
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		h.ctl.failWrite = (m) => h.isServing(m) && m.id === h.ids[Z];
		queue();
		for (let i = 0; i < 3; i++) {
			await h.fire();
			await h.barrier().then(
				() => undefined,
				() => undefined
			);
			expect(h.opens(Z).length).toBe(1);
			h.outsideNever(www(Z), OLD);
			h.outsideNever(www(Z), "203.0.113.12");
		}
		h.ctl.failWrite = null;
		await h.untilEnded(Z, [
			[www(Z), OLD],
			[www(Z), "203.0.113.12"]
		]);
	}, 180_000);
});

describe("a zone the server doesn't have, and an activation in between (rows 9.26, 9.28)", () => {
	it("9.26 a create of a new name holds a name the server doesn't have, marks nothing, and the first push that has the zone ends it", async () => {
		const Z = "s26.example.com.";
		const queue = h.holdQueue();
		await h.set({ name: Z, kind: "primary", soa: SOA, defaultTtl: 3600 });
		expect(h.opens(Z)).toMatchObject([{ zone: Z, everyone: true }]);
		expect(h.index().zones.has(Z)).toBe(false);
		queue();
		await h.untilEnded(Z, []);
	}, 180_000);

	it("9.28 a hold in place, then zones switched off and on: the hold stays and outside gets nothing; a privacy save before the first push of the new activation is refused NOT_READY with nothing written; the first full push ends the hold and saves work again", async () => {
		const Z = "s28a.example.com.";
		const Y = "s28b.example.com.";
		await h.makeZone(Z);
		await h.makeZone(Y);
		const queue = h.holdQueue();
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		const id = zonesId();
		expect(id, "the ext-host activated zones under an id").toBeTruthy();
		expect((await h.t.setEnabled(id, false)).ok).toBe(true);
		// Switched off and not on again, this is where it would stay: the server keeps the hold, outside gets SERVFAIL, the LAN the old data.
		expect(h.opens(Z)).toHaveLength(1);
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
		expect((await h.t.setEnabled(id, true)).ok).toBe(true);
		const before = h.pushes.length;
		// The pass queue stays held until the refused save below is over: a push of the new activation before it would make the save succeed.
		expect(h.opens(Z)).toHaveLength(1);
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		const refused = await h.applyAs(visibilityOn(h.ids[Y], "private")).then(
			() => "applied",
			(err) => err?.code ?? "refused"
		);
		expect(refused).toBe("NOT_READY");
		expect((await h.t.api.zones.get(Y)).visibility ?? "auto").toBe("auto");
		queue();
		await h.nextPush(before);
		await h.until(() => h.opens(Z).length, 0, { timeout: 30_000, interval: 100 });
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
		await h.applyAs(visibilityOn(h.ids[Y], "private"));
		expect(h.heldOf(Y)).toBe("outside");
		await h.untilEnded(Y, [[www(Y), OLD]]);
	}, 240_000);

	it("9.28 zones switched off: the holds object stays in place and refuses a save that needs a hold, with nothing asked of the server; on again, activated and pushed, the same save is held", async () => {
		const Y = "s28c.example.com.";
		await h.makeZone(Y);
		const id = zonesId();
		expect((await h.t.setEnabled(id, false)).ok).toBe(true);
		// The leaves are still mounted for a moment after deactivate, and this is what they find there, through the same object they ask.
		// The row after this one drives a save into that moment.
		const stopped = activeHolds();
		expect(stopped).not.toBe(null);
		const asked = h.opens(Y).length;
		const current = { name: Y, kind: "primary", visibility: "auto" };
		await expect(stopped.zoneWrite({ mutation: { op: "update" }, current, fields: { visibility: "private" } })).rejects.toMatchObject({
			code: "NOT_READY"
		});
		await expect(
			stopped.zoneWrite({ mutation: { op: "create" }, current: null, fields: { name: "s28d.example.com.", kind: "primary" } })
		).rejects.toMatchObject({
			code: "NOT_READY"
		});
		expect(h.opens(Y)).toHaveLength(asked);
		expect(activeHolds()).toBe(stopped);
		const before = h.pushes.length; // nothing is pushed while zones is off, so the next push is the new activation's
		expect((await h.t.setEnabled(id, true)).ok).toBe(true);
		await h.until(() => activeHolds() !== stopped, true, { timeout: 30_000, interval: 100 });
		await h.nextPush(before);
		await h.applyAs(visibilityOn(h.ids[Y], "private"));
		expect(h.heldOf(Y)).toBe("outside");
		await h.untilEnded(Y, [[www(Y), OLD]]);
	}, 240_000);

	it("9.28 a privacy save whose validate is under way when zones is switched off is refused NOT_READY: nothing is written and nothing asked of the server", async () => {
		const Y = "s28e.example.com.";
		await h.makeZone(Y);
		const id = zonesId();
		const queue = h.holdQueue();
		const read = h.gateRead(([type, where]) => type === "rrset" && where?.zone === Y);
		const save = h.applyAs(visibilityOn(h.ids[Y], "private")).then(
			() => "applied",
			(err) => err?.code ?? `refused: ${err?.message}`
		);
		await h.waitFor(read.reached, "the save's validate to read the zone's records");
		expect((await h.waitFor(h.t.setEnabled(id, false), "zones to be switched off")).ok).toBe(true);
		read.go();
		expect(await h.waitFor(save, "the save's answer")).toBe("NOT_READY");
		expect(h.opens(Y)).toHaveLength(0);
		expect(h.heldOf(Y)).toBe(null);
		queue();
		const before = h.pushes.length;
		expect((await h.t.setEnabled(id, true)).ok).toBe(true);
		await h.nextPush(before);
		expect((await h.t.api.zones.get(Y)).visibility ?? "auto").toBe("auto");
		expect(h.hasAddress(h.ask("outside", www(Y)), OLD), "the zone is still public, as stored").toBe(true);
	}, 240_000);

	it("9.27 digby's rummage.config.mjs has actions.transactions on", () => {
		const text = readFileSync(path.resolve(path.dirname(serverDir), "digby", "src", "rummage.config.mjs"), "utf8");
		expect(text).toMatch(/actions:\s*\{[^}]*transactions:\s*true/);
	});
});

describe("a pass between validate and the commit, or not covering the zone (rows 9.30, 9.31)", () => {
	it("9.30 a privacy save lands between the tick and its pass, the zone not on that pass's list: the push of that pass doesn't give the old address outside at any point", async () => {
		const A = "s30a.example.com.";
		const B = "s30b.example.com.";
		await h.makeZone(A);
		await h.makeZone(B);
		// No mark of B's creation is left, so B isn't on the next pass's list for that reason.
		await h.quiet();
		const queue = h.holdQueue();
		await h.set({ zone: A, name: www(A), type: 1, records: [{ address: "203.0.113.30" }] });
		// The tick's pass is WAITING in the queue now (queuePass answers at that moment, not when the pass is done): it has A on its list.
		const pass = await h.queuePass();
		await h.applyAs(visibilityOn(h.ids[B], "private"));
		expect(h.heldOf(B)).toBe("outside");
		const number = h.opens(B)[0]?.number;
		expect(number).toBeTypeOf("number");
		h.outsideNever(www(B), OLD);
		const before = h.pushes.length;
		const reading = h.nextList();
		queue();
		const listed = await h.waitFor(reading, "the waiting pass to make its keyed reads");
		// The waiting pass has A on its list and not B. B's own pass comes after it: in the next tick, or at once when B's save made the action restart.
		expect(listed, "the list of the waiting pass").toEqual([A]);
		await h.waitFor(pass.done, "the waiting pass of zone A to finish");
		h.outsideNever(www(B), OLD);
		// The push that brings A's new version.
		await h.untilServes("outside", www(A), "203.0.113.30");
		h.outsideNever(www(B), OLD);
		// B's hold is not in the push of A's pass: it ends only with a push that follows B's own pass.
		await h.untilEnded(B, [[www(B), OLD]]);
		expect(h.pushes.slice(before).some((p) => p.settled.includes(number))).toBe(true);
		expect(h.ask("outside", www(B)).rcode).toBe(REFUSED);
	}, 180_000);

	it("9.31 a pass starts after validate and before the commit, for a zone never pushed: its push brings the old version, held; no reply outside carries the old data", async () => {
		const N = "s31a.example.com.";
		const queue = h.holdQueue();
		const made = await h.set({ name: N, kind: "primary", soa: SOA, defaultTtl: 3600 });
		h.ids[N] = made.record.id;
		await h.set({ zone: N, name: N, type: 2, records: [{ target: "ns1.example.com." }] });
		await h.set({ zone: N, name: www(N), type: 1, records: [{ address: OLD }] });
		const store = h.gateWrite(touches);
		const save = h.applyAs(visibilityOn(h.ids[N], "private"));
		await store.reached;
		// Validate has run and the hold is open, the commit has not happened: the pass goes now.
		queue();
		// The push that brings the zone N (not any push: one from a pass that ran before N had its records would do for nextPush).
		await h.until(
			async () => {
				await h.fire();
				return h.index()?.zones.has(N) === true;
			},
			true,
			{ timeout: 30_000, interval: 100 }
		);
		expect(h.index().zones.has(N)).toBe(true);
		expect(h.heldOf(N)).not.toBe(null);
		h.outsideNever(www(N), OLD);
		store.go();
		await save;
		h.outsideNever(www(N), OLD);
		await h.untilEnded(N, [[www(N), OLD]]);
		expect(h.ask("outside", www(N)).rcode).toBe(REFUSED);
	}, 180_000);

	it("9.31 a zone deleted and created again as private in one action: no reply outside or inside carries the old data while the switch is made", async () => {
		const F = "s31b.example.org.";
		const made = await h.set({ name: F, kind: "forward", forward: { to: ["203.0.113.53"], views: ["*"] } });
		h.ids[F] = made.record.id;
		await h.untilEnded(F, []);
		const queue = h.holdQueue();
		await h.applyAs({
			recordType: "zone",
			op: "batch",
			items: [
				{ op: "delete", id: h.ids[F] },
				{
					op: "create",
					id: uuid(),
					fields: { name: F, kind: "forward", forward: { to: ["203.0.113.53"], views: ["*"] }, visibility: "private" }
				}
			]
		});
		expect(h.heldOf(F)).not.toBe(null);
		// While the hold is open a client outside is refused for the name, whatever the zone's old shape was.
		expect(h.ask("outside", `www.${F}`).rcode).toBe(SERVFAIL);
		queue();
		await h.untilEnded(F, []);
		expect(h.ask("outside", `www.${F}`).rcode).not.toBe(OK);
		expect(h.index().zones.get(F)?.hidden).toBe(true);
	}, 180_000);
});

describe("the zone loses its last public address and its NS record (row 9.36)", () => {
	it("9.36 together: older with lan, LAN served, outside SERVFAIL and never the old address; the NS added again: private, no zone outside", async () => {
		const Z = "s36.example.com.";
		await h.makeZone(Z);
		const ns = (await h.t.api.zones.get(Z)).rrsets.find((r) => r.type === 2);
		const queue = h.holdQueue();
		await h.applyAs({
			recordType: "rrset",
			op: "batch",
			items: [
				{ op: "delete", id: h.ids[www(Z)] },
				{ op: "delete", id: ns.id }
			]
		});
		expect(h.heldOf(Z)).toBe("outside");
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		queue();
		await h.until(
			async () => {
				await h.fire();
				await h.barrier();
				h.outsideNever(www(Z), OLD);
				return h.opens(Z).length;
			},
			0,
			{ timeout: 30_000, interval: 100 }
		);
		// The zone has no usable NS now: its last good version serves the LAN only, and outside never gets the old address.
		expect(h.hasAddress(h.ask("lan", www(Z)), OLD)).toBe(true);
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		await h.set({ zone: Z, name: Z, type: 2, records: [{ target: "ns1.example.com." }] });
		await h.until(
			async () => {
				await h.fire();
				await h.barrier();
				h.outsideNever(www(Z), OLD);
				return h.ask("outside", www(Z)).rcode;
			},
			REFUSED,
			{ timeout: 30_000, interval: 100 }
		);
	}, 180_000);
});

describe("two saves at once (rummage restarts the second action)", () => {
	it("each deletes one of the two public addresses and both have read before either writes: the restarted one sees the other's commit, one hold is placed and one is settled", async () => {
		const Z = "s2.example.com.";
		await h.makeZone(Z, { extra: [["b", "203.0.113.20"]] });
		const queue = h.holdQueue();
		const first = h.gateWrite((m) => m?.op === "delete" && m?.id === h.ids[www(Z)]);
		const one = h.applyAs({ recordType: "rrset", op: "delete", id: h.ids[www(Z)] });
		await first.reached;
		// The second save reads, validates (the first address is still there: no hold) and commits while the first waits at the store.
		await h.applyAs({ recordType: "rrset", op: "delete", id: h.ids[`b.${Z}`] });
		expect(h.opens(Z)).toHaveLength(0);
		const before = h.pushes.length;
		first.go();
		await one;
		expect(h.opens(Z)).toHaveLength(1);
		expect(h.heldOf(Z)).toBe("outside");
		for (const address of [OLD, "203.0.113.20"]) h.outsideNever(www(Z), address);
		h.outsideNever(`b.${Z}`, "203.0.113.20");
		queue();
		await h.untilEnded(Z, [
			[www(Z), OLD],
			[`b.${Z}`, "203.0.113.20"]
		]);
		expect(h.pushes.slice(before).flatMap((p) => p.settled)).toHaveLength(1);
	}, 180_000);

	it("9.36 one after the other: the last public address goes (private, held, then no zone outside), then the NS goes: outside never gets the old address", async () => {
		const Z = "s36b.example.com.";
		await h.makeZone(Z);
		const ns = (await h.t.api.zones.get(Z)).rrsets.find((r) => r.type === 2);
		const queue = h.holdQueue();
		await h.applyAs({ recordType: "rrset", op: "delete", id: h.ids[www(Z)] });
		expect(h.heldOf(Z)).toBe("outside");
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		queue();
		await h.untilEnded(Z, [[www(Z), OLD]]);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
		await h.applyAs({ recordType: "rrset", op: "delete", id: ns.id });
		await h.until(
			async () => {
				await h.fire();
				await h.barrier();
				h.outsideNever(www(Z), OLD);
				return h.opens(Z).length;
			},
			0,
			{ timeout: 30_000, interval: 100 }
		);
		expect(h.outsideNever(www(Z), OLD).rcode).not.toBe(OK);
	}, 180_000);
});

describe("the conflict restart, a save the store refuses, a push whose answer is lost, an import (rows 9.23, 9.24, 9.31, 9.34 and the restart of the job's action)", () => {
	it("9.23 the store refuses the save after validate (where the unique check is): the hold is released, nothing is switched, the same save repeated works", async () => {
		const Z = "s23d.example.com.";
		await h.makeZone(Z);
		h.ctl.failWrite = (m) => m?.recordType === "zone" && m.id === h.ids[Z] && m.fields?.visibility !== undefined;
		const out = await h.applyAs(visibilityOn(h.ids[Z], "private")).then(
			() => "applied",
			(err) => `refused: ${err?.message}`
		);
		h.ctl.failWrite = null;
		expect(out).toMatch(/^refused: .*the store is down/);
		await h.until(() => h.opens(Z).length, 0, { timeout: 20_000, interval: 50 });
		expect(h.heldOf(Z)).toBe(null);
		expect(h.hasAddress(h.ask("outside", www(Z)), OLD)).toBe(true);
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		expect(h.heldOf(Z)).toBe("outside");
		h.outsideNever(www(Z), OLD);
		await h.untilEnded(Z, [[www(Z), OLD]]);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
	}, 180_000);

	it("9.25 the server takes a push and its answer is lost, then the save lands: outside never gets the old address, and the push after the next pass ends the hold", async () => {
		const Z = "s24d.example.com.";
		await h.makeZone(Z);
		const served = () => h.hasAddress(h.ask("outside", www(Z)), "203.0.113.22");
		const lost = h.loseAnswer(served);
		await h.set({ zone: Z, name: www(Z), type: 1, records: [{ address: "203.0.113.22" }] });
		await h.fireUntil(lost, "the push whose answer is lost");
		expect(served(), "the server has taken that push").toBe(true);
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		expect(h.heldOf(Z)).toBe("outside");
		for (const address of [OLD, "203.0.113.22"]) h.outsideNever(www(Z), address);
		await h.untilEnded(Z, [
			[www(Z), OLD],
			[www(Z), "203.0.113.22"]
		]);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
	}, 180_000);

	it("9.34 an import that removes the last public address: a hold, and outside never gets the old address", async () => {
		const Z = "s34i.example.com.";
		await h.makeZone(Z);
		const queue = h.holdQueue();
		const text = [
			`$ORIGIN ${Z}`,
			"$TTL 3600",
			"@ IN SOA ns1.example.com. host.example.com. 2026120100 7200 900 1209600 3600",
			"@ IN NS ns1.example.com.",
			"lan IN A 10.0.10.5"
		].join("\n");
		await h.t.actions.act("zones.import.file", [text, { mode: "replace" }], ADMIN);
		expect(h.heldOf(Z)).toBe("outside");
		expect(h.outsideNever(www(Z), OLD).rcode).toBe(SERVFAIL);
		queue();
		await h.untilEnded(Z, [[www(Z), OLD]]);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
	}, 180_000);

	it("9.31 a primary zone deleted and created again as private in one action: outside never gets an answer from the old one while the switch is made", async () => {
		const P = "s31p.example.net.";
		const made = await h.set({ name: P, kind: "primary", soa: SOA, defaultTtl: 3600 });
		h.ids[P] = made.record.id;
		await h.untilEnded(P, []);
		const queue = h.holdQueue();
		await h.applyAs({
			recordType: "zone",
			op: "batch",
			items: [
				{ op: "delete", id: h.ids[P] },
				{ op: "create", id: uuid(), fields: { name: P, kind: "primary", soa: SOA, defaultTtl: 3600, visibility: "private" } }
			]
		});
		expect(h.heldOf(P)).not.toBe(null);
		expect(h.ask("outside", www(P)).rcode).toBe(SERVFAIL);
		queue();
		await h.untilEnded(P, []);
		expect(h.ask("outside", www(P)).rcode).not.toBe(OK);
	}, 180_000);

	it("9.37 a privacy save with another commit between the due pass's first read and its first write: the repeated handler compiles the zone and the hold ends at once, not after the 5 s back-off", async () => {
		const Z = "s37.example.com.";
		const O = "s37o.example.com.";
		await h.makeZone(Z);
		await h.makeZone(O);
		// The gate is set before the saves, so whichever pass compiles the zone's new content first is the held one: the job's own pass or the
		// one the host's timer takes. It matches the zone's serial write, which the content change below gives the pass.
		const writesBefore = h.ctl.writes.length;
		const pass = h.gateWrite((m) => h.isServing(m) && m.id === h.ids[Z]);
		let saved = false;
		let early = false;
		void pass.reached.then(() => (early = !saved));
		await h.set({ zone: Z, name: www(Z), type: 1, records: [{ address: "203.0.113.23" }] });
		// The privacy save commits: its hold is placed and the zone is due now.
		await h.applyAs(visibilityOn(h.ids[Z], "private"));
		saved = true;
		expect(early, "a pass wrote the zone before the privacy save, the row would not test what it says").toBe(false);
		expect(h.heldOf(Z)).toBe("outside");
		const number = h.opens(Z)[0]?.number;
		expect(number).toBeTypeOf("number");
		// The job's due pass has read and is about to write the zone's new serial: fire until it is at the store.
		const runs = await h.fireUntil(pass.reached, "the due pass's serial write of the zone to reach the store");
		// Another commit lands, so the write fails with the conflict and rummage runs the handler again.
		await h.waitFor(
			h.applyAs({ recordType: "zone", op: "update", id: h.ids[O], fields: { defaultTtl: 3602 } }),
			"the other zone's save while the pass is held"
		);
		pass.go();
		await h.waitFor(Promise.all(runs), "the job's runs (the pass and its repeat) to finish");
		// The write reached the store twice: the attempt and its repeat. Without a conflict there would be one.
		const writes = h.ctl.writes.slice(writesBefore).filter((m) => h.isServing(m) && m.id === h.ids[Z]).length;
		expect(writes, "serial writes of the zone seen at the store").toBeGreaterThanOrEqual(2);
		// The runs are over (a run asked for while the job runs ticks once more after it): the repeated handler has compiled the zone and
		// taken its hold off the list, with no 5 s back-off and no wait for the 250 ms quiet window of the other zone's mark.
		expect(heldNow().some((entry) => entry.number === number)).toBe(false);
		// Only the job's own ticks from here, three at most, back to back. The push follows within a tick or two.
		for (let i = 0; i < 3 && !h.pushes.some((p) => p.settled.includes(number)); i++) {
			await h.fire();
			h.outsideNever(www(Z), OLD);
		}
		expect(h.pushes.some((p) => p.settled.includes(number))).toBe(true);
		await h.untilEnded(Z, [
			[www(Z), OLD],
			[www(Z), "203.0.113.23"]
		]);
		expect(h.ask("outside", www(Z)).rcode).toBe(REFUSED);
	}, 180_000);
});
