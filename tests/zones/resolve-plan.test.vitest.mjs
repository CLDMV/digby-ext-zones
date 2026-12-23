/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/resolve-plan.test.vitest.mjs
 */

/**
 * @fileoverview The view.resolve PLAN BUILDER's unit suite (CLDMV/digby#15 §11.3–§11.4, the z1b r2 review): the
 * RS-6 post-state preview with an overwrite choice (the existing row takes the moved records — a CNAME overwrite can
 * resolve), the merge TTL compared on EFFECTIVE ttls, stale choices for unplanned zones reported in `ignored`, the
 * fail-closed preview catch, the dry-run's report-don't-throw refusals (RS-5, a malformed choice), zones without an
 * entry planned with `action: null`, and the choice-pair heads marked `single` for the leaf's apply order. Fixtures:
 * RFC names and documentation ranges only.
 */

import { describe, expect, it, vi } from "vitest";
import "../helpers/real-wire.mjs"; // the real wire FIRST: foldKey parses names through the codec's seam

// The fail-closed probe: the preview is wrapped so a test can fault it like a code fault would (a TypeError).
vi.mock("../../src/lib/records.mjs", async (importOriginal) => {
	const m = await importOriginal();
	return {
		...m,
		previewZone: (...args) => {
			if (globalThis.__failPreview) throw new TypeError("the preview faulted");
			return m.previewZone(...args);
		}
	};
});
import { buildPlan, RESOLVE_RRSET_LIMIT } from "../../src/lib/resolve.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

const A = 1;
const CNAME = 5;
const NS = 2;
const zoneRow = { id: "z1", key: "u.example.", name: "u.example.", kind: "primary", rowVersion: 1, defaultTtl: 3600, soa: { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 } };
const ns = { id: "n1", zone: "u.example.", name: "u.example.", type: NS, view: null, ttl: null, records: ["ns1.u.example."], comment: null, source: "manual", rowVersion: 1 };
const moved = { id: "m1", zone: "u.example.", name: "www.u.example.", type: A, view: "lan", ttl: null, records: ["192.0.2.1"], comment: null, source: "manual", rowVersion: 1 };
/** A row as the dry run shows it: what a choice carries back. */
const shownOf = ({ id, rowVersion, ttl, records, comment }) => ({ id, version: rowVersion, ttl, records, comment });

