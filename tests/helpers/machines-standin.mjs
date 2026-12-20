/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/machines-standin.mjs
 *	@Date: 2026-11-29T21:23:37-08:00 (1796016217)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:51-08:00 (1797808191)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The `machines` owner stand-in the record suites compose: a minimal extension named
 * `@cldmv/digby-ext-machines` — the module the rrset source write rules name as the `machines` source's owner (the
 * plan's §6.11; the real extension does not exist yet). Its one leaf applies a record mutation from ITS extent, so the
 * framework's write carries `by.module = "@cldmv/digby-ext-machines"` — the one writer the rules admit for a
 * machines-sourced rrset. A suite proves the owner rules end to end through it (the owner's write lands, everyone
 * else's is refused) instead of asserting only the unit-level `by` shape.
 *
 * Written fresh per suite into a scratch dir (the probe-fixture pattern); the caller removes it when the host is done.
 * `RUNTIME_IMPORT`/`linkRuntime` put the framework runtime where the generated leaf's import resolves.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RUNTIME_IMPORT, linkRuntime, scratchDir } from "@cldmv/rummage/testing";

/**
 * Build the stand-in under a fresh scratch dir and return its directory (a `composeTestHost` `packages` entry).
 * @returns {string}
 */
export function writeMachinesStandin() {
	const dir = scratchDir("machines-standin-");
	linkRuntime(dir);
	const files = {
		"package.json": JSON.stringify({ name: "@cldmv/digby-ext-machines", version: "0.0.1", type: "module", private: true, main: "./src/api/machines/machines.mjs" }, null, "\t") + "\n",
		"rummage.manifest.mjs": 'export default {\n\tprotocol: { version: "1.0" },\n\ti18n: { prefix: "machines" }\n};\n',
		"src/api/machines/machines.mjs": "export function activate() {}\n\nexport function deactivate() {}\n",
		// The one leaf: a record apply from the machines extent — `by.module` the owner's, exactly what the source
		// write rules admit. Host standing reaches it (t.api.machines.apply); nothing is published to peers.
		"src/api/machines/apply.mjs": `import { self } from ${RUNTIME_IMPORT};\n\n/**\n * Apply one record mutation AS the machines extension (the rrset source write rules' owner).\n * @param {object} mutation - the framework's record mutation\n * @returns {Promise<object>} the framework's apply outcome\n */\nexport default async function apply(mutation) {\n\treturn self.host.records.apply(mutation);\n}\n`
	};
	for (const [rel, body] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		writeFileSync(path.join(dir, rel), body);
	}
	return dir;
}

/**
 * Remove a stand-in built by {@link writeMachinesStandin}.
 * @param {string} dir
 */
export function removeMachinesStandin(dir) {
	rmSync(dir, { recursive: true, force: true });
}
