/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/helpers/catch-sites.mjs
 *	@Date: 2026-11-30T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-30T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The mechanical "every catch" checker (digby#59 part 3, the r2 addendum) — parsed, never a regex: every
 * .mjs under src/ is parsed with Vite's exported `parseAst` (estree), and every catch-like handler is collected:
 *
 *   - every `try … catch` clause;
 *   - every inline function passed as the handler of `.catch(fn)`;
 *   - every inline function passed as the second argument of `.then(ok, fn)`.
 *
 * A named function REFERENCE passed as a handler is not a site: the function's own body is checked wherever it is
 * defined, and a reference cannot be judged locally. A handler passes when ANY of these holds:
 *
 *   (a) ALLOWLIST GATE — its first statement is exactly `if (!isNameParseFailure(<param>)) throw <param>;` or the N3
 *       form `if (!isWireError(<param>)) throw <param>;` (the param is the catch's own binding);
 *   (b) IT ALWAYS THROWS — the body's LAST statement is a `throw` and the body contains no `return` anywhere (kept
 *       deliberately conservative: any shape other than the simple one fails and needs the exemption);
 *   (c) EXPLICIT EXEMPTION — the line directly above the `catch` keyword (or above the `.catch(`/`.then(` call) is
 *       `// catch-exempt: <reason>` with a reason of at least four words; an empty or stub reason fails.
 *
 * The exemption sites themselves are pinned by the test (file + function + label), so adding an exemption shows up as
 * a test diff in review. Comments and strings can never produce a site — the parser sees nodes, not text.
 */

import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const req = createRequire(import.meta.url);

/** Vite's `parseAst` — resolved from this package's graph when possible, else out of vitest's own dependency tree. */
let parseAst;
try {
	({ parseAst } = await import("vite"));
} catch {
	// vite is vitest's dependency, not this package's — resolve it from vitest's own node_modules.
	const viteEntry = req.resolve("vite", { paths: [path.dirname(req.resolve("vitest/package.json"))] });
	({ parseAst } = await import(pathToFileURL(viteEntry).href));
}

/** Every .mjs under a directory, recursively. */
export function listSources(dir) {
	const files = [];
	const walk = (d) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, entry.name);
			if (entry.isDirectory()) walk(p);
			else if (entry.name.endsWith(".mjs")) files.push(p);
		}
	};
	walk(dir);
	return files.sort();
}

/** Line number (1-based) of a character offset, given the precomputed line-start offsets. */
function lineOf(starts, offset) {
	if (starts.length === 0 || offset < starts[0]) return 1;
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid] <= offset) lo = mid;
		else hi = mid - 1;
	}
	return lo + 2;
}

/** Walk an estree AST with parent links, skipping the position fields. */
function walkAst(node, parent, visit) {
	if (!node || typeof node !== "object") return;
	visit(node, parent);
	for (const key of Object.keys(node)) {
		if (key === "type" || key === "start" || key === "end") continue;
		const value = node[key];
		if (Array.isArray(value)) {
			for (const child of value) walkAst(child, node, visit);
		} else if (value && typeof value === "object" && typeof value.type === "string") {
			walkAst(value, node, visit);
		}
	}
}

/** The name of the function a node sits in, or "(module)" at the top level. */
function enclosingFunctionName(parents, node) {
	let current = parents.get(node);
	while (current) {
		if (typeof current.type === "string" && /Function/.test(current.type)) {
			if (current.id?.name) return current.id.name;
			const p = parents.get(current);
			if (p?.type === "VariableDeclarator" && p.id?.type === "Identifier") return p.id.name;
			if ((p?.type === "Property" || p?.type === "MethodDefinition" || p?.type === "PropertyDefinition") && p.key?.type === "Identifier") return p.key.name;
			return "(anonymous)";
		}
		current = parents.get(current);
	}
	return "(module)";
}

/** The handler's parameter name, when the site is a try/catch (a `.catch(fn)` handler names its own). */
function paramName(handler) {
	const p = handler?.param ?? handler?.params?.[0];
	return p?.type === "Identifier" ? p.name : undefined;
}

