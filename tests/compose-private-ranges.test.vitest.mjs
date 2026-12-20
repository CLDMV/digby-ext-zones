/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-private-ranges.test.vitest.mjs
 *	@Date: 2026-12-01T02:19:06-08:00 (1796120346)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:50-08:00 (1797808190)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The private-range setting's composed suite (CLDMV/digby#64 §10.8): the app-pinned table (the
 * `composeTestHost` overrides, the shape §17.2 names) is what the compile pass and the check read — a zone whose
 * every address is private derives `AUTO_ALL_PRIVATE` through the real pass and the real check — and a
 * `privateRanges` change marks every zone dirty on the compile tick, so the next pass re-derives visibility
 * WITHOUT a record write (the pass's own log line is the observable: the flip, with its reason, and the "initial"
 * line the boot's first compile logs). The no-override shape (`NO_PRIVATE_RANGES`) and the entry warnings are the
 * unit suites' (tests/zones/private.test.vitest.mjs, tests/zones/views-visibility.test.vitest.mjs).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

// The store orchestrator, by directory (the composed suites' shape).
const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

/** The compile job the root leaf pinned at activate — the harness fires it by name. */
const CHANGED_JOB = "digby-ext-zones.compile.changed";

/** The private-range fixture (§17.2): documentation ranges, passed through composeTestHost's overrides. */
const RANGES = ["192.0.2.0/24", "2001:db8:1::/48"];

/** The SOA of the fixture zone. */
const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** The pass's own log lines, captured through its default sink (console.warn) — the observable of a pass that
 * writes no record the suite could read instead. */
const passLog = [];
let warn;

let t;
beforeAll(async () => {
	warn = console.warn;
	console.warn = (message) => passLog.push(String(message));
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir],
		store: "memory",
		app: "digby",
		overrides: { "digby.zones": { settings: { privateRanges: { default: RANGES } } } }
	});
}, 300_000);
afterAll(() => {
	console.warn = warn;
	t?.close();
});

/** The fixture zone: a primary whose only address is private (192.0.2.0/24 is in the pinned table). Idempotent —
 * both tests share the composed host, and a re-create of the stored zone would answer noop. */
async function fixtureZone() {
	if (await t.api.zones.get("example.com.")) return;
	const zone = await t.api.zones.record.set({ name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600 });
	expect(zone.status).toBe("applied");
	const ns = await t.api.zones.record.set({ zone: "example.com.", name: "example.com.", type: 2, records: [{ target: "ns1.example.com." }] });
	expect(ns.status).toBe("applied");
	const a = await t.api.zones.record.set({ zone: "example.com.", name: "www.example.com.", type: 1, records: [{ address: "192.0.2.5" }] });
	expect(a.status).toBe("applied");
	// The tick's real debounce wants a quiet stretch first (the composed suites' shape), then the fired tick runs.
	await new Promise((r) => setTimeout(r, 350));
	await t.scheduler.run(CHANGED_JOB);
}

describe("the app-pinned private-range table (CLDMV/digby#64 §10.8)", () => {
	it("the pinned table is what the check reads: the private-A zone derives AUTO_ALL_PRIVATE", async () => {
		await fixtureZone();
		const out = await t.api.zones.check("example.com.");
		expect(out.ok).toBe(true);
		expect(out.visibility).toEqual({ setting: "local", effective: "private", reason: "AUTO_ALL_PRIVATE", detail: "all 1 address records are private" });
		// The pass logged the derivation as it compiled: the boot's first pass is "initial", not a flip.
		expect(passLog.join("\n")).toMatch(/visibility: private \(AUTO_ALL_PRIVATE\) \(initial\)/);
	});

	it("a privateRanges change marks every zone dirty: the next pass re-derives visibility without a record write", async () => {
		await fixtureZone();
		// Empty the table: the address is no longer private, the zone flips visible — through the settings event's
		// markAll, not a data:changed frame.
		passLog.length = 0;
		await t.storage.settings.set("digby.zones", "privateRanges", []);
		// The markAll stamp opened a fresh debounce window; the quiet stretch, then the fired tick.
		await new Promise((r) => setTimeout(r, 350));
		await t.scheduler.run(CHANGED_JOB);
		const out = await t.api.zones.check("example.com.");
		expect(out.visibility).toEqual({ setting: "local", effective: "all", reason: "AUTO_HAS_PUBLIC", detail: expect.stringContaining("www.example.com.") });
		expect(passLog.join("\n")).toMatch(/visibility private → all \(AUTO_HAS_PUBLIC\)/);
	});
});
