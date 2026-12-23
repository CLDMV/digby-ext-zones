/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/no-network-imports.test.vitest.mjs
 *	@Date: 2026-12-22T00:00:00-08:00 (1797926400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T00:00:00-08:00 (1797926400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#62: nothing under `src/` imports a module on rummage's network list (the audit's list,
 * with or without the `node:` prefix).
 */

import "../setup-wire.mjs";

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const NETWORK = new Set(["http", "https", "http2", "net", "tls", "dgram", "undici", "_http_client"]);

/**
 * Every file under a folder, recursively.
 * @param {string} dir
 * @returns {string[]}
 */
function walk(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) out.push(...walk(full));
		else out.push(full);
	}
	return out;
}

/**
 * The module specifiers a source text imports: static `import ... from`, bare `import "x"`, dynamic `import("x")`,
 * `require("x")` and re-exports (`export ... from`). Comments are blanked first.
 * @param {string} text
 * @returns {string[]}
 */
function importedSpecifiers(text) {
	const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
	const found = [];
	const patterns = [/\bfrom\s*(["'`])([^"'`]+)\1/g, /\bimport\s*(["'`])([^"'`]+)\1/g, /\b(?:import|require)\s*\(\s*(["'`])([^"'`]+)\1\s*[,)]/g];
	for (const re of patterns) for (const m of code.matchAll(re)) found.push(m[2]);
	return found;
}

/**
 * Is a specifier a network-list module, with or without the `node:` prefix?
 * @param {string} spec
 * @returns {boolean}
 */
const isNetwork = (spec) => NETWORK.has(spec.replace(/^node:/, ""));

describe("src imports no network module", () => {
	it("the import finder catches planted examples", () => {
		const planted = [
			'import { isIP } from "node:net";',
			"import net from 'net';",
			'import "node:http";',
			'const m = await import("node:https");',
			'const t = require("tls");',
			'await import("node:net", { with: {} });',
			'export { x } from "node:dgram";',
			'import {\n\ta,\n} from "undici";',
			'import h from "_http_client";',
			'import h2 from "node:http2";'
		];
		for (const line of planted) expect(importedSpecifiers(line).some(isNetwork), line).toBe(true);
		const fine = ['import { createHash } from "node:crypto";', '// import "node:net"', '/* import x from "http" */', 'const s = "net";'];
		for (const line of fine) expect(importedSpecifiers(line).some(isNetwork), line).toBe(false);
	});

	it("no file under src/ imports one", () => {
		const hits = [];
		for (const file of walk(SRC)) {
			if (!/\.(mjs|js|cjs|mts|ts)$/.test(file)) continue;
			for (const spec of importedSpecifiers(readFileSync(file, "utf8"))) if (isNetwork(spec)) hits.push(`${file}: ${spec}`);
		}
		expect(hits).toEqual([]);
	});
});
