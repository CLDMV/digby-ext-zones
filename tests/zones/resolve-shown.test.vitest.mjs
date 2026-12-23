/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/resolve-shown.test.vitest.mjs
 */

/**
 * @fileoverview The plan builder's one rule for a changed record (CLDMV/digby#15 §11.4): a choice carries back what
 * the dry run showed for it, and any shown value that is different now asks again. One value at a time, so every
 * compared field has a row of its own. "lan" is being removed and "office" is where its records go.
 */

import { describe, expect, it } from "vitest";
import "../helpers/real-wire.mjs"; // the real wire FIRST: foldKey parses names through the codec's seam
import { buildPlan, resolveLimit } from "../../src/lib/resolve.mjs";

const Z = "u.example.";
const row = (id, view, last, more = {}) => ({ id, zone: Z, name: `www.${Z}`, type: 1, view, ttl: 600, records: [`10.0.10.${last}`], comment: null, source: "manual", rowVersion: 1, ...more });
const store = () => ({
	zones: [
		{ id: "z", key: Z, name: Z, kind: "primary", rowVersion: 1, defaultTtl: 3600 },
		{ id: "f", key: "f.example.net.", name: "f.example.net.", kind: "forward", rowVersion: 1, forward: { to: ["10.0.10.53"], views: ["lan", "guest"] } }
	],
	rrsets: [row("ns", null, 9, { name: Z, type: 2, records: ["ns1.u.example."] }), row("moved", "lan", 2), row("staying", "office", 1)]
});
const plan = (rows, resolutions, conflicts = []) => buildPlan({ view: "lan", resolutions, conflicts, ...rows });
const zoneOf = (out, name = Z) => out.zones.find((z) => z.zone === name);
/** The dialog's round trip: shown once, carried back through JSON. */
const carried = (value) => JSON.parse(JSON.stringify(value));
const TO_OFFICE = { [Z]: { replace: "office" }, "f.example.net.": { replace: "office" } };
const choose = (rows, choice) => {
	const [{ movedRow, existingRow, choices, changed, ...c }] = zoneOf(plan(rows, TO_OFFICE)).conflicts;
	return [carried({ ...c, choice })];
};
const dropAll = (rows) => {
	const out = plan(rows, { [Z]: { drop: true }, "f.example.net.": { drop: true } });
	return Object.fromEntries(out.zones.map((z) => [z.zone, carried({ drop: true, rows: z.rows, forward: z.forward })]));
};
const edits = { id: "again", rowVersion: 2, ttl: 60, records: ["10.0.10.7"], comment: "keep me" };

