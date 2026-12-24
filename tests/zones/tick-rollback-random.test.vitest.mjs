/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/tick-rollback-random.test.vitest.mjs
 *	@Date: 2026-12-23T16:12:44-08:00 (1798071164)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T16:12:44-08:00 (1798071164)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#90, a random run: marks, due zones, ticks, rollbacks, conflict restarts and commits in any order over
 * the compile tick, against a plain reference: every mark is served by a COMMITTED pass that began after it (a mark that lands while
 * a pass runs needs a later pass). The generator is mulberry32, checked here not to repeat within the draws the runs use; the rows
 * print how many different runs were covered, and two faults built into the stand-in action show that the run finds a tick that
 * forgets what a rolled-back pass served.
 */

import { describe, expect, it } from "vitest";
import { mulberry32, simulate } from "../helpers/rollback-sim.mjs";

const SEEDS = 300;
const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);

describe("the generator (mulberry32)", () => {
	it("does not repeat within the draws a run set uses: no three draws in a row come twice, from any of the seeds", () => {
		// A single draw is 32 bits, so two equal single draws are expected by chance; a repeated run of three is a cycle.
		const draws = 20_000;
		for (const seed of [1, 2, 3, 0xdeadbeef]) {
			const rand = mulberry32(seed);
			const values = Array.from({ length: draws }, () => rand());
			const triples = new Set();
			for (let i = 0; i + 2 < draws; i++) triples.add(`${values[i]},${values[i + 1]},${values[i + 2]}`);
			expect(triples.size).toBe(draws - 2);
		}
	});
});

describe("marks, passes, rollbacks, restarts and commits in any order (CLDMV/digby#90)", () => {
	it(`every mark is served by a committed pass that began after it, in each of ${SEEDS} runs`, async () => {
		const kinds = new Set();
		let committed = 0;
		let rolledBack = 0;
		const found = [];
		for (const seed of seeds) {
			const run = await simulate({ seed });
			kinds.add(run.key);
			committed += run.committed;
			rolledBack += run.rolledBack;
			for (const violation of run.violations) found.push(`seed ${seed}: ${violation}`);
		}
		console.log(`random run: ${kinds.size} different runs over ${SEEDS} seeds, ${committed} committed and ${rolledBack} rolled-back ticks`);
		expect(found).toEqual([]);
		expect(kinds.size).toBe(SEEDS); // the runs differ: no seed repeats another's draws
		expect(rolledBack).toBeGreaterThan(SEEDS); // the rollbacks are really in the mix
		expect(committed).toBeGreaterThan(SEEDS);
	});

	for (const fault of ["all", "alternate"]) {
		it(`a fault built into the stand-in (fault "${fault}": hooks taken and ${fault === "all" ? "never" : "only half of them"} run) is found`, async () => {
			let violated = 0;
			for (const seed of seeds) {
				const run = await simulate({ seed, fault });
				if (run.violations.length > 0) violated++;
			}
			console.log(`random run, fault "${fault}": ${violated} of ${SEEDS} runs reported a mark that was never served`);
			expect(violated).toBeGreaterThan(SEEDS / 10);
		});
	}
});
