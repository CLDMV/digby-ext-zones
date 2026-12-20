/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/vitest-regex-guard.mjs
 *	@Date: 2026-11-30T08:05:53-08:00 (1796054753)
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
 * @fileoverview The vacuous-subset-matcher guard (the digby#59 part 3 B2 finding, generalized to this package): on
 * vitest 5.1.1/5.1.2 a RegExp value inside `toMatchObject(...)` matches ANYTHING — the assertion checks nothing. The
 * vacuous set, measured at runtime on 5.1.1: a RegExp as a property value (at any depth), as an array element
 * (top-level or nested inside the argument), as `new RegExp(...)` or `RegExp(...)` in any of those positions, and the
 * `.rejects.`/`.resolves.` forms of all of them; an object actual matched against a bare RegExp argument is vacuous
 * too. NOT vacuous — each fails correctly on a non-matching RegExp, so none of them is ever flagged:
 * `expect.objectContaining(...)` standalone, inside `toHaveBeenCalledWith`, or wrapped inside `toMatchObject`;
 * `expect.arrayContaining(...)`; an `expect.toSatisfy(...)` closure; `toHaveProperty(path, /re/)`; `toStrictEqual`;
 * `toEqual`. Fix an assertion with `expect.stringMatching(/re/)` or a separate `.toMatch(/re/)`.
 *
 * Known limits, accepted and documented: a RegExp held in a variable (including the shorthand `{ m }`), a spread of a
 * variable, an aliased matcher, and `.toMatchObject.call(...)` are invisible to the scan — only the literal shapes
 * above are caught. TS and JSX make `parseAst` throw, which is loud and correct for `.mjs` test files.
 *
 * The scan parses, never greps: every `.mjs` under tests/ — not only vitest's `*.test.vitest.mjs` include glob, so a
 * shared helper that asserts is scanned too — is parsed with Vite's exported `parseAst` (estree), resolved from this
 * package's graph when possible, else out of vitest's own dependency tree, with no new dependency. Comments and
 * strings can never produce a finding, and the text-adjacent shapes a regex scan would misread (a ternary's `: /re/`
 * arm, a division, a quoted pattern) are invisible to it.
 */

import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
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

/** Every `.mjs` under a directory, recursively — the scan root is tests/ as a whole, not only vitest's include glob. */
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

/** Walk an estree AST, skipping the position fields and the type tag itself. */
function walkAst(node, visit) {
	if (!node || typeof node !== "object") return;
	visit(node);
	for (const key of Object.keys(node)) {
		if (key === "type" || key === "start" || key === "end") continue;
		const value = node[key];
		if (Array.isArray(value)) {
			for (const child of value) walkAst(child, visit);
		} else if (value && typeof value === "object" && typeof value.type === "string") {
			walkAst(value, visit);
		}
	}
}

/**
 * A RegExp VALUE, in any of its three shapes: a regex `Literal` (estree gives it a `regex` descriptor), and
 * `new RegExp(...)` or `RegExp(...)` with the bare `RegExp` identifier as the callee (an aliased or membered
 * constructor is one of the documented limits).
 */
function isRegExpNode(node) {
	if (node?.type === "Literal") return typeof node.regex === "object" && node.regex !== null;
	const callee = node?.callee;
	return (
		(node?.type === "NewExpression" || node?.type === "CallExpression") && callee?.type === "Identifier" && callee.name === "RegExp"
	);
}

/** The member name a call's callee selects — plain, computed (`x["toMatchObject"]`, `x[`toMatchObject`]`) or optional. */
function calleeName(callee) {
	if (callee?.type !== "MemberExpression") return null;
	const prop = callee.property;
	if (callee.computed) {
		if (prop?.type === "Literal" && typeof prop.value === "string") return prop.value;
		if (prop?.type === "TemplateLiteral" && prop.expressions.length === 0 && prop.quasis.length === 1) return prop.quasis[0].value.cooked;
		return null;
	}
	return prop?.type === "Identifier" ? prop.name : null;
}

/**
 * Walk a VALUE position inside a `toMatchObject` argument: object property values, array elements, inline spreads,
 * both arms of a conditional and both operands of a logical, at any depth. The walk STOPS at any call or `new`
 * (other than the RegExp constructor itself, which is checked first) and at any function — that is what keeps
 * `expect.objectContaining(...)`, `expect.arrayContaining(...)` and an `expect.toSatisfy(...)` closure from being
 * flagged: those compare a RegExp correctly. Everything else — an identifier, a member, a function — stops it too,
 * which is exactly the documented variable/shorthand/closure limits.
 */
function walkValue(node, flag) {
	if (!node || typeof node !== "object" || typeof node.type !== "string") return;
	if (isRegExpNode(node)) {
		flag(node);
		return;
	}
	switch (node.type) {
		case "ObjectExpression":
			for (const prop of node.properties) {
				if (prop?.type === "Property") walkValue(prop.value, flag);
				else if (prop?.type === "SpreadElement") walkValue(prop.argument, flag);
			}
			return;
		case "ArrayExpression":
			for (const element of node.elements) if (element) walkValue(element, flag);
			return;
		case "ConditionalExpression":
			walkValue(node.consequent, flag);
			walkValue(node.alternate, flag);
			return;
		case "LogicalExpression":
			walkValue(node.left, flag);
			walkValue(node.right, flag);
			return;
	}
	// Everything else — a call, a `new`, a function, an identifier, a member — stops the walk.
}

/**
 * Every RegExp value in a `toMatchObject(...)` call in `source`, as `file:line — message` strings (the catch-sites
 * checker's shape). A RegExp in any value position counts — `{ m: /re/ }`, `{ list: [/re/] }`, `[/re/]`,
 * `{ ...{ m: /re/ } }`, `{ m: c ? /a/ : /b/ }`, `{ m: c || /re/ }` — while `expect.stringMatching(/re/)` does not:
 * it sits inside a call, where the walk stops.
 */
export function findVacuousRegexMatchers(file, source) {
	const starts = [];
	for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
	const ast = parseAst(source);
	const out = [];
	walkAst(ast, (node) => {
		if (node.type !== "CallExpression" || calleeName(node.callee) !== "toMatchObject") return;
		for (const arg of node.arguments) {
			walkValue(arg, (n) => {
				out.push(`${file}:${lineOf(starts, n.start)} — a RegExp value inside toMatchObject(...) matches anything; assert with expect.stringMatching or toMatch`);
			});
		}
	});
	return out;
}
