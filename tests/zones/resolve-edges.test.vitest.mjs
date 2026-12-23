/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/resolve-edges.test.vitest.mjs
 */

/**
 * @fileoverview The plan builder's edges for a removal (CLDMV/digby#15 §11.3–§11.5): what the preview covers, two
 * choices for one conflict, a drop built from the first preview, a record written by another extension, a staying
 * row that is gone, what an overwrite leaves in the staying row, and the TTL a merge writes. "lan" is being removed
 * and "office" is where its records go.
 */

import { describe, expect, it } from "vitest";
import "../helpers/real-wire.mjs"; // the real wire FIRST: foldKey parses names through the codec's seam
import { buildPlan } from "../../src/lib/resolve.mjs";

const Z = "u.example.";
const CNAME = 5;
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
const carried = (value) => JSON.parse(JSON.stringify(value));
const TO_OFFICE = { [Z]: { replace: "office" }, "f.example.net.": { replace: "office" } };
/** The choice the dialog sends for the zone's one conflict. */
const choose = (rows, choice) => {
	const [{ movedRow, existingRow, choices, changed, ...c }] = zoneOf(plan(rows, TO_OFFICE)).conflicts;
	return carried({ ...c, choice });
};
const withoutStaying = (rows) => ({ ...rows, rrsets: rows.rrsets.filter((r) => r.id !== "staying") });

describe("the preview covers the names the removal touches", () => {
	it("a fault at a name the removal doesn't touch doesn't block it", () => {
		const rows = withoutStaying(store());
		// A CNAME beside an A at one name: the zone as a whole is refused, but this removal doesn't touch that name.
		rows.rrsets.push(row("c1", "office", 0, { name: `bad.${Z}`, type: CNAME, records: ["elsewhere.example."] }), row("a1", "office", 5, { name: `bad.${Z}` }));
		expect(zoneOf(plan(rows, TO_OFFICE)).refusals).toEqual([]);
	});

	it("a fault at a name it touches still blocks it", () => {
		const rows = withoutStaying(store());
		rows.rrsets.push(row("c2", "office", 0, { type: CNAME, records: ["elsewhere.example."] }));
		expect(zoneOf(plan(rows, TO_OFFICE)).refusals[0]?.code).toBe("CNAME_COEXISTENCE");
	});
});

describe("two choices for one conflict", () => {
	const two = (rows, first, second) => [choose(rows, first), choose(rows, second)];
	for (const [first, second] of [["keep", "merge"], ["merge", "keep"], ["keep", "keep"]]) {
		it(`${first} then ${second}: refused, and the conflict is still asked`, () => {
			const rows = store();
			const entry = zoneOf(plan(rows, TO_OFFICE, two(rows, first, second)));
			expect(entry.refusals).toMatchObject([{ code: "BAD_RESOLUTION" }]);
			expect(entry.conflicts).toHaveLength(1);
		});
	}
	it("one choice is accepted", () => {
		const rows = store();
		expect(zoneOf(plan(rows, TO_OFFICE, [choose(rows, "keep")])).refusals).toEqual([]);
	});
});

describe("a choice the conflict doesn't offer", () => {
	it("a merge of two CNAMEs is refused, whatever merge value it carries", () => {
		const rows = store();
		for (const r of rows.rrsets.filter((x) => ["moved", "staying"].includes(x.id))) Object.assign(r, { type: CNAME, records: [`${r.id}.example.`] });
		for (const merge of [null, { ttl: 300 }]) {
			const entry = zoneOf(plan(rows, TO_OFFICE, [{ ...choose(rows, "merge"), merge }]));
			expect(entry.refusals).toMatchObject([{ code: "BAD_RESOLUTION" }]);
			expect(entry.conflicts.map((c) => c.changed)).toEqual([false]);
		}
	});
});

describe("a drop built from the first preview", () => {
	it("a forward zone's drop, made before any action was picked, goes through the first time", () => {
		const rows = store();
		const first = plan(rows, {});
		const given = Object.fromEntries(first.zones.map((z) => [z.zone, carried({ drop: true, rows: z.rows, forward: z.forward })]));
		expect(given["f.example.net."].forward).toEqual({ before: ["lan", "guest"], after: ["lan", "guest"] });
		const out = plan(rows, given);
		expect(out.zones.flatMap((z) => z.conflicts)).toEqual([]);
		expect(zoneOf(out, "f.example.net.").forward).toEqual({ before: ["lan", "guest"], after: ["guest"] });
	});
});

