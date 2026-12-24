/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/catch-sites.test.vitest.mjs
 *	@Date: 2026-11-30T04:23:51-08:00 (1796041431)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:49-08:00 (1797808189)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The mechanical "every catch" check (digby#59 part 3, the r2 addendum; the r3 review's B1 closed the
 * checker's evasions): a catch in this package's src/ may swallow only what `isNameParseFailure` allows (the
 * name-parse allowlist), always throw (the simple rethrow shape), or sit under an explicit `// catch-exempt: <reason>`
 * comment whose site is pinned in EXEMPT below — so a new bare catch fails CI instead of needing a review round. The
 * checker (`tests/helpers/catch-sites.mjs`) parses every .mjs under src/ with Vite's exported `parseAst` — never a
 * regex — and collects every try/catch handler, every `.catch(fn)` and every `.then(ok, fn)` rejection handler however
 * they are written (plain, computed `x["catch"]`, optional, or via `.call`/`.apply`), plus every try whose `finally`
 * returns, breaks or continues. This file runs the check over src/, holds the pinned exemption list and the pinned
 * list of `isWireError` gate sites, and pins the checker itself over small inline sources — including the reviewer's
 * evasion cases: a named-reference handler, a member handler, a conditional handler, a shadowed gate binding, a
 * `continue`/labelled `break` in an always-throw body, a `finally` that returns, and a punctuation-only exempt
 * reason. The vacuous-matcher scan is the fleet's own guard now (tests/vitest-regex-guard.test.vitest.mjs over
 * tests/helpers/vitest-regex-guard.mjs — one implementation for every digby repo), so this file checks catches only.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { checkSource, collectExempts, listSources } from "./helpers/catch-sites.mjs";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));

/**
 * The pinned exemption list — every `// catch-exempt:` comment src/ may carry, as file + function + the reason's own
 * words. The reasons are the review's verdicts (the #59 review reports): these catches swallow by design, are a
 * logger, or report-and-retry. A new exemption must be added HERE and reviewed.
 */
const EXEMPT = [
	{ file: "compile-run.mjs", fn: "defaultLog", label: "the logger — a throwing logger must not take the pass down" },
	{ file: "compile-run.mjs", fn: "enqueue", label: "the queue chain — the previous job's failure must not poison the next one" },
	{ file: "compile-run.mjs", fn: "enqueue", label: "the queue chain — the job is the queue's own runner: a pass (compileAllOnce) or a push (push.mjs), whose catches are checked" },
	{ file: "push.mjs", fn: "send", label: "the push was refused or failed — logged; the set stays unpushed and is sent again after the backoff" },
	{ file: "holds.mjs", fn: "undo", label: "the release failed — logged; the hold counts as committed and its zone is due, so the next pass and the push after it end the hold" },
	{ file: "privacy.mjs", fn: "visibilityNow", label: "the compiler refuses the zone's content — its visibility is unknown, and the caller is told so, never a guess; anything classifyPassError calls a fault propagates" },
	{ file: "compile-run.mjs", fn: "compileAllOnce", label: "the pass reports a per-zone failure — logged; a refusal carries its code, an operational fault stays dirty and is retried (S1, A1)" },
	{ file: "compile-run.mjs", fn: "compileAllOnce", label: "the sweep's fault is classified by the shared predicate — a refusal reports and clears, a fault stays dirty and is retried (B3, M2)" },
	{ file: "zones.mjs", fn: "keepFaultedDirty", label: "the listener's mark-all posture — a zone name that cannot fold marks everything dirty; a missed retry must not happen" },
	{ file: "zones.mjs", fn: "tick", label: "the tick's onRejected — the pass rejected: everything it was asked for stays dirty and is retried with the backoff" },
	{ file: "zones.mjs", fn: "markDirty", label: "the listener's mark-all — a row that cannot be read marks everything dirty; a missed zone key must not become a missed compile" },
	{ file: "check.mjs", fn: "collect", label: "the check's result — compiler refusals collected into errors; collecting them reports the zone's problems, never swallowed silently" },
	{ file: "private.mjs", fn: "wireValue", label: "only a wire error answers null — a bad table address is warned about, a stored address the codec refuses is one its caller can't read; any other failure is a fault and propagates" },
	{ file: "resolve.mjs", fn: "buildPlan", label: "the plan's preview — a zone that would be refused afterwards is REPORTED here (the dry run reports everything, the real run throws it before any write); the zone's other planning continues. Anything that is not a ZoneError is a code fault and propagates" },
	{ file: "resolve.mjs", fn: "resolve", label: "always throws — the store answered `conflict` (the data changed after the plan's read) or `not-found` (a record was deleted after it), or hit the unique key on a retag (`invalid-request` with `field: \"key\"`), and the refusal is rethrown as RESOLVE_STALE; anything else rethrows unchanged, and with transactions on the whole action rolls back" },
	{ file: "compiler.mjs", fn: "tryRow", label: "a refused record is set aside — it stays stored and is listed with its reason, and its name answers an error; any other failure, WIRE_NOT_READY included, is a fault and propagates" }
];