describe("a choice carries back what was shown for it", () => {
	for (const choice of ["merge", "keep", "overwrite"]) {
		it(`${choice}: nothing changed — accepted`, () => {
			const rows = store();
			const entry = zoneOf(plan(rows, TO_OFFICE, choose(rows, choice)));
			expect(entry.conflicts).toEqual([]);
			expect(entry.refusals).toEqual([]);
		});
		for (const side of ["moved", "staying"]) for (const [field, value] of Object.entries(edits)) {
			it(`${choice}: the ${side} row's ${field} is different now — asked again`, () => {
				const rows = store();
				const given = choose(rows, choice);
				rows.rrsets.find((r) => r.id === side)[field] = value;
				expect(zoneOf(plan(rows, TO_OFFICE, given)).conflicts.map((c) => c.changed)).toEqual([true]);
			});
		}
	}

	it("merge: only the zone's default TTL is different now — asked again when the merge would write it, not otherwise", () => {
		const rows = store();
		rows.rrsets[1].ttl = null;
		rows.rrsets[2].ttl = 7200;
		const merge = choose(rows, "merge");
		const keep = choose(rows, "keep");
		rows.zones[0].defaultTtl = 60;
		expect(zoneOf(plan(rows, TO_OFFICE, merge)).conflicts.map((c) => [c.changed, c.merge])).toEqual([[true, { ttl: 60 }]]);
		expect(zoneOf(plan(rows, TO_OFFICE, keep)).conflicts).toEqual([]);
	});

	it("drop: nothing changed — accepted, whatever order the rows come back in", () => {
		const rows = store();
		rows.rrsets.push(row("mail", "lan", 4, { name: `mail.${Z}` }));
		const given = dropAll(rows);
		given[Z].rows.reverse();
		expect(plan(rows, given).zones.flatMap((z) => z.conflicts)).toEqual([]);
	});
	for (const [field, value] of Object.entries({ ...edits, name: `ftp.${Z}`, type: 16, source: "machines" })) {
		it(`drop: the row's ${field} is different now — asked again`, () => {
			const rows = store();
			const given = dropAll(rows);
			rows.rrsets.find((r) => r.id === "moved")[field] = value;
			expect(zoneOf(plan(rows, given)).conflicts).toMatchObject([{ action: "drop", changed: true }]);
		});
	}
	it("drop: a row added, or one of two gone — asked again", () => {
		const rows = store();
		const one = dropAll(rows);
		rows.rrsets.push(row("zmail", "lan", 4, { name: `mail.${Z}` }));
		expect(zoneOf(plan(rows, one)).conflicts).toHaveLength(1);
		const two = dropAll(rows);
		rows.rrsets.pop();
		expect(zoneOf(plan(rows, two)).conflicts).toHaveLength(1);
	});
	for (const views of [["lan"], ["guest", "lan"], ["lan", "guest", "office"]]) {
		it(`drop: the forward zone's list is [${views}] now — asked again`, () => {
			const rows = store();
			const given = dropAll(rows);
			rows.zones[1].forward.views = views;
			expect(zoneOf(plan(rows, given), "f.example.net.").conflicts).toMatchObject([{ action: "drop", changed: true, forward: { before: views } }]);
		});
	}
	it("drop: a list the choice would leave behind that isn't the one it leaves now — asked again", () => {
		const rows = store();
		const given = dropAll(rows);
		given["f.example.net."].forward.after = [];
		expect(zoneOf(plan(rows, given), "f.example.net.").conflicts).toHaveLength(1);
	});
	for (const choice of ["merge", "keep", "overwrite", "drop"]) {
		it(`${choice}: every value it writes over or deletes was shown`, () => {
			const rows = store();
			const given = choice === "drop" ? [dropAll(rows)] : [TO_OFFICE, choose(rows, choice)];
			const shownRows = choice === "drop" ? given[0][Z].rows : [given[1][0].existing, given[1][0].moved];
			const { writes } = zoneOf(plan(rows, ...given));
			expect(writes.length).toBeGreaterThan(0);
			// What says which record it is, or which record the entry is about, is on the entry itself.
			const known = ["id", "zone", "name", "type", "view", "source", "rowVersion"];
			for (const write of writes) {
				const old = rows.rrsets.find((r) => r.id === write.id);
				const seen = shownRows.find((r) => r.id === write.id);
				for (const field of write.op === "delete" ? Object.keys(old) : Object.keys(write.fields)) if (!known.includes(field)) expect([field, seen[field]]).toEqual([field, old[field]]);
			}
		});
	}
	it("a shown value left out of the choice is asked about, never taken as agreed", () => {
		const rows = store();
		rows.rrsets[1].comment = "keep me";
		const [given] = choose(rows, "keep");
		delete given.moved.comment;
		expect(zoneOf(plan(rows, TO_OFFICE, [given])).conflicts.map((c) => c.changed)).toEqual([true]);
	});
});

describe("RS-5: a removal that would not finish is refused in the preview", () => {
	const filled = (moves, stored) => {
		const rows = store();
		rows.rrsets = Array.from({ length: stored }, (_, i) => row(`r${i}`, i < moves ? "lan" : null, 2, { name: `h${i}.${Z}` }));
		return rows;
	};
	it("the limit falls as the number of stored records grows", () => {
		expect([200, 1000, 2000, 5000, 8000, 20000].map(resolveLimit)).toEqual([1435, 488, 237, 54, 3, 0]);
	});
	it("counted with and without the choices made, and named with its numbers", () => {
		const most = resolveLimit(2000);
		for (const resolutions of [{}, { [Z]: { drop: true } }, { [Z]: { replace: "office" } }]) {
			expect(plan(filled(most, 2000), resolutions).refusals).toEqual([]);
			expect(plan(filled(most + 1, 2000), resolutions).refusals).toEqual([{ code: "RESOLVE_TOO_LARGE", message: `removing "lan" changes ${most + 1} records; with 2000 records stored, one removal can change at most ${most}` }]);
		}
	});
});
