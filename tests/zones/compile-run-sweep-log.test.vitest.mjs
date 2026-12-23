/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/compile-run-sweep-log.test.vitest.mjs
 *	@Date: 2026-12-23T14:00:00-08:00 (1798063200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T14:00:00-08:00 (1798063200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#86: the removed-zone sweep's summary line names the records it deleted. The ids of the
 * records that were really deleted, in the order the pass read them, up to 20 per pass and then "and N more": ids only,
 * no names and no record content. A pass that deletes nothing logs as before, and so does one that ends in rummage's
 * conflict restart (nothing it did there lasts, so it names nothing as deleted). The pass runs over injected
 * `query` / `apply` / `log`, as in compile-run.test.vitest.mjs.
 */

import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { TYPE } from "../../src/lib/codec.mjs";

const NOW = new Date(Date.UTC(2026, 11, 23));
const GONE = "gone.example.com.";

/** `count` rrset records of a zone that is not stored, with ids `rec-01`, `rec-02`, … and a name and content a log must not carry. */
const leftovers = (count) =>
	Array.from({ length: count }, (_, i) => ({
		id: `rec-${String(i + 1).padStart(2, "0")}`,
		rowVersion: 1,
		zone: GONE,
		name: `secret-host-${i + 1}.${GONE}`,
		type: TYPE.A,
		view: null,
		ttl: null,
		records: [{ address: `10.0.10.${i + 1}` }],
		comment: null,
		source: "manual"
	}));

/** The pass over those records with no stored zone; `apply` answers per call number (1-based). */
async function sweep(count, behave = () => ({ status: "tombstoned" }), extra = {}) {
	const rrsets = leftovers(count);
	const lines = [];
	let call = 0;
	const apply = async (mutation) => {
		call++;
		return behave(call, mutation);
	};
	await compileAll({ query: async (type) => (type === "zone" ? [] : rrsets.map((r) => ({ ...r }))), apply, options: { now: NOW }, snapshots: new Map(), log: (line) => lines.push(line), ...extra });
	return { lines, summary: lines.find((line) => /orphaned rrset record/.test(line)) ?? null };
}
const idList = (from, to) =>
	Array.from({ length: to - from + 1 }, (_, i) => `rec-${String(from + i).padStart(2, "0")}`).join(", ");
const conflict = () => Object.assign(new Error("the action read data that changed before its first write; it restarts"), { code: "action-conflict" });

describe("the removed-zone sweep names the records it deleted (CLDMV/digby#86)", () => {
	it("one record: its id is on the summary line", async () => {
		const { summary } = await sweep(1);
		expect(summary).toMatch(/^1 orphaned rrset record tombstoned \(their zone was removed — the r3 review's S-new-3\): deleted rec-01$/);
	});

	it("20 records: all 20 ids are named and nothing is cut", async () => {
		const { summary } = await sweep(20);
		expect(summary).toMatch(/^20 orphaned rrset records tombstoned /);
		expect(summary).toMatch(new RegExp(`: deleted ${idList(1, 20)}$`));
	});

	it("21 records: the first 20 ids are named, then 'and 1 more'", async () => {
		const { summary } = await sweep(21);
		expect(summary).toMatch(/^21 orphaned rrset records tombstoned /);
		expect(summary).toMatch(new RegExp(`: deleted ${idList(1, 20)} and 1 more$`));
		expect(summary).not.toContain("rec-21");
	});

	it("25 records: the count of the rest is exact", async () => {
		const { summary } = await sweep(25);
		expect(summary).toMatch(new RegExp(`: deleted ${idList(1, 20)} and 5 more$`));
	});

	it("a delete that fails is not named as deleted, and the line still counts it as faulted", async () => {
		const { summary } = await sweep(3, (call) => {
			if (call === 2) throw new Error("the store is unreachable");
			return { status: "tombstoned" };
		});
		expect(summary).toMatch(/^2 orphaned rrset records tombstoned, 1 faulted \(their zone was removed — the r3 review's S-new-3\): deleted rec-01, rec-03$/);
		expect(summary).not.toContain("rec-02");
	});

	it("a record the store answers `noop` for was already gone, so it is not named as deleted by this pass", async () => {
		const { summary } = await sweep(2, (call) => ({ status: call === 1 ? "noop" : "tombstoned" }));
		expect(summary).toMatch(/: deleted rec-02$/);
		expect(summary).not.toContain("rec-01");
	});

	it("when no delete lands the line is the one it was, with no list", async () => {
		const { summary } = await sweep(2, () => {
			throw new Error("the store is unreachable");
		});
		expect(summary).toBe("0 orphaned rrset records tombstoned, 2 faulted (their zone was removed — the r3 review's S-new-3)");
	});

	it("the line carries ids only: no record name, no zone name outside the failure lines, no content", async () => {
		const { summary } = await sweep(3);
		expect(summary).not.toMatch(/secret-host|gone\.example|10\.0\.10\./);
	});

	it("a pass that ends in the conflict restart names nothing as deleted, and writes no summary line", async () => {
		const { lines } = await sweep(3, () => {
			throw conflict();
		}, { due: true });
		expect(lines.filter((line) => /deleted|tombstoned/.test(line))).toEqual([]);
	});

	it("a conflict after a delete landed: the pass names nothing as deleted (the attempt is rolled back)", async () => {
		const { lines } = await sweep(3, (call) => {
			if (call === 2) throw conflict();
			return { status: "tombstoned" };
		}, { due: true });
		expect(lines).toEqual([]);
	});

	it("inside an action the line waits for the commit, and is written once", async () => {
		const held = [];
		const { lines } = await sweep(2, undefined, { afterCommit: (fn) => (held.push(fn), true) });
		expect(lines).toEqual([]);
		expect(held).toHaveLength(1);
		held[0]();
		expect(lines).toEqual(["2 orphaned rrset records tombstoned (their zone was removed — the r3 review's S-new-3): deleted rec-01, rec-02"]);
	});

	it("an action that ends in the middle of the clean-up is rolled back: no line names what it deleted", async () => {
		// The callback is held while the action is open. From the second delete on the action has ended: it takes no more callbacks.
		let open = true;
		const held = [];
		const { lines } = await sweep(
			3,
			(call) => {
				if (call === 1) return { status: "tombstoned" };
				open = false;
				held.length = 0;
				throw Object.assign(new Error("the action passed its deadline"), { code: "action-deadline" });
			},
			{ afterCommit: (fn) => open && (held.push(fn), true) }
		);
		expect(lines).toHaveLength(2);
		expect(lines.every((line) => /could not tombstone the orphaned rrset rec-0[23]/.test(line))).toBe(true);
	});

	it("outside an action (`afterCommit` answers false) the line is written at once", async () => {
		const { summary } = await sweep(1, undefined, { afterCommit: () => false });
		expect(summary).toMatch(/: deleted rec-01$/);
	});

	it("the callback is asked for once, before the first delete", async () => {
		const order = [];
		await sweep(
			2,
			() => (order.push("delete"), { status: "tombstoned" }),
			{ afterCommit: () => (order.push("afterCommit"), true) }
		);
		expect(order).toEqual(["afterCommit", "delete", "delete"]);
	});

	it("a pass with nothing to clean up does not ask for a callback", async () => {
		let asked = 0;
		await sweep(0, undefined, { afterCommit: () => (asked++, true) });
		expect(asked).toBe(0);
	});

	it("a pass that ends in the conflict restart leaves the held callback with nothing to write", async () => {
		const held = [];
		const { lines } = await sweep(
			2,
			() => {
				throw conflict();
			},
			{ due: true, afterCommit: (fn) => (held.push(fn), true) }
		);
		held.forEach((fn) => fn());
		expect(lines).toEqual([]);
	});

	it("a record the store says was already gone is counted apart and not named", async () => {
		const { summary } = await sweep(2, (call) => ({ status: call === 1 ? "noop" : "tombstoned" }));
		expect(summary).toBe("1 orphaned rrset record tombstoned, 1 already gone (their zone was removed — the r3 review's S-new-3): deleted rec-02");
	});

	it("when every record was already gone the line counts none as tombstoned and names none", async () => {
		const { summary } = await sweep(2, () => ({ status: "noop" }));
		expect(summary).toBe("0 orphaned rrset records tombstoned, 2 already gone (their zone was removed — the r3 review's S-new-3)");
	});
});
