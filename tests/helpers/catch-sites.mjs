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
 * @fileoverview The mechanical "every catch" checker (digby#59 part 3, the r2 addendum; the r3 review's B1 closed its
 * evasions) — parsed, never a regex: every .mjs under src/ is parsed with Vite's exported `parseAst` (estree), and
 * every catch-like handler is collected:
 *
 *   - every `try … catch` clause;
 *   - every handler of `.catch(fn)` and every second handler of `.then(ok, fn)` — reached however it is written: a
 *     plain `.catch(`, a computed `x["catch"](`, an optional `x?.catch(`, and `.call`/`.apply` on a `catch`/`then`
 *     member. The handler argument must be an INLINE function — a named reference, a member expression or a
 *     conditional fails (a named function's body is NOT checked "where it lives": the site itself is what the rule
 *     gates); a non-inline handler needs a catch-exempt comment;
 *   - every `try` whose `finally` contains a `return`, `break` or `continue` — any of them can swallow an exception.
 *
 * A handler passes when ANY of these holds:
 *
 *   (a) ALLOWLIST GATE — its first statement is exactly `if (!isNameParseFailure(<param>)) throw <param>;` or the N3
 *       form `if (!isWireError(<param>)) throw <param>;` (the param is the catch's own binding), where the called
 *       binding is the one imported from this package's `src/lib/codec.mjs` — a local declaration, a shadowing param
 *       or an aliased import from another module fails. The broader `isWireError` gate is accepted only at the pinned
 *       N3 sites (plus the reader's decorator, blessed by the r1 review) — see the test's pin;
 *   (b) IT ALWAYS THROWS — the body's LAST statement is a `throw` and the body contains no `return`, `break` or
 *       `continue` anywhere (kept deliberately conservative: any shape other than the simple one fails);
 *   (c) EXPLICIT EXEMPTION — the line directly above the `catch` keyword (or above the `.catch(`/`.then(` call) is
 *       `// catch-exempt: <reason>` whose reason carries at least three words containing letters; an empty, stub or
 *       punctuation-only reason fails.
 *
 * Exemptions are pinned by the test (file + function + label), so adding one is a review-visible diff. Comments and
 * strings can never produce a site — the parser sees nodes, not text.
 */

import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

/** This package's own src/ — the codec a gate binding must come from. */
const ZONES_SRC = fileURLToPath(new URL("../../src", import.meta.url));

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

/**
 * Does the body's FIRST statement match the allowlist gate `if (!<predicate>(<param>)) throw <param>;`? Returns the
 * predicate's name (`isNameParseFailure` or `isWireError`) or null.
 */
function gateOf(body, param) {
	const first = body?.body?.[0];
	if (!first || first.type !== "IfStatement" || param === undefined) return null;
	const test = first.test;
	if (test?.type !== "UnaryExpression" || test.operator !== "!" || test.prefix !== true) return null;
	const call = test.argument;
	if (call?.type !== "CallExpression" || call.callee?.type !== "Identifier" || call.arguments?.length !== 1) return null;
	if (call.callee.name !== "isNameParseFailure" && call.callee.name !== "isWireError") return null;
	if (call.arguments[0]?.type !== "Identifier" || call.arguments[0].name !== param) return null;
	const thrower = first.consequent?.type === "BlockStatement" ? first.consequent.body?.[0] : first.consequent;
	if (thrower?.type !== "ThrowStatement" || thrower.argument?.type !== "Identifier" || thrower.argument.name !== param) return null;
	return call.callee.name;
}

/** Does the body ALWAYS throw — the last statement is a throw and no return/break/continue appears anywhere? */
function alwaysThrows(body) {
	const statements = body?.body;
	if (!Array.isArray(statements) || statements.length === 0) return false;
	if (statements[statements.length - 1]?.type !== "ThrowStatement") return false;
	let escapes = false;
	walkAst(body, null, (node) => {
		if (node.type === "ReturnStatement" || node.type === "BreakStatement" || node.type === "ContinueStatement") escapes = true;
	});
	return !escapes;
}

/**
 * Is `name` the codec's own binding in this file — imported from ZONES' OWN `src/lib/codec.mjs` (the specifier is
 * resolved against the importing file's directory; a suffix match is not enough — `./not-the-codec.mjs` and another
 * package's `codec.mjs` both fail), with NO other declaration of the name anywhere in the file. The shadowing scan is
 * deliberately simple — every binding position, no scope analysis: a function or class name, a variable or destructured
 * const/let declarator, any parameter (including a destructured one), and a catch parameter.
 */
function codecBindingOk(ast, name, dir) {
	const codecPath = path.join(ZONES_SRC, "lib", "codec.mjs");
	let codecImport = false;
	const others = [];
	walkAst(ast, null, (node) => {
		if (node.type === "ImportDeclaration" && typeof node.source?.value === "string") {
			const resolved = resolveSpecifier(node.source.value, dir);
			const fromCodec = resolved !== null && resolved === codecPath;
			for (const spec of node.specifiers ?? []) {
				const local = spec.local?.name;
				if (local !== name) continue;
				const imported = spec.type === "ImportSpecifier" ? spec.imported?.name : local;
				if (fromCodec && imported === name) codecImport = true;
				else others.push(node.source.value);
			}
		}
		if ((node.type === "FunctionDeclaration" || node.type === "FunctionExpression") && node.id?.name === name) others.push("function");
		if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && node.id?.name === name) others.push("class");
		if ((node.type === "VariableDeclarator" || node.type === "CatchClause") && bindingNames(node.id ?? node.param).includes(name)) others.push(node.type === "CatchClause" ? "catch parameter" : "variable");
		if (/Function/.test(node.type ?? "")) {
			for (const p of node.params ?? []) if (bindingNames(p).includes(name)) others.push("parameter");
		}
	});
	return codecImport && others.length === 0;
}

/** Resolve an import specifier against the importing file's directory; bare specifiers do not resolve. */
function resolveSpecifier(specifier, dir) {
	if (typeof specifier !== "string" || dir == null) return null;
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
	return path.resolve(dir, specifier);
}

/** Every name a binding pattern binds — an identifier, or the identifiers inside a destructuring pattern. */
function bindingNames(node) {
	const names = [];
	const walk = (n) => {
		if (!n || typeof n !== "object") return;
		if (n.type === "Identifier") names.push(n.name);
		if (n.type === "ObjectPattern") for (const prop of n.properties ?? []) walk(prop.type === "RestElement" ? prop.argument : prop.value);
		if (n.type === "ArrayPattern") for (const el of n.elements ?? []) walk(el);
		if (n.type === "AssignmentPattern") walk(n.left);
		if (n.type === "RestElement") walk(n.argument);
	};
	walk(node);
	return names;
}

/** The `// catch-exempt: <reason>` comment on the line above `line`, when its reason carries at least three words of letters. */
function exemptionAbove(lines, line) {
	if (line <= 1) return null;
	const text = lines[line - 2] ?? "";
	const match = /^\s*\/\/\s*catch-exempt:\s*(\S.*)$/.exec(text);
	if (!match) return null;
	const reason = match[1].trim();
	// At least three words of at least three LETTERS each ("a b c" and "- - - -" say nothing).
	return reason.split(/\s+/).filter((w) => /[a-zA-Z]{3,}/.test(w)).length >= 3 ? reason : null;
}

/** Does this node's subtree contain a return, break or continue (the shapes that can swallow an exception)? */
function containsEscape(node) {
	let found = false;
	walkAst(node, null, (n) => {
		if (n.type === "ReturnStatement" || n.type === "BreakStatement" || n.type === "ContinueStatement") found = true;
	});
	return found;
}

/** The `catch`/`then` name of a member expression, however it is written — a plain identifier, a string literal, or a template literal with one quasis. */
function memberMethodName(member) {
	if (member?.type !== "MemberExpression") return null;
	const prop = member.property;
	if (!member.computed && prop?.type === "Identifier") return prop.name;
	if (member.computed && prop?.type === "Literal" && (prop.value === "catch" || prop.value === "then")) return prop.value;
	if (member.computed && prop?.type === "TemplateLiteral" && (prop.expressions ?? []).length === 0 && (prop.quasis ?? []).length === 1) {
		const cooked = prop.quasis[0].value.cooked;
		if (cooked === "catch" || cooked === "then") return cooked;
	}
	return null;
}

/** Is this CallExpression a `.catch(fn)` / `.then(ok, fn)` however it is written — plain, computed (literal or template), optional, or via .call/.apply? */
function promiseHandlerCall(node) {
	const callee = node.callee;
	const direct = memberMethodName(callee);
	if (direct === "catch" || direct === "then") return direct;
	// .call / .apply on a catch/then member: Promise.prototype.catch.call(p, handler), p.then.apply(p, [ok, handler]).
	if ((callee?.property?.name === "call" || callee?.property?.name === "apply") && callee.type === "MemberExpression") {
		const inner = memberMethodName(callee.object);
		if (inner === "catch" || inner === "then") return inner;
	}
	return null;
}

/**
 * The handler of a promise-handler call: `.catch(fn)` and `.then(ok, fn)` take it as the LAST argument; the `.call`
 * form takes it as argument 1 (argument 0 is the thisArg); the `.apply` form carries it inside the argument array.
 */
function handlerArgument(node, method) {
	const args = node.arguments ?? [];
	const callee = node.callee;
	// The .call form: the thisArg is argument 0, so the handler is argument 1 for .catch and argument 2 for .then.
	if (callee?.property?.name === "call") return method === "catch" ? args[1] : args[2];
	// The .apply form: the argument array is argument 1 — .catch.apply(thisArg, [h]) reads element 0,
	// .then.apply(thisArg, [ok, h]) reads element 1.
	if (callee?.property?.name === "apply") {
		const arr = args[1];
		return method === "catch" ? arr?.elements?.[0] : arr?.elements?.[1];
	}
	// The direct form: .catch(fn) takes the last argument; .then(ok, fn) the second.
	return method === "catch" ? args[args.length - 1] : args[1];
}

/** The line the `.catch(`/`.then(` token sits on — the callee's property for a plain member, the callee itself for computed. */
function calleeToken(node) {
	const callee = node.callee;
	if (callee?.type === "MemberExpression") return callee.property?.start ?? callee.start;
	return callee?.start ?? node.start;
}

/**
 * Check one source string. Returns `{ sites, violations, wireGates }` — every catch-like site with its file-relative
 * position and enclosing function, the sites that pass NONE of the rules (each as `file:line — why`), and the sites
 * whose allowlist gate is the broader `isWireError` (the test pins where those may be).
 * @param {string} file - the file's name (for the report)
 * @param {string} source - the file's text
 * @returns {{ sites: Array<{ file: string, line: number, fn: string, kind: string }>, violations: string[], wireGates: Array<{ file: string, fn: string }> }}
 */
export function checkSource(file, source, dir = null) {
	const ast = parseAst(source);
	const starts = [];
	for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
	const lines = source.split("\n");
	const parents = new Map();
	walkAst(ast, null, (node, parent) => parents.set(node, parent));

	const sites = [];
	const violations = [];
	const wireGates = [];
	const usedExemptLines = new Set();
	const inline = (n) => n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression";

	const visit = (node) => {
		// A finally that returns, breaks or continues can swallow an exception — flagged whatever the try's handler does.
		if (node.type === "TryStatement" && node.finalizer && containsEscape(node.finalizer)) {
			violations.push(`${file}:${lineOf(starts, node.finalizer.start)} — the try's finally contains a return, break or continue, which can swallow an exception`);
		}
		if (node.type === "TryStatement" && node.handler) {
			sites.push({ kind: "catch", handler: node.handler, line: lineOf(starts, node.handler.start), body: node.handler.body, param: paramName(node.handler) });
		}
		if (node.type === "CallExpression") {
			const method = promiseHandlerCall(node);
			if (method === "catch" || method === "then") {
				const handler = handlerArgument(node, method);
				if (handler) {
					sites.push({ kind: "." + method, handler, line: lineOf(starts, calleeToken(node)), body: handler.body, param: paramName(handler) });
				}
			}
		}
	};
	walkAst(ast, null, visit);

	const gateCache = new Map();
	const gateAllowed = (name) => {
		if (!gateCache.has(name)) gateCache.set(name, codecBindingOk(ast, name, dir));
		return gateCache.get(name);
	};

	for (const site of sites) {
		const fn = enclosingFunctionName(parents, site.handler ?? { start: -1 });
		site.fn = fn;
		// An exemption covers ONE site: two catches sharing an exempt line are not both covered (the reviewer's b11).
		let exempt = exemptionAbove(lines, site.line);
		if (exempt !== null) {
			if (usedExemptLines.has(site.line - 1)) exempt = null;
			else usedExemptLines.add(site.line - 1);
		}
		// A .catch/.then handler argument must be an inline function; a try/catch's clause is the handler itself.
		// A non-inline handler passes only under a catch-exempt comment.
		if (site.kind !== "catch" && (!site.body || !inline(site.handler))) {
			if (!exempt) violations.push(`${file}:${site.line} — the ${site.kind} handler in ${fn} is not an inline function (${site.handler?.type ?? "none"}); it must be inline or carry a catch-exempt reason`);
			continue;
		}
		const gate = gateOf(site.body, site.param);
		let gateOk = false;
		if (gate === "isNameParseFailure") gateOk = gateAllowed("isNameParseFailure");
		if (gate === "isWireError") {
			gateOk = gateAllowed("isWireError");
			wireGates.push({ file, fn });
		}
		const throws = alwaysThrows(site.body);
		if (!gateOk && !throws && !exempt) {
			violations.push(`${file}:${site.line} — the ${site.kind} handler in ${fn} neither gates on the parse allowlist, nor always throws, nor carries a catch-exempt reason`);
		}
	}
	return { sites, violations, wireGates };
}

/** Strip comments and string/template literals (newlines preserved) so a source scan sees only code. */
function stripLiterals(source) {
	let out = "";
	let i = 0;
	const n = source.length;
	let mode = "code";
	while (i < n) {
		const c = source[i];
		const d = source[i + 1];
		if (mode === "code") {
			if (c === "/" && d === "/") {
				mode = "line";
				out += "  ";
				i += 2;
			} else if (c === "/" && d === "*") {
				mode = "block";
				out += "  ";
				i += 2;
			} else if (c === "'" || c === '"' || c === "`") {
				mode = c === "'" ? "single" : c === '"' ? "double" : "template";
				out += " ";
				i++;
			} else {
				out += c;
				i++;
			}
			continue;
		}
		if (mode === "line") {
			if (c === "\n") {
				mode = "code";
				out += c;
			} else out += " ";
			i++;
			continue;
		}
		if (mode === "block") {
			if (c === "*" && d === "/") {
				mode = "code";
				out += "  ";
				i += 2;
			} else out += c === "\n" ? "\n" : " ";
			i++;
			continue;
		}
		if (c === "\\") {
			out += "  ";
			i += 2;
			continue;
		}
		if ((mode === "single" && c === "'") || (mode === "double" && c === '"') || (mode === "template" && c === "`")) {
			mode = "code";
			out += " ";
			i++;
			continue;
		}
		out += c === "\n" ? "\n" : " ";
		i++;
	}
	return out;
}

/**
 * Every RegExp literal used as a PROPERTY VALUE inside a `toMatchObject(...)` call in `source`, as
 * `file:line — message` strings — the fleet vitest-regex guard's shape (digby#59 part 3, the r5 review: widened to
 * match it). On vitest 5.1.1/5.1.2 such an assertion matches ANYTHING — the assertion checks nothing — and it is the
 * only vacuous shape: `expect.objectContaining` standalone or wrapped, `toHaveProperty(path, /re/)`, `toStrictEqual`
 * and `toEqual` all compare a non-matching RegExp correctly. A property value at ANY depth counts (`{ a: { m: /re/ } }`
 * is as vacuous as `{ m: /re/ }`), and the `.rejects.` / `.resolves.` forms are the same call shape. Fix an assertion
 * with `expect.stringMatching(/re/)` or a separate `.toMatch(/re/)`.
 *
 * Parsed, never grepped: every test file is walked with Vite's exported `parseAst` (estree), so comments and strings
 * can never produce a finding, and the text-adjacent shapes a regex scan would misread (a ternary's `: /re/` arm, a
 * division, a quoted pattern) are invisible to it.
 * @param {string} file - the file's name (for the report)
 * @param {string} source - the file's text
 * @returns {string[]} one `file:line — why` per offending call
 */
export function findVacuousRegexMatchers(file, source) {
	const starts = [];
	for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
	const ast = parseAst(source);
	const out = [];
	walkAst(ast, null, (node) => {
		if (node.type !== "CallExpression") return;
		const callee = node.callee;
		if (callee?.type !== "MemberExpression") return;
		const name = callee.computed
			? callee.property?.type === "Literal" && typeof callee.property.value === "string" ? callee.property.value : null
			: callee.property?.type === "Identifier" ? callee.property.name : null;
		if (name !== "toMatchObject") return;
		for (const arg of node.arguments ?? []) {
			walkAst(arg, null, (n) => {
				if (n.type === "Property" && n.value?.type === "Literal" && typeof n.value.regex === "object" && n.value.regex !== null) {
					out.push(`${file}:${lineOf(starts, n.value.start)} — a RegExp literal as a property value inside toMatchObject(...) matches anything; assert with expect.stringMatching or toMatch`);
				}
			});
		}
	});
	return out;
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