describe("the resolve plan builder (§11.3–§11.4, the z1b r2 review)", () => {
	it("RS-6 with overwrite: the existing row takes the moved row's records — a CNAME overwrite previews clean", () => {
		// The moved CNAME and an existing CNAME at the same owner on the target view: overwrite puts the
		// moved records in the existing row, so the post state carries exactly one CNAME — no CNAME_COEXISTENCE refusal.
		const existing = { id: "e1", zone: "u.example.", name: "www.u.example.", type: CNAME, view: "lan2", ttl: null, records: ["one.example."], comment: null, source: "manual", rowVersion: 1 };
		const movedCname = { ...moved, type: CNAME, records: ["two.example."] };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, conflicts: [{ zone: "u.example.", owner: "www.u.example.", type: CNAME, source: "manual", choice: "overwrite", existing: shownOf(existing), moved: shownOf(movedCname) }], zones: [zoneRow], rrsets: [ns, movedCname, existing] });
		expect(plan.zones[0].refusals).toEqual([]);
		// And the choice's head (the staying row's update) is a single apply before the batch.
		const head = plan.zones[0].writes.find((w) => w.id === existing.id);
		expect(head).toMatchObject({ op: "update", id: existing.id, fields: { records: ["two.example."] }, single: true, ifRevision: 1 });
	});

	it("RS-6 with keep: the moved row leaves the post state; the existing stays", () => {
		const existing = { id: "e1", zone: "u.example.", name: "www.u.example.", type: A, view: "lan2", ttl: null, records: ["192.0.2.2"], comment: null, source: "manual", rowVersion: 1 };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, conflicts: [{ zone: "u.example.", owner: "www.u.example.", type: A, source: "manual", choice: "keep", existing: shownOf(existing), moved: shownOf(moved) }], zones: [zoneRow], rrsets: [ns, moved, existing] });
		expect(plan.zones[0].refusals).toEqual([]);
	});

	it("the merge TTL compares EFFECTIVE ttls — a null ttl inherits the zone default, never picks the higher one", () => {
		const existing = { id: "e1", zone: "u.example.", name: "www.u.example.", type: A, view: "lan2", ttl: null, records: ["192.0.2.2"], comment: null, source: "manual", rowVersion: 1 };
		const movedHigh = { ...moved, ttl: 7200 };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, conflicts: [{ zone: "u.example.", owner: "www.u.example.", type: A, source: "manual", choice: "merge", existing: shownOf(existing), moved: shownOf(movedHigh), merge: { ttl: 3600 } }], zones: [zoneRow], rrsets: [ns, movedHigh, existing] });
		const update = plan.zones[0].writes.find((w) => w.op === "update");
		expect(update.fields.ttl).toBe(3600); // the existing's effective ttl (the zone default) is lower than 7200
		expect(update).toMatchObject({ single: true, ifRevision: 1 });
	});

	it("the merge TTL takes the lower explicit ttl; two nulls stay null (the zone default inherits)", () => {
		const existing = { id: "e1", zone: "u.example.", name: "www.u.example.", type: A, view: "lan2", ttl: 600, records: ["192.0.2.2"], comment: null, source: "manual", rowVersion: 1 };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, conflicts: [{ zone: "u.example.", owner: "www.u.example.", type: A, source: "manual", choice: "merge", existing: shownOf(existing), moved: shownOf(moved), merge: { ttl: 600 } }], zones: [zoneRow], rrsets: [ns, moved, existing] });
		expect(plan.zones[0].writes.find((w) => w.op === "update").fields.ttl).toBe(600);
		const bothNull = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, conflicts: [{ zone: "u.example.", owner: "www.u.example.", type: A, source: "manual", choice: "merge", existing: shownOf({ ...existing, ttl: null }), moved: shownOf(moved), merge: { ttl: null } }], zones: [zoneRow], rrsets: [ns, moved, { ...existing, ttl: null }] });
		expect(bothNull.zones[0].writes.find((w) => w.op === "update").fields.ttl).toBeNull();
	});

	it("a choice for a zone that is skipped (no longer references the view) is reported in ignored", () => {
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { drop: true } }, conflicts: [{ zone: "u.example.", owner: "www.u.example.", type: A, source: "manual", choice: "keep", existing: { id: "e1", version: 1 }, moved: { id: "m1", version: 1 } }], zones: [zoneRow], rrsets: [ns] });
		expect(plan.skipped).toEqual(["u.example."]);
		expect(plan.ignored).toEqual([{ zone: "u.example.", owner: "www.u.example.", type: A, source: "manual", choice: "keep", existing: { id: "e1", version: 1 }, moved: { id: "m1", version: 1 } }]);
	});

	it("a choice for a zone with no entry (RS-1 missing) is reported in ignored too", () => {
		const plan = buildPlan({ view: "lan", resolutions: {}, conflicts: [{ zone: "u.example.", owner: "www.u.example.", type: A, source: "manual", choice: "keep", existing: { id: "e1", version: 1 }, moved: { id: "m1", version: 1 } }], zones: [zoneRow], rrsets: [ns, moved] });
		expect(plan.missing).toEqual(["u.example."]);
		expect(plan.ignored).toHaveLength(1);
	});

	it("a zone without an entry is planned with action null — kind, rrsets and forward ride (§11.3's zones shape)", () => {
		const plan = buildPlan({ view: "lan", resolutions: {}, zones: [zoneRow], rrsets: [ns, moved] });
		expect(plan.missing).toEqual(["u.example."]);
		const entry = plan.zones.find((z) => z.zone === "u.example.");
		expect(entry).toMatchObject({ kind: "primary", action: null, to: null, rrsets: 1, forward: null, conflicts: [], refusals: [] });
	});

	it("a malformed entry plans the zone with its TAGGED count, not zero", () => {
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan" } }, zones: [zoneRow], rrsets: [ns, moved] });
		expect(plan.zones[0].rrsets).toBe(1);
		expect(plan.zones[0].refusals[0].code).toBe(ZoneErrorCode.BAD_RESOLUTION);
	});

	it("RS-5 reports as a plan refusal on the dry run — buildPlan never throws the cap", () => {
		const rrsets = Array.from({ length: RESOLVE_RRSET_LIMIT + 1 }, (_, i) => ({ id: `r${i}`, zone: "u.example.", name: `h${i}.u.example.`, type: A, view: "lan", ttl: null, records: ["192.0.2.1"], comment: null, source: "manual", rowVersion: 1 }));
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { drop: true } }, zones: [zoneRow], rrsets: [ns, ...rrsets] });
		expect(plan.refusals).toEqual([expect.objectContaining({ code: ZoneErrorCode.RESOLVE_TOO_LARGE })]);
	});

	it("a malformed choice reports as a plan refusal (RS-3) — the dry run reports, the real run throws", () => {
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, conflicts: [{ zone: "u.example.", owner: "www.u.example." }], zones: [zoneRow], rrsets: [ns, moved] });
		expect(plan.refusals).toEqual([expect.objectContaining({ code: ZoneErrorCode.BAD_RESOLUTION })]);
		expect(plan.zones[0].refusals).toEqual([]);
	});

	it("the RS-6 preview catch is fail-closed — a non-ZoneError fault propagates, never becomes a refusal", () => {
		// Every input-shape fault the preview can raise is itself a ZoneError (previewZone guards the shapes), so
		// the fail-closed rule is proven by faulting the preview like a code fault would (a TypeError): the catch
		// must rethrow it, never fold it into the zone's refusals.
		globalThis.__failPreview = true;
		try {
			expect(() => buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, zones: [zoneRow], rrsets: [ns, moved] })).toThrow(TypeError);
		} finally {
			globalThis.__failPreview = false;
		}
	});

	it("a ZoneError from the preview still reports as the zone's refusal", () => {
		// The moved A beside an existing CNAME on the target view: a genuine post-state refusal, reported.
		const existing = { id: "e1", zone: "u.example.", name: "www.u.example.", type: CNAME, view: "lan2", ttl: null, records: ["one.example."], comment: null, source: "manual", rowVersion: 1 };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, zones: [zoneRow], rrsets: [ns, moved, existing] });
		expect(plan.zones[0].refusals[0].code).toBe("CNAME_COEXISTENCE");
		expect(plan.zones[0].refusals[0].owner).toBe("www.u.example.");
	});

	it("a no-entry forward/stub zone's plan carries its list before and after (unchanged) — the §11.3 shape", () => {
		// §11.3: `forward` is "a forward or stub zone's view list before and after (M6); null when it doesn't name
		// the view" — a forward/stub zone is referenced only through its list, so a planned one always names the
		// view; with no entry the plan touches nothing and after is the unchanged list. (The reading is flagged
		// as under design review in the round's report.)
		const stubRow = { id: "s1", key: "stub.example.net.", name: "stub.example.net.", kind: "stub", rowVersion: 1, secondary: { primaries: ["192.0.2.54:5353"], views: ["lan", "office"] } };
		const plan = buildPlan({ view: "lan", resolutions: {}, zones: [zoneRow, stubRow], rrsets: [ns, moved, { ...moved, zone: "stub.example.net.", name: "www.stub.example.net.", id: "m9" }] });
		const entry = plan.zones.find((z) => z.zone === "stub.example.net.");
		expect(entry).toMatchObject({ kind: "stub", action: null, rrsets: 1 });
		expect(entry.forward).toEqual({ before: ["lan", "office"], after: ["lan", "office"] });
	});

	it("a malformed-entry forward zone's plan carries its unchanged list too", () => {
		const fwRow = { id: "f1", key: "fw.example.net.", name: "fw.example.net.", kind: "forward", rowVersion: 1, forward: { to: ["192.0.2.53:5353"], views: ["lan", "office"] } };
		const plan = buildPlan({ view: "lan", resolutions: { "fw.example.net.": { replace: "lan" } }, zones: [zoneRow, fwRow], rrsets: [ns, moved] });
		const entry = plan.zones.find((z) => z.zone === "fw.example.net.");
		expect(entry.refusals[0].code).toBe(ZoneErrorCode.BAD_RESOLUTION);
		expect(entry.forward).toEqual({ before: ["lan", "office"], after: ["lan", "office"] });
	});

	it("the plan's exposed shape carries no internals (writes, zoneWrite, movedRow, existingRow) after the leaf strips them", () => {
		// The builder itself carries them (the leaf applies them); the LEAF strips at the boundary — this pin is
		// the composed suites' (compose-resolve). Here: the builder's conflict rows keep the working shape.
		const existing = { id: "e1", zone: "u.example.", name: "www.u.example.", type: A, view: "lan2", ttl: null, records: ["192.0.2.2"], comment: null, source: "manual", rowVersion: 1 };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, zones: [zoneRow], rrsets: [ns, moved, existing] });
		expect(plan.zones[0].conflicts[0].movedRow.id).toBe("m1");
		expect(plan.zones[0].conflicts[0].existingRow.id).toBe("e1");
	});

	it("a ZoneError answer-shaped refusal keeps the owner on the conflict refusals", () => {
		const existing = { id: "e1", zone: "u.example.", name: "www.u.example.", type: CNAME, view: "lan2", ttl: null, records: ["one.example."], comment: null, source: "manual", rowVersion: 1 };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, zones: [zoneRow], rrsets: [ns, moved, existing] });
		const refusal = plan.zones[0].refusals[0];
		expect(typeof refusal.message).toBe("string");
		expect(refusal.owner).toBe("www.u.example.");
	});

	it("ZoneError and the code table carry RESOLUTION_MISSING and BAD_VIEW (the z1b r2 additions)", () => {
		expect(ZoneErrorCode.RESOLUTION_MISSING).toBe("RESOLUTION_MISSING");
		expect(ZoneErrorCode.BAD_VIEW).toBe("BAD_VIEW");
		expect(new ZoneError(ZoneErrorCode.BAD_VIEW, "x", { field: "view" }).code).toBe("BAD_VIEW");
	});
});
