/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-private-ranges-default.test.vitest.mjs
 *	@Date: 2026-12-01T02:53:21-08:00 (1796122401)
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
 * @fileoverview The no-override composed case (§17.8, the Z2 r1 review's must-fix 3): with NO app pin and nothing
 * stored, the host's settings read answers null — the schema default is the CALLER's to apply (rummage resolves
 * stored → app-pinned default → null). The compile pass therefore falls back to `[]` itself, and the pass and the
 * `check` leaf agree: `NO_PRIVATE_RANGES`, never `BAD_PRIVATE_RANGE NOT_A_LIST`.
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

/** The SOA of the fixture zone. */
const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** The pass's own log lines, captured through its default sink (console.warn). */
const passLog = [];
let warn;

let t;
beforeAll(async () => {
	warn = console.warn;
	console.warn = (message) => passLog.push(String(message));
	// NO overrides: the app pins nothing, and nothing is stored — the settings read answers null.
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir], store: "memory", app: "digby" });
}, 300_000);
afterAll(() => {
	console.warn = warn;
	t?.close();
});

/** The fixture zone: a primary whose only address would be private under a table (192.0.2.0/24). */
async function fixtureZone() {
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

describe("the settings read falls back to the schema default (MF3)", () => {
	it("the pass reads the schema default: NO_PRIVATE_RANGES, never NOT_A_LIST — and check agrees", async () => {
		await fixtureZone();
		// The pass's own log: the table warning, exactly once per pass, the EMPTY reason — the NOT_A_LIST wrap
		// would mean the raw null reached the parser (the review's composed probe).
		const tables = passLog.filter((line) => line.includes("the private-range table"));
		expect(tables.length).toBeGreaterThan(0);
		expect(tables.join("\n")).toContain("NO_PRIVATE_RANGES (EMPTY)");
		expect(tables.join("\n")).not.toContain("NOT_A_LIST");
		expect(tables.join("\n")).not.toContain("BAD_PRIVATE_RANGE");
		// The check leaf reads through the host settings channel: the same table, the same derivation.
		const out = await t.api.zones.check("example.com.");
		expect(out.ok).toBe(true);
		const codes = out.warnings.map((w) => w.code);
		expect(codes).toContain("NO_PRIVATE_RANGES");
		expect(codes).not.toContain("BAD_PRIVATE_RANGE");
		expect(out.visibility).toEqual({ setting: "local", effective: "all", reason: "AUTO_HAS_PUBLIC", detail: expect.stringContaining("www.example.com.") });
	});
});
