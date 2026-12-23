/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-references-deleted-zone.test.vitest.mjs
 *	@Date: 2026-12-23T13:00:00-08:00 (1798059600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T13:00:00-08:00 (1798059600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#75: `view.references` does not count the records of a deleted zone. A zone record is removed
 * without a cascade, so its rrsets stay stored until the next compile pass tombstones them. For that time the report
 * must answer as if they were gone, the way `view.resolve` already does (it plans per stored zone). Each row removes a
 * zone that has records in a view and asks the report while the pass that would clean them up is HELD at its first
 * tombstone, a gate the test controls: the records are stored for certain at that point, and no pass can have run.
 * The hold catches whichever pass comes first (the host's own timer or the row's), the others queue behind it.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir], store: "memory", app: "digby" });
}, 300_000);
afterAll(() => t?.close());

/** A primary zone with an apex NS and one rrset tagged with `view`. */
async function primaryZone(name, view) {
	expect((await t.api.zones.record.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 })).status).toBe("applied");
	expect((await t.api.zones.record.set({ zone: name, name, type: NS, records: [{ target: "ns1.example.net." }] })).status).toBe("applied");
	expect((await t.api.zones.record.set({ zone: name, name: `www.${name}`, type: A, view, records: [{ address: "10.0.10.5" }] })).status).toBe("applied");
}

/** A forward zone whose list names the given views. */
async function forwardZone(name, views) {
	expect((await t.api.zones.record.set({ name, kind: "forward", forward: { to: ["10.0.10.53:5353"], views } })).status).toBe("applied");
}

/** The report's entry for one view, or undefined. */
const entryOf = async (view) => (await t.api.zones.view.references()).find((entry) => entry.view === view);

/**
 * Hold the first rrset tombstone of any compile pass, remove the zone, make sure a pass is under way, and call
 * `during` while it is held. Then the pass goes on and ends; `answer` is what its run returned.
 * @param {string} removed - the name of the zone to remove (its records stay)
 * @param {() => Promise<void>} during
 */
async function removedWhileHeld(removed, during) {
	const state = { reached: Promise.withResolvers(), go: Promise.withResolvers(), held: false, tombstones: 0 };
	const hold = (repository) =>
		new Proxy(repository, {
			get(target, key) {
				const member = Reflect.get(target, key, target);
				if (typeof member !== "function") return member;
				return (...args) => {
					const [mutation] = args;
					if (key !== "applyMutation" || mutation?.op !== "delete" || mutation?.recordType !== "rrset") return member.apply(target, args);
					if (state.held) return Promise.resolve(member.apply(target, args)).then((value) => (state.tombstones++, value));
					state.held = true;
					state.reached.resolve();
					return state.go.promise.then(() => Promise.resolve(member.apply(target, args)).then((value) => (state.tombstones++, value)));
				};
			}
		});
	const off = t.fault("store.partition", { answer: (partition) => ({ ...partition, repository: hold(partition.repository) }) });
	try {
		const stored = (await t.api.zones.list()).find((z) => z.name === removed);
		expect(stored).toBeDefined();
		expect((await t.api.zones.record.remove({ id: stored.id, type: "zone" })).status).toBe("tombstoned");
		expect(await t.api.zones.get(removed)).toBeNull();
		const run = t.api.zones.recompile().then((value) => ({ value }), (error) => ({ error }));
		// Held at the first tombstone, not finished: the records are stored and no pass has cleaned them up.
		expect(await Promise.race([state.reached.promise.then(() => "held"), run.then(() => "finished")])).toBe("held");
		expect(state.tombstones).toBe(0);
		await during();
		state.go.resolve();
		const out = await run;
		expect(out.error).toBeUndefined();
		return { tombstones: state.tombstones };
	} finally {
		state.go.resolve();
		off();
	}
}

describe("view.references and the records of a deleted zone (CLDMV/digby#75)", () => {
	it("a view used only in a deleted zone is not listed, and the zone is not listed anywhere", async () => {
		await primaryZone("gone1.example.com.", "only-in-gone1");
		expect(await entryOf("only-in-gone1")).toEqual({ view: "only-in-gone1", zones: ["gone1.example.com."], forwards: [] });
		await removedWhileHeld("gone1.example.com.", async () => {
			const out = await t.api.zones.view.references();
			expect(out.find((entry) => entry.view === "only-in-gone1")).toBeUndefined();
			expect(out.some((entry) => entry.zones.includes("gone1.example.com."))).toBe(false);
		});
	});

	it("a view used in a deleted zone and in a zone that still exists lists the existing zone only", async () => {
		await primaryZone("gone2.example.com.", "shared2");
		await primaryZone("live2.example.com.", "shared2");
		await removedWhileHeld("gone2.example.com.", async () => {
			expect(await entryOf("shared2")).toEqual({ view: "shared2", zones: ["live2.example.com."], forwards: [] });
		});
	});

	it("a view named in a forward zone's list is still listed when the zone that tagged it is deleted", async () => {
		await primaryZone("gone3.example.com.", "in-forward3");
		await forwardZone("fwd3.example.net.", ["in-forward3"]);
		await removedWhileHeld("gone3.example.com.", async () => {
			expect(await entryOf("in-forward3")).toEqual({ view: "in-forward3", zones: [], forwards: ["fwd3.example.net."] });
		});
	});

	it("the answer after the clean-up pass is the one given before it", async () => {
		await primaryZone("gone4.example.com.", "only-in-gone4");
		await primaryZone("live4.example.com.", "also-in-live4");
		const before = [];
		const { tombstones } = await removedWhileHeld("gone4.example.com.", async () => {
			before.push(await t.api.zones.view.references());
		});
		// The pass cleaned up: its two tombstones (the apex NS and the tagged host) landed.
		expect(tombstones).toBeGreaterThanOrEqual(2);
		const after = await t.api.zones.view.references();
		expect(after).toEqual(before[0]);
		expect(after.find((entry) => entry.view === "only-in-gone4")).toBeUndefined();
		expect(after.find((entry) => entry.view === "also-in-live4")).toEqual({ view: "also-in-live4", zones: ["live4.example.com."], forwards: [] });
	});
});
