/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/catch-sites.test.vitest.mjs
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
 * @fileoverview The mechanical "every catch" check (digby#59 part 3, the r2 addendum): a catch in this package's src/
 * may swallow only what `isNameParseFailure` allows (the name-parse allowlist), always throw (the simple rethrow
 * shape), or sit under an explicit `// catch-exempt: <reason>` comment whose site is pinned in EXEMPT below — so a new
 * bare catch fails CI instead of needing a review round. The checker (`tests/helpers/catch-sites.mjs`) parses every
 * .mjs under src/ with Vite's exported `parseAst` — never a regex — and collects every try/catch handler, every inline
 * `.catch(fn)`, and every inline `.then(ok, fn)` rejection handler. This file runs the check over src/, holds the
 * pinned exemption list (adding an exemption is a test diff in review), and pins the checker itself over small inline
 * sources: a bare `catch {}` fails, a swallow fails, the allowlist gate passes, a rethrow passes, `.catch(() => null)`
 * fails, an empty catch-exempt reason fails, and a catch inside a comment or a string is ignored.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkSource, collectExempts, listSources } from "./helpers/catch-sites.mjs";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/**
 * The pinned exemption list — every `// catch-exempt:` comment src/ may carry, as file + function + the reason's own
 * words. The reasons are the review's verdicts (zones-followups-3 REPORT.md): these catches swallow by design, are a
 * logger, or rethrow everything themselves. A new exemption must be added HERE and reviewed.
 */
const EXEMPT = [
	{ file: "compile-run.mjs", fn: "defaultLog", label: "the logger — a throwing logger must not take the pass down" },
	{ file: "compile-run.mjs", fn: "compileAll", label: "the queue chain — the previous pass's failure must not poison the next one" },
	{ file: "compile-run.mjs", fn: "compileAllOnce", label: "the pass reports a per-zone failure — logged; a refusal carries its code, an operational fault stays dirty and is retried (S1, A1)" },
	{ file: "compile-run.mjs", fn: "compileAllOnce", label: "the orphan-sweep fault is reported fault:true — the removed zone stays dirty and the sweep is retried (B3)" },
	{ file: "zones.mjs", fn: "keepFaultedDirty", label: "the listener's mark-all posture — a zone name that cannot fold marks everything dirty; a missed retry must not happen" },
	{ file: "zones.mjs", fn: "tick", label: "the tick's onRejected — the pass rejected: everything it was asked for stays dirty and is retried with the backoff" },
	{ file: "zones.mjs", fn: "markDirty", label: "the listener's mark-all — a row that cannot be read marks everything dirty; a missed zone key must not become a missed compile" }
];

describe("every catch in src/ fails closed (the mechanical check)", () => {
	it("each handler gates on the parse allowlist, always throws, or sits under a pinned catch-exempt comment", () => {
		const files = listSources(SRC);
		expect(files.length).toBeGreaterThan(0);
		const violations = [];
		for (const file of files) {
			const { violations: mine } = checkSource(file, readFileSync(file, "utf8"));
			violations.push(...mine);
		}
		expect(violations, `catches that swallow without the allowlist, an always-throw body, or a pinned exemption:\n${violations.join("\n")}`).toEqual([]);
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
		const src = "try { f(); } catch (err) { if (!isNameParseFailure(err)) throw err; x = null; }";
		expect(checkSource("x.mjs", src).violations).toEqual([]);
	});

	it("the N3 gate (isWireError) passes the same way", () => {
		const src = "try { f(); } catch (err) { if (!isWireError(err)) throw err; x = null; }";
		expect(checkSource("x.mjs", src).violations).toEqual([]);
	});

	it("a catch whose body always throws passes — and a return anywhere fails it", () => {
		expect(checkSource("x.mjs", "try { f(); } catch (err) { throw new Error('wrapped: ' + err.message); }").violations).toEqual([]);
		// The return needs a function around it to parse — any shape other than the simple always-throw fails.
		expect(checkSource("x.mjs", "function h() { try { f(); } catch (err) { if (ok) return null; throw err; } }").violations).toHaveLength(1);
	});

	it("a .catch(() => null) fails and a .then(ok, swallow) fails", () => {
		expect(checkSource("x.mjs", "p.catch(() => null);").violations).toHaveLength(1);
		expect(checkSource("x.mjs", "p.then(done, () => {});").violations).toHaveLength(1);
	});

	it("an exempt comment with an empty reason fails", () => {
		const src = "// catch-exempt:\ntry { f(); } catch (e) { x = null; }";
		expect(checkSource("x.mjs", src).violations).toHaveLength(1);
	});

	it("an exempt comment with a reason passes", () => {
		const src = "// catch-exempt: the logger — a throwing logger must not take the pass down\ntry { f(); } catch (e) { x = null; }";
		expect(checkSource("x.mjs", src).violations).toEqual([]);
	});

	it("a catch inside a comment or a string is ignored — the parser sees nodes, not text", () => {
		const src = "// try { } catch (e) { }\nconst s = \"try { } catch (e) { }\";\nconst t = `try { } catch (e) { }`;";
		expect(checkSource("x.mjs", src).violations).toEqual([]);
		expect(checkSource("x.mjs", src).sites).toHaveLength(0);
	});
});
