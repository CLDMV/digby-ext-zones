/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-recompile-ranges.test.vitest.mjs
 *	@Date: 2026-12-22T22:42:22-08:00 (1798008142)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T22:42:22-08:00 (1798008142)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `recompile()` reads the pinned private ranges (CLDMV/digby#68): the on-demand pass compiles exactly
 * what the tick compiles — visibility, per-view records and the stripped copies — and a `privateRanges` change is
 * picked up by the next `recompile()` with no tick in between.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";
import { snapshotOf } from "../src/lib/state.mjs";

const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

const CHANGED_JOB = "digby-ext-zones.compile.changed";
const RANGES = ["10.0.10.0/24", "198.51.100.0/24", "2001:db8:1::/48"];
const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir],
		store: "memory",
		app: "digby",
		overrides: { "digby.zones": { settings: { privateRanges: { default: RANGES } } } }
	});
}, 300_000);
afterAll(() => t?.close());

/** Store a primary zone with an apex NS and the given A records (name → addresses). */
async function storeZone(zone, addresses) {
	const made = await t.api.zones.record.set({ name: zone, kind: "primary", soa: { ...SOA, mname: `ns1.${zone}`, rname: `host.${zone}` }, defaultTtl: 3600 });
	expect(made.status).toBe("applied");
	const ns = await t.api.zones.record.set({ zone, name: zone, type: NS, records: [{ target: `ns1.${zone}` }] });
	expect(ns.status).toBe("applied");
	for (const [name, list] of Object.entries(addresses)) {
		const a = await t.api.zones.record.set({ zone, name, type: A, records: list.map((address) => ({ address })) });
		expect(a.status).toBe("applied");
	}
}

/** Fire the tick until it has compiled the zone: its debounce window is real time, so poll with a deadline. */
async function tickUntilCompiled(zone) {
	const deadline = Date.now() + 15_000;
	while (!snapshotOf(zone)) {
		if (Date.now() > deadline) throw new Error(`the tick never compiled ${zone}`);
		await t.scheduler.run(CHANGED_JOB);
		if (!snapshotOf(zone)) await new Promise((r) => setTimeout(r, 50));
	}
}

/** The parts of a snapshot the private ranges decide. */
const shapeOf = (snap) => ({ visibility: snap.visibility, variants: snap.variants, stripped: snap.stripped });

describe("recompile() reads the private ranges (CLDMV/digby#68)", () => {
	it("row 1: a zone of private addresses compiles to the tick's visibility and per-view records", async () => {
		await storeZone("example.com.", { "www.example.com.": ["10.0.10.5"] });
		await tickUntilCompiled("example.com.");
		const fromTick = shapeOf(snapshotOf("example.com."));
		expect(fromTick.visibility.effective).toBe("private");
		const out = await t.api.zones.recompile();
		expect(out.find((r) => r.zone === "example.com.").ok).toBe(true);
		expect(shapeOf(snapshotOf("example.com."))).toEqual(fromTick);
	});

	it("row 2: a private address is stripped from the non-LAN copy after recompile()", async () => {
		await storeZone("example.net.", { "www.example.net.": ["203.0.113.9", "10.0.10.7"] });
		await t.api.zones.recompile();
		const snap = snapshotOf("example.net.");
		const served = (map) => map?.all?.nodes?.["www.example.net."]?.rrsets?.[A]?.records ?? null;
		expect(served(snap.variants)).toEqual([{ address: "203.0.113.9" }, { address: "10.0.10.7" }]);
		expect(served(snap.stripped)).toEqual([{ address: "203.0.113.9" }]);
	});

	it("row 5: a changed privateRanges is used by the very next recompile()", async () => {
		await storeZone("example.org.", { "www.example.org.": ["198.51.100.9"] });
		await t.api.zones.recompile();
		expect(snapshotOf("example.org.").visibility.effective).toBe("private");
		await t.storage.settings.set("digby.zones", "privateRanges", []);
		await t.api.zones.recompile();
		expect(snapshotOf("example.org.").visibility.effective).toBe("all");
		await t.storage.settings.set("digby.zones", "privateRanges", RANGES);
		await t.api.zones.recompile();
		expect(snapshotOf("example.org.").visibility.effective).toBe("private");
	});
});
