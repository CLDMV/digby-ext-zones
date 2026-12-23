/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/probe-fixture.mjs
 *	@Date: 2026-11-29T19:32:02-08:00 (1796009522)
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
 * @fileoverview The throwaway two-package fixture the boot-probe suites compose: a copy of this package whose
 * manifest still `requires` wire, beside a minimal stand-in wire package whose `errors.is` misbehaves in one of the
 * two ways activate()'s boot probe guards against (CLDMV/digby#53 follow-up). The zones side is the real production
 * files (symlinked) with the real manifest, except that `requires` names wire alone: the real server would bring
 * the real codec in beside the stand-in. Only the wire side differs per fixture:
 *
 * - "unpublished": the wire manifest carries no `public` list at all, so `errors.is` sits on the composed tree but is
 *   NOT published — the READ hands zones a function (property reads are not gated), the CALL is refused
 *   PERMISSION_DENIED by the publication gate, and activate's probe-call catch fires. The leaf itself answers false,
 *   so a refusal proves the gate refused the call, not that the leaf misbehaved.
 * - "standin": the wire manifest PUBLISHES `errors.is`, and the leaf answers true for a plain Error — the call goes
 *   through the gate cleanly, so activate's non-false check fires: the surface answered, but it is not the wire
 *   codec's.
 *
 * The loader resolves the fixture zones' `requires` from the fixture's own directory (the way production resolves
 * them), so the fixture carries its own node_modules link to the stand-in wire beside it — the real wire package in
 * the checkout's node_modules is shadowed. Composed as one host per file: composeTestHost refuses a second host in
 * one process (per-file worker isolation makes a second file free).
 */

import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scratchDir } from "@cldmv/rummage/testing";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The stand-in wire's `errors.is` leaf body, per fixture kind.
 * @param {"unpublished"|"standin"} kind
 * @returns {string}
 */
function isLeaf(kind) {
	return kind === "standin"
		? // A stand-in surface: published, callable, and WRONG — true for a plain Error, where the wire codec's own
			// predicate answers false. The probe's non-false check is what catches this.
			"export function is() {\n\treturn true;\n}\n"
		: // The wire's own behavior: false for a plain Error. The leaf is left UNPUBLISHED by the fixture's manifest, so
			// the call never reaches it — the publication gate refuses first, and a boot-probe refusal therefore names
			// the gate, not the leaf.
			"export function is() {\n\treturn false;\n}\n";
}

/**
 * Build the fixture pair under a fresh scratch dir and return the zones fixture dir (the `ext` composeTestHost
 * takes). The caller removes it (rmSync recursive) when the host is done with it.
 * @param {"unpublished"|"standin"} kind - which probe throw branch the wire fixture drives
 * @returns {string}
 */
export function writeProbeFixture(kind) {
	const fixture = scratchDir(`probe-${kind}-`);
	const zonesDir = path.join(fixture, "zones");
	const wireDir = path.join(fixture, "wire");

	// The zones side: the real package files, symlinked. The fixture differs from production in two ways: its manifest
	// requires wire alone, not the server, and that wire is the stand-in. The rest of the real manifest is kept.
	mkdirSync(zonesDir, { recursive: true });
	writeFileSync(
		path.join(zonesDir, "package.json"),
		JSON.stringify({ name: "@cldmv/digby-ext-zones", version: "0.0.1", type: "module", main: "./src/api/zones/zones.mjs", dependencies: { "@cldmv/rummage": "workspace:*", "@cldmv/digby-ext-wire": "workspace:*" } }, null, "\t") + "\n"
	);
	writeFileSync(path.join(zonesDir, "rummage.manifest.mjs"), `import manifest from ${JSON.stringify(pathToFileURL(path.join(root, "rummage.manifest.mjs")).href)};\nexport default { ...manifest, requires: ["@cldmv/digby-ext-wire"] };\n`);
	symlinkSync(path.join(root, "src"), path.join(zonesDir, "src"), "dir");
	symlinkSync(path.join(root, "sql"), path.join(zonesDir, "sql"), "dir");
	// The `requires` resolution is node resolution from the zones fixture's own directory: link the stand-in wire
	// beside it (the checkout's node_modules copy of the real wire is shadowed by this link).
	mkdirSync(path.join(zonesDir, "node_modules", "@cldmv"), { recursive: true });
	symlinkSync(wireDir, path.join(zonesDir, "node_modules", "@cldmv", "digby-ext-wire"), "dir");

	// The wire side: a minimal codec-shaped extension — a root leaf (mount point) and the errors.is leaf, whose
	// behavior and publication the fixture kind controls.
	mkdirSync(path.join(wireDir, "src", "api", "wire", "errors"), { recursive: true });
	writeFileSync(
		path.join(wireDir, "package.json"),
		JSON.stringify({ name: "@cldmv/digby-ext-wire", version: "0.0.1", type: "module", main: "./src/api/wire/wire.mjs", dependencies: { "@cldmv/rummage": "workspace:*" } }, null, "\t") + "\n"
	);
	writeFileSync(
		path.join(wireDir, "rummage.manifest.mjs"),
		kind === "standin"
			? // Published: the probe's call goes through the gate and reaches the stand-in's wrong answer.
				'export default {\n\tprotocol: { version: "1.0" },\n\ti18n: { prefix: "wire" },\n\tpublic: ["errors.is"]\n};\n'
			: // Unpublished: default-deny — the leaf sits on the tree (the read hands zones a function) but every
				// peer CALL is refused by the publication gate.
				'export default {\n\tprotocol: { version: "1.0" },\n\ti18n: { prefix: "wire" }\n};\n'
	);
	writeFileSync(
		path.join(wireDir, "src", "api", "wire", "wire.mjs"),
		"export function activate() {}\n\nexport function deactivate() {}\n"
	);
	writeFileSync(path.join(wireDir, "src", "api", "wire", "errors", "is.mjs"), isLeaf(kind));

	return zonesDir;
}

/**
 * Remove a fixture built by {@link writeProbeFixture} (the scratch dir holding both packages).
 * @param {string} zonesDir
 */
export function removeProbeFixture(zonesDir) {
	rmSync(path.dirname(zonesDir), { recursive: true, force: true });
}