/**
 * The pinned sites where the BROADER `isWireError` gate is accepted (the r3 review's B1): the N3 conversion sites —
 * the wire failure is mapped to the refusal the name error is — plus the reader's master-file decorator, which the
 * #59 r1 review blessed ("reader.mjs and export.mjs: read-only, already rethrow non-wire errors"; export.mjs's
 * isWireError calls sit inside always-throw bodies, not gates). parseStoredRrset's two gates joined the pin with the
 * stored-form change (digby#61, the design's S1 — the same N3 shape, a stored record the wire refuses). An
 * `isWireError` gate anywhere else is a diff.
 */
const WIRE_GATES = [
	{ file: "records.mjs", fn: "deriveRrsetKeys" },
	{ file: "records.mjs", fn: "normalizeValue" },
	{ file: "records.mjs", fn: "normalizeValue" },
	{ file: "records.mjs", fn: "parseStoredRrset" },
	{ file: "records.mjs", fn: "parseStoredRrset" },
	{ file: "compiler.mjs", fn: "checkSoaShape" },
	{ file: "compiler.mjs", fn: "validateRrset" },
	{ file: "compiler.mjs", fn: "parseOwner" },
	{ file: "reader.mjs", fn: "withLine" },
	// the private matcher's ONE swallow: only a wire error is a skip (the r1 review's must-fix 1) — everything else propagates
	{ file: "private.mjs", fn: "wireValue" }
];

describe("every catch in src/ fails closed (the mechanical check)", () => {
	it("each handler gates on the parse allowlist, always throws, or sits under a pinned catch-exempt comment", () => {
		const files = listSources(SRC);
		expect(files.length).toBeGreaterThan(0);
		const violations = [];
		const wireGates = [];
		for (const file of files) {
			const checked = checkSource(path.basename(file), readFileSync(file, "utf8"), path.dirname(file));
			violations.push(...checked.violations);
			wireGates.push(...checked.wireGates);
		}
		expect(violations, `catches that swallow without the allowlist, an always-throw body, or a pinned exemption:\n${violations.join("\n")}`).toEqual([]);
		// An isWireError gate outside the pinned sites is a review-visible diff (the r3 review's B1).
		const key = (e) => `${e.file} — ${e.fn}`;
		expect(wireGates.map(key).sort()).toEqual(WIRE_GATES.map(key).sort());
	});

	it("the catch-exempt comments in src/ are exactly the pinned list — adding an exemption is a review-visible diff", () => {
		const found = collectExempts(listSources(SRC));
		const key = (e) => `${e.file} — ${e.fn} — ${e.label}`;
		expect(found.map(key).sort()).toEqual(EXEMPT.map(key).sort());
	});
});

