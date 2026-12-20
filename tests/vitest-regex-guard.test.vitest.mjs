/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/vitest-regex-guard.test.vitest.mjs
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
 * @fileoverview The vacuous-subset-matcher guard itself (see helpers/vitest-regex-guard.mjs): every `.mjs` under
 * tests/ must be free of RegExp values inside `toMatchObject(...)` — on vitest 5.1.1/5.1.2 such an assertion matches
 * anything — and the checker must flag the exact shapes it exists for and nothing else (the self-test, over inline
 * fixtures). Red-first by construction: if the checker stops matching, the self-test's `toHaveLength(1)` assertions
 * fail before the tree-wide scan can ever report a clean tree.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { findVacuousRegexMatchers, listSources } from "./helpers/vitest-regex-guard.mjs";

const TESTS = fileURLToPath(new URL(".", import.meta.url));

describe("no test asserts with a RegExp value inside toMatchObject (the vacuous-subset-matcher guard)", () => {
	it("every committed test file is free of the vacuous shape", () => {
		const files = listSources(TESTS);
		expect(files.length).toBeGreaterThan(0);
		const violations = files.flatMap((file) => findVacuousRegexMatchers(file, readFileSync(file, "utf8")));
		expect(violations, `vacuous matchers:\n${violations.join("\n")}`).toEqual([]);
	});

	it("the checker flags the exact shapes it exists for — and nothing else (the self-test)", () => {
		// The vacuous shapes (vitest 5.1.1/5.1.2): a RegExp property value, at any depth, in any toMatchObject form.
		const bad = "expect(x).toMatchObject({ ok: false, message: /nope/ });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", bad)).toHaveLength(1);
		const nested = "expect(x).toMatchObject({ a: { m: /zzz/ } });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", nested)).toHaveLength(1);
		const rejects = "await expect(p).rejects.toMatchObject({ message: /zzz/ });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", rejects)).toHaveLength(1);
		const resolves = "await expect(p).resolves.toMatchObject({ m: /zzz/ });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", resolves)).toHaveLength(1);
		// Array elements are vacuous too — nested in a property or top-level.
		const arrayElement = "expect(x).toMatchObject({ list: [/zzz/] });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", arrayElement)).toHaveLength(1);
		const topLevelArray = "expect(x).toMatchObject([/zzz/]);";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", topLevelArray)).toHaveLength(1);
		// So are the constructed forms and the conditional/logical value positions.
		const newRegExp = 'expect(x).toMatchObject({ m: new RegExp("zzz") });';
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", newRegExp)).toHaveLength(1);
		const regExpCall = 'expect(x).toMatchObject({ m: RegExp("zzz") });';
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", regExpCall)).toHaveLength(1);
		const ternary = "expect(x).toMatchObject({ m: c ? /a/ : /b/ });";
		// Both arms are RegExp values — each is flagged.
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", ternary)).toHaveLength(2);
		const logical = "expect(x).toMatchObject({ m: c || /a/ });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", logical)).toHaveLength(1);
		const templateKey = "expect(x)[`toMatchObject`]({ m: /zzz/ });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", templateKey)).toHaveLength(1);
		const inlineSpread = "expect(x).toMatchObject({ ...{ m: /zzz/ } });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", inlineSpread)).toHaveLength(1);
		// …and none of the shapes that are fine: plain values, the stringMatching fix, and every matcher that is not
		// vacuous — the asymmetric matchers compare a RegExp correctly, so the walk stops at their calls and closures.
		const plain = 'expect(x).toMatchObject({ ok: false, name: "TypeError" });';
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", plain)).toEqual([]);
		const stringMatching = "expect(x).toMatchObject({ m: expect.stringMatching(/zzz/) });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", stringMatching)).toEqual([]);
		const otherMatchers = 'expect(x).toEqual({ m: /zzz/ }); expect(x).toHaveProperty("m", /zzz/); expect(x).toStrictEqual({ m: /zzz/ });';
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", otherMatchers)).toEqual([]);
		const objectContainingWrapped = "expect(x).toMatchObject(expect.objectContaining({ m: /z/ }));";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", objectContainingWrapped)).toEqual([]);
		const objectContainingProperty = "expect(x).toMatchObject({ a: expect.objectContaining({ m: /z/ }) });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", objectContainingProperty)).toEqual([]);
		const arrayContaining = "expect(x).toMatchObject({ a: expect.arrayContaining([{ m: /z/ }]) });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", arrayContaining)).toEqual([]);
		const toSatisfy = "expect(x).toMatchObject({ a: expect.toSatisfy((v) => /z/.test(v)) });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", toSatisfy)).toEqual([]);
		// The parser sees nodes, not text: a quoted pattern or a comment cannot produce a finding.
		const quoted = 'const s = "expect(x).toMatchObject({ m: /zzz/ });";';
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", quoted)).toEqual([]);
		const commented = "// expect(x).toMatchObject({ m: /zzz/ });";
		expect(findVacuousRegexMatchers("t.test.vitest.mjs", commented)).toEqual([]);
	});
});