/** Does the body's FIRST statement match the allowlist gate `if (!isNameParseFailure(p)) throw p;` (or isWireError)? */
function isAllowlistGate(body, param) {
	const first = body?.body?.[0];
	if (!first || first.type !== "IfStatement" || param === undefined) return false;
	const test = first.test;
	if (test?.type !== "UnaryExpression" || test.operator !== "!" || test.prefix !== true) return false;
	const call = test.argument;
	if (call?.type !== "CallExpression" || call.callee?.type !== "Identifier" || call.arguments?.length !== 1) return false;
	if (call.callee.name !== "isNameParseFailure" && call.callee.name !== "isWireError") return false;
	if (call.arguments[0]?.type !== "Identifier" || call.arguments[0].name !== param) return false;
	const thrower = first.consequent?.type === "BlockStatement" ? first.consequent.body?.[0] : first.consequent;
	return thrower?.type === "ThrowStatement" && thrower.argument?.type === "Identifier" && thrower.argument.name === param;
}

/** Does the body ALWAYS throw — the last statement is a throw and no return appears anywhere in the body? */
function alwaysThrows(body) {
	const statements = body?.body;
	if (!Array.isArray(statements) || statements.length === 0) return false;
	if (statements[statements.length - 1]?.type !== "ThrowStatement") return false;
	let hasReturn = false;
	walkAst(body, null, (node) => {
		if (node.type === "ReturnStatement") hasReturn = true;
	});
	return !hasReturn;
}

/** The `// catch-exempt: <reason>` comment on the line above `line`, when its reason is at least four words. */
function exemptionAbove(lines, line) {
	if (line <= 1) return null;
	const text = lines[line - 2] ?? "";
	const match = /^\s*\/\/\s*catch-exempt:\s*(\S.*)$/.exec(text);
	if (!match) return null;
	const reason = match[1].trim();
	return reason.split(/\s+/).length >= 4 ? reason : null;
}

/**
 * Check one source string. Returns `{ sites, violations }` — every catch-like site with its file-relative position and
 * enclosing function, and the sites that pass NONE of the rules, each as `file:line — why`.
 * @param {string} file - the file's name (for the report)
 * @param {string} source - the file's text
 * @returns {{ sites: Array<{ file: string, line: number, fn: string, kind: string }>, violations: string[] }}
 */
export function checkSource(file, source) {
	const ast = parseAst(source);
	const starts = [];
	for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
	const lines = source.split("\n");
	const parents = new Map();
	walkAst(ast, null, (node, parent) => parents.set(node, parent));

	const sites = [];
	const inline = (n) => n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression";
	const visit = (node) => {
		if (node.type === "TryStatement" && node.handler) {
			sites.push({ kind: "catch", handler: node.handler, line: lineOf(starts, node.handler.start), body: node.handler.body, param: paramName(node.handler) });
		}
		if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && !node.callee.computed && node.callee.property?.type === "Identifier") {
			const method = node.callee.property.name;
			// A named function REFERENCE as a handler is not a site: its own body is checked wherever it is defined,
			// and a reference cannot be judged locally.
			if (method === "catch" && node.arguments.length >= 1 && inline(node.arguments[0])) {
				sites.push({ kind: ".catch", handler: node.arguments[0], line: lineOf(starts, node.callee.property.start), body: node.arguments[0].body, param: paramName(node.arguments[0]) });
			}
			if (method === "then" && node.arguments.length >= 2 && inline(node.arguments[1])) {
				sites.push({ kind: ".then", handler: node.arguments[1], line: lineOf(starts, node.callee.property.start), body: node.arguments[1].body, param: paramName(node.arguments[1]) });
			}
		}
	};
	walkAst(ast, null, visit);

	const violations = [];
	for (const site of sites) {
		const fn = enclosingFunctionName(parents, site.handler);
		site.fn = fn;
		const gate = isAllowlistGate(site.body, site.param);
		const throws = alwaysThrows(site.body);
		const exempt = exemptionAbove(lines, site.line);
		if (!gate && !throws && !exempt) {
			violations.push(`${file}:${site.line} — the ${site.kind} handler in ${fn} neither gates on the parse allowlist, nor always throws, nor carries a catch-exempt reason`);
		}
	}
	return { sites, violations };
}

/** Every `// catch-exempt:` reason in a set of files, as `file — function — reason` (the pinned list's shape). */
export function collectExempts(files) {
	const found = [];
	for (const file of files) {
		const source = readFileSync(file, "utf8");
		const { sites } = checkSource(path.basename(file), source);
		const lines = source.split("\n");
		for (const site of sites) {
			const reason = exemptionAbove(lines, site.line);
			if (reason) found.push({ file: path.basename(file), fn: site.fn, label: reason });
		}
	}
	return found;
}