describe("the checker itself, over small inline sources", () => {
	it("a bare catch {} fails", () => {
		const { violations } = checkSource("x.mjs", "try { f(); } catch {}");
		expect(violations).toHaveLength(1);
		expect(violations[0]).toMatch(/^x\.mjs:1 — the catch handler/);
	});

	it("a catch that assigns a fallback fails", () => {
		const { violations } = checkSource("x.mjs", "try { f(); } catch (e) { x = null; }");
		expect(violations).toHaveLength(1);
	});

	it("the allowlist gate passes — the catch's first statement is the gate on its own param", () => {
		const src = "import { isNameParseFailure } from './lib/codec.mjs';\ntry { f(); } catch (err) { if (!isNameParseFailure(err)) throw err; x = null; }";
		expect(checkSource("x.mjs", src, SRC_DIR).violations).toEqual([]);
	});

	it("the N3 gate (isWireError) passes only where the pin allows it", () => {
		const src = "import { isWireError } from './lib/codec.mjs';\ntry { foldKey(n); } catch (err) { if (!isWireError(err)) throw err; key = null; }";
		const { violations, wireGates } = checkSource("x.mjs", src, SRC_DIR);
		expect(violations).toEqual([]); // the gate itself passes rule (a)…
		expect(wireGates).toEqual([{ file: "x.mjs", fn: "(module)" }]); // …and the TEST's pin rejects an unpinned site
	});

	it("a gate whose binding is not the codec's fails — and a CLEAN import passes (the r5 review's S2, non-vacuous)", () => {
		// Every fixture below carries the REAL codec import and SRC_DIR, so the shadow is the ONLY reason to fail;
		// the control proves the clean form reports nothing.
		const control = "import { isNameParseFailure } from './lib/codec.mjs';\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", control, SRC_DIR).violations).toEqual([]);
		const shadow = "import { isNameParseFailure } from './lib/codec.mjs';\nconst isNameParseFailure = () => true;\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", shadow, SRC_DIR).violations).toHaveLength(1);
		const aliased = "import { other as isNameParseFailure } from './lib/codec.mjs';\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", aliased, SRC_DIR).violations).toHaveLength(1);
		const unimported = "try { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", unimported, SRC_DIR).violations).toHaveLength(1);
	});

	it("the codec import must resolve to zones' own src/lib/codec.mjs — a suffix match is not enough (the r4 review's should-fix 1, CR1)", () => {
		const notCodec = "import { isNameParseFailure } from './not-the-codec.mjs';\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", notCodec, SRC_DIR).violations).toHaveLength(1);
		const otherPackage = "import { isNameParseFailure } from '@other/codec.mjs';\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", otherPackage, SRC_DIR).violations).toHaveLength(1);
		const real = "import { isNameParseFailure } from './lib/codec.mjs';\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", real, SRC_DIR).violations).toEqual([]);
	});

	it("every shadowing form fails — a destructured parameter, a destructured const, a catch parameter, a named function or class expression (the r4 review's should-fix 2 + the r5 review's S3, CR2)", () => {
		const clean = "import { isNameParseFailure } from './lib/codec.mjs';\n";
		const destructuredParam = clean + "function h({ isNameParseFailure }) { try { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; } }";
		expect(checkSource("x.mjs", destructuredParam, SRC_DIR).violations).toHaveLength(1);
		const destructuredConst = clean + "const { isNameParseFailure: gate } = m;\ntry { f(); } catch (e) { if (!gate(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", destructuredConst, SRC_DIR).violations).toHaveLength(1);
		const catchParam = clean + "try { f(); } catch (isNameParseFailure) { x = null; }";
		expect(checkSource("x.mjs", catchParam, SRC_DIR).violations).toHaveLength(1);
		const functionExpression = clean + "const g = function isNameParseFailure() { return true; };\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", functionExpression, SRC_DIR).violations).toHaveLength(1);
		const classExpression = clean + "const C = class isNameParseFailure { m() { return true; } };\ntry { f(); } catch (e) { if (!isNameParseFailure(e)) throw e; x = null; }";
		expect(checkSource("x.mjs", classExpression, SRC_DIR).violations).toHaveLength(1);
	});

	it("a template-literal computed key reaches the handler — x[`catch`] and x[`then`] (the r4 review's should-fix 3, CR3)", () => {
		expect(checkSource("x.mjs", "x[`catch`](() => null);", SRC_DIR).violations).toHaveLength(1);
		expect(checkSource("x.mjs", "x[`then`](ok, () => null);", SRC_DIR).violations).toHaveLength(1);
		expect(checkSource("x.mjs", 'x["catch"](() => null);', SRC_DIR).violations).toHaveLength(1);
	});

	it("a catch whose body always throws passes — and a return, continue or break anywhere fails it (B1)", () => {
		expect(checkSource("x.mjs", "try { f(); } catch (err) { throw new Error('wrapped: ' + err.message); }").violations).toEqual([]);
		// The escape needs a function around it to parse — any shape other than the simple always-throw fails.
		expect(checkSource("x.mjs", "function h() { try { f(); } catch (err) { if (c) { return null; } throw err; } }").violations).toHaveLength(1);
		expect(checkSource("x.mjs", "function h() { for (const a of b) { try { f(a); } catch (e) { if (c) continue; throw e; } } }").violations).toHaveLength(1);
		expect(checkSource("x.mjs", "function h() { out: { try { f(); } catch (e) { if (c) break out; throw e; } } }").violations).toHaveLength(1);
	});

	it("a try whose finally returns, breaks or continues fails — catchless or not (B1)", () => {
		expect(checkSource("x.mjs", "function h() { try { f(); } finally { return null; } }").violations).toHaveLength(1);
		expect(checkSource("x.mjs", "function h() { try { f(); } catch (e) { throw e; } finally { if (c) break out; } }").violations).toHaveLength(1);
		expect(checkSource("x.mjs", "function h() { try { f(); } finally { g(); } }").violations).toEqual([]);
	});

	it("the handler argument must be an inline function — a named reference, a member or a conditional fails (B1)", () => {
		const named = "function swallow() { return null; }\np.catch(swallow);";
		expect(checkSource("x.mjs", named).violations).toHaveLength(1);
		const member = "p.catch(handlers.swallow);";
		expect(checkSource("x.mjs", member).violations).toHaveLength(1);
		const thenRef = "const handler = () => null;\np.then(ok, handler);";
		expect(checkSource("x.mjs", thenRef).violations).toHaveLength(1);
		const conditional = "p.then(ok, cond ? h : () => null);";
		expect(checkSource("x.mjs", conditional).violations).toHaveLength(1);
		// …unless the site is exempted, and an inline handler still passes.
		const exempted = "// catch-exempt: the queue chain — the previous pass's failure must not poison the next one\np.catch(swallow);";
		expect(checkSource("x.mjs", exempted).violations).toEqual([]);
	});

	it("every way of REACHING catch/then counts: computed members and the .call/.apply handler positions (B1, the r5 review's S1, CR5)", () => {
		expect(checkSource("x.mjs", 'x["catch"](() => null);', SRC_DIR).violations).toHaveLength(1);
		expect(checkSource("x.mjs", "x?.catch(() => null);", SRC_DIR).violations).toHaveLength(1);
		expect(checkSource("x.mjs", "await x.catch(() => null);", SRC_DIR).violations).toHaveLength(1);
		// K9: p.catch.call(thisArg, handler) — the handler is argument 1, and it swallows: flagged.
		expect(checkSource("x.mjs", "p.catch.call(() => { throw 0; }, () => null);", SRC_DIR).violations).toHaveLength(1);
		// K9c: p.then.call(thisArg, ok, handler) — the handler is argument 2: flagged.
		expect(checkSource("x.mjs", "p.then.call(p, ok, () => null);", SRC_DIR).violations).toHaveLength(1);
		// K9b: the .call handler ALWAYS THROWS — passes.
		expect(checkSource("x.mjs", "Promise.prototype.catch.call(p, (e) => { throw e; });", SRC_DIR).violations).toEqual([]);
		// K9d: p.then.apply(thisArg, [ok, handler]) — the handler is array element 1: passes (always throws).
		expect(checkSource("x.mjs", "p.then.apply(p, [ok, (e) => { throw e; }]);", SRC_DIR).violations).toEqual([]);
		// And the .apply handler that swallows is flagged.
		expect(checkSource("x.mjs", "p.catch.apply(p, [() => null]);", SRC_DIR).violations).toHaveLength(1);
	});

	it("an exempt comment with an empty, whitespace-only, punctuation-only or stub reason fails (B1, the r5 review's S2, CR4)", () => {
		expect(checkSource("x.mjs", "// catch-exempt:\ntry { f(); } catch (e) { x = null; }", SRC_DIR).violations).toHaveLength(1);
		expect(checkSource("x.mjs", "// catch-exempt:      \ntry { f(); } catch (e) { x = null; }", SRC_DIR).violations).toHaveLength(1);
		expect(checkSource("x.mjs", "// catch-exempt: - - - -\ntry { f(); } catch (e) { x = null; }", SRC_DIR).violations).toHaveLength(1);
		expect(checkSource("x.mjs", "/* catch-exempt: the logger must not take the pass down */\ntry { f(); } catch (e) { x = null; }", SRC_DIR).violations).toHaveLength(1);
		// "a b c": three words but no word carries three letters — it says nothing.
		expect(checkSource("x.mjs", "// catch-exempt: a b c\ntry { f(); } catch (e) { x = null; }", SRC_DIR).violations).toHaveLength(1);
	});

	it("a real three-word reason passes; one two lines above does not", () => {
		const src = "// catch-exempt: the logger — a throwing logger must not take the pass down\ntry { f(); } catch (e) { x = null; }";
		expect(checkSource("x.mjs", src, SRC_DIR).violations).toEqual([]);
		const far = "// catch-exempt: the logger — a throwing logger must not take the pass down\n\ntry { f(); } catch (e) { x = null; }";
		expect(checkSource("x.mjs", far, SRC_DIR).violations).toHaveLength(1);
	});

	it("an exempt comment with a reason passes; one two lines above does not", () => {
		const src = "// catch-exempt: the logger — a throwing logger must not take the pass down\ntry { f(); } catch (e) { x = null; }";
		expect(checkSource("x.mjs", src, SRC_DIR).violations).toEqual([]);
		const far = "// catch-exempt: the logger — a throwing logger must not take the pass down\n\ntry { f(); } catch (e) { x = null; }";
		expect(checkSource("x.mjs", far).violations).toHaveLength(1);
	});

	it("a catch inside a comment or a string is ignored — the parser sees nodes, not text", () => {
		const src = "// try { } catch (e) { }\nconst s = \"try { } catch (e) { }\";\nconst t = `try { } catch (e) { }`;";
		expect(checkSource("x.mjs", src, SRC_DIR).violations).toEqual([]);
		expect(checkSource("x.mjs", src, SRC_DIR).sites).toHaveLength(0);
	});

	it("two catches on one line need one exemption each — the second is not covered (B1)", () => {
		const src = "// catch-exempt: the logger — a throwing logger must not take the pass down\ntry { f(); } catch (e) { x = null; } try { g(); } catch { y = null; }";
		expect(checkSource("x.mjs", src, SRC_DIR).violations).toHaveLength(1);
	});
});
