/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-recompile-no-ranges.test.vitest.mjs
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
 * @fileoverview With no private ranges pinned or stored, `recompile()` logs the same table warning as the tick
 * (CLDMV/digby#68).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

const passLog = [];
let warn;
let t;
beforeAll(async () => {
	warn = console.warn;
	console.warn = (message) => passLog.push(String(message));
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir], store: "memory", app: "digby" });
}, 300_000);
afterAll(() => {
	console.warn = warn;
	t?.close();
});

describe("recompile() with no private ranges (CLDMV/digby#68)", () => {
	it("row 4: logs the NO_PRIVATE_RANGES table warning, as the tick does", async () => {
		await t.api.zones.recompile();
		passLog.length = 0;
		await t.api.zones.recompile();
		const tables = passLog.filter((line) => line.includes("the private-range table"));
		expect(tables.join("\n")).toContain("NO_PRIVATE_RANGES (EMPTY)");
	});
});