describe("the zones whose entry went unused are named", () => {
	it("a drop for a zone that no longer uses the view is skipped, not planned", () => {
		const rows = store();
		rows.rrsets = rows.rrsets.filter((r) => r.view !== "lan");
		rows.zones[1].forward.views = ["guest"];
		const out = plan(rows, { [Z]: { drop: true, rows: [], forward: null }, "f.example.net.": { drop: true, rows: [], forward: null } });
		expect(out.skipped).toEqual([Z, "f.example.net."]);
		expect(out.zones).toEqual([]);
	});
});

describe("a record written by another extension", () => {
	const machines = (rows, ...ids) => {
		for (const r of rows.rrsets) if (ids.includes(r.id)) r.source = "machines";
		return rows;
	};
	it("a move or a drop of it is refused in the preview", () => {
		for (const resolutions of [{ [Z]: { replace: "office" } }, { [Z]: { drop: true } }]) {
			const rows = machines(withoutStaying(store()), "moved");
			expect(zoneOf(plan(rows, resolutions)).refusals).toMatchObject([{ code: "BAD_SOURCE", owner: `www.${Z}` }]);
		}
	});
	it("a merge or an overwrite names the staying row too; a keep only the moved one", () => {
		const rows = machines(store(), "moved", "staying");
		const refusals = (choice) => zoneOf(plan(rows, TO_OFFICE, [choose(rows, choice)])).refusals.map((r) => r.code);
		expect(refusals("merge")).toEqual(["BAD_SOURCE", "BAD_SOURCE"]);
		expect(refusals("overwrite")).toEqual(["BAD_SOURCE", "BAD_SOURCE"]);
		expect(refusals("keep")).toEqual(["BAD_SOURCE"]);
	});
	it("a sourced row nobody touches is no refusal", () => {
		const rows = store();
		rows.rrsets.push(row("other", null, 8, { name: `ntp.${Z}`, source: "machines" }));
		expect(zoneOf(plan(rows, TO_OFFICE)).refusals.map((r) => r.code)).not.toContain("BAD_SOURCE");
	});
});

describe("a staying row that is gone after the choice was made", () => {
	it("the choice is dropped and the moved row is asked about, with no staying row; without a choice it moves", () => {
		const rows = store();
		const given = choose(rows, "keep");
		const gone = withoutStaying(rows);
		const [entry] = zoneOf(plan(gone, TO_OFFICE, [given])).conflicts;
		expect(entry).toMatchObject({ owner: `www.${Z}`, existing: null, choices: [], changed: true, moved: { id: "moved" } });
		const again = zoneOf(plan(gone, TO_OFFICE));
		expect(again.conflicts).toEqual([]);
		expect(again.writes).toMatchObject([{ op: "update", id: "moved", fields: { view: "office" } }]);
	});
});

describe("what an overwrite leaves in the staying row", () => {
	it("every field the moved row has, a missing ttl and comment included", () => {
		const rows = store();
		Object.assign(rows.rrsets.find((r) => r.id === "staying"), { ttl: 60, comment: "printer" });
		Object.assign(rows.rrsets.find((r) => r.id === "moved"), { ttl: null, comment: null, records: ["10.0.10.2", "10.0.10.3"] });
		const [head, tail] = zoneOf(plan(rows, TO_OFFICE, [choose(rows, "overwrite")])).writes;
		expect(head).toMatchObject({ op: "update", id: "staying", single: true, fields: { records: ["10.0.10.2", "10.0.10.3"], ttl: null, comment: null } });
		expect(tail).toMatchObject({ op: "delete", id: "moved" });
	});
});

describe("the TTL a merge writes", () => {
	it("a row with none serves the zone's default, and a zone with none serves 3600", () => {
		const rows = store();
		delete rows.zones[0].defaultTtl;
		Object.assign(rows.rrsets.find((r) => r.id === "moved"), { ttl: null });
		Object.assign(rows.rrsets.find((r) => r.id === "staying"), { ttl: 7200 });
		const [entry] = zoneOf(plan(rows, TO_OFFICE)).conflicts;
		expect(entry.merge).toEqual({ ttl: 3600 });
		const merged = zoneOf(plan(rows, TO_OFFICE, [choose(rows, "merge")]));
		expect(merged.writes[0]).toMatchObject({ op: "update", id: "staying", fields: { ttl: 3600 } });
	});
	it("two rows with none stay inheriting", () => {
		const rows = store();
		for (const r of rows.rrsets.filter((x) => ["moved", "staying"].includes(x.id))) r.ttl = null;
		expect(zoneOf(plan(rows, TO_OFFICE)).conflicts[0].merge).toEqual({ ttl: null });
	});
});
