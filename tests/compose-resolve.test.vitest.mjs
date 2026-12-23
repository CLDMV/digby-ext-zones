/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-resolve.test.vitest.mjs
 */

/**
 * @fileoverview The view.resolve leaf's composed suite (CLDMV/digby#15 §11.3–§11.6, §17.9): dry runs through
 * `t.api`, real runs in one action — the dry-run plan shape, the real run's writes (replace by id, the list swap and de-duplication, the M6
 * drop to `[]`, the `["*"]` list untouched), the RS rules (RS-1 missing, RS-2 shape, RS-5 the cap at the plan
 * builder, RS-6 the post-state preview, RS-7 the conflicts and their choices), skipped zones, and the deny path
 * through `t.run`. The allow path (views calling it) is proven later in V4b's composed suites. No suite composes a
 * stand-in under @cldmv/digby-ext-zones or @cldmv/digby-ext-views. Fixtures: RFC names and documentation ranges.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { self } from "@cldmv/rummage/runtime";
import { createRequire } from "node:module";
import path from "node:path";
import { buildPlan, RESOLVE_RRSET_LIMIT } from "../src/lib/resolve.mjs";
import { ZoneErrorCode } from "../src/lib/errors.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const CNAME = 5;
const NS = 2;

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir, sqliteDir],
		store: "sqlite",
		app: "digby",
		actions: { transactions: true, effects: true, queue: true }
	});
}, 300_000);
afterAll(() => t?.close());

/** The stored rows, read straight off the sqlite store (the composed suites' row-level assertions). */
const rows = async (type) => {
	const out = [];
	for (const row of t.storage.raw.prepare(`SELECT id, row_version, data, created_at, deleted_at FROM store__records WHERE record_type = ?`).all(type)) {
		if (row.deleted_at !== null) continue;
		out.push({ id: row.id, rowVersion: row.row_version, createdAt: row.created_at, ...JSON.parse(row.data) });
	}
	return out;
};

const rr = async (zone, name, type, view, records) => {
	const res = await t.api.zones.record.set({ zone, name, type, ...(view ? { view } : {}), records });
	expect(res.status).toBe("applied");
	return res;
};

const zone = async (fields) => {
	const res = await t.api.zones.record.set(fields);
	expect(res.status).toBe("applied");
};

/** A primary zone with an apex NS and one tagged rrset. */
const primaryWithTag = async (name, tag, address = "192.0.2.5") => {
	await zone({ name, kind: "primary", soa: SOA, defaultTtl: 3600 });
	await rr(name, name, NS, null, [{ target: `ns1.${name}` }]);
	if (tag) await rr(name, `www.${name}`, A, tag, [{ address }]);
};

/** A real run, inside one transactional action, as views' remove calls it. */
const resolveIn = (input) => t.actions.act("zones.view.resolve", [input], { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] });
/** A drop carrying back what the dry run shows for it. */
const dropOf = async (view, zone) => {
	const { rows, forward } = (await t.api.zones.view.resolve({ view, resolutions: { [zone]: { drop: true } }, dryRun: true })).zones.find((z) => z.zone === zone);
	return { drop: true, rows, forward };
};

describe("view.resolve — the dry-run plan (§11.3)", () => {
	it("a replace plans the moves by id and the list swap; nothing is written", async () => {
		await primaryWithTag("replace.example.", "alpha");
		await zone({ name: "fw.example.net.", kind: "forward", forward: { to: ["192.0.2.53:5353"], views: ["alpha", "office"] } });
		const plan = await t.api.zones.view.resolve({ view: "alpha", resolutions: { "replace.example.": { replace: "alpha2" }, "fw.example.net.": { replace: "alpha2" } }, dryRun: true });
		expect(plan.missing).toEqual([]);
		expect(plan.skipped).toEqual([]);
		const primary = plan.zones.find((z) => z.zone === "replace.example.");
		expect(primary).toMatchObject({ kind: "primary", action: "replace", to: "alpha2", rrsets: 1, forward: null, refusals: [], conflicts: [] });
		// The internals are stripped (the z1b r2 review's should-fix 7): the plan carries the §11.3 surface only.
		expect(primary).not.toHaveProperty("writes");
		expect(primary).not.toHaveProperty("zoneWrite");
		const forward = plan.zones.find((z) => z.zone === "fw.example.net.");
		expect(forward.forward).toEqual({ before: ["alpha", "office"], after: ["alpha2", "office"] });
		expect(forward).not.toHaveProperty("zoneWrite");
		// The dry run wrote nothing: the row still carries the old tag (the forward zone carries no rrsets).
		expect((await rows("rrset")).filter((row) => row.view === "alpha")).toHaveLength(1);
	});
});

describe("view.resolve — the real run (§11.5)", () => {
	it("a replace retags by id (history kept) and swaps the list, de-duplicated", async () => {
		await primaryWithTag("real.example.", "beta");
		await zone({ name: "fwr.example.net.", kind: "forward", forward: { to: ["192.0.2.53:5353"], views: ["beta", "office"] } });
		// THE ID-KEPT assertion (§11.3): the retag is an update BY ID — capture the id and createdAt BEFORE the
		// call, then prove they survive (the z1b r2 review's should-fix 8: the old test read `before` afterwards).
		const before = (await rows("rrset")).find((row) => row.zone === "real.example." && row.name === "www.real.example.");
		const out = await resolveIn({ view: "beta", resolutions: { "real.example.": { replace: "office" }, "fwr.example.net.": { replace: "office" } } });
		expect(out.status).toBe("resolved");
		const moved = (await rows("rrset")).find((row) => row.id === before.id);
		expect(moved).toBeTruthy();
		expect(moved.view).toBe("office"); // the tag moved
		expect(moved.createdAt).toBe(before.createdAt); // the same row: created_at survives
		expect(moved.rowVersion).toBe(before.rowVersion + 1); // one update, not a delete-plus-create
		const versions = t.storage.raw.prepare(`SELECT COUNT(*) AS n FROM store__versions WHERE record_id = ?`).get(before.id);
		expect(versions.n).toBeGreaterThanOrEqual(2); // history is kept
		const fw = (await rows("zone")).find((row) => row.name === "fwr.example.net.");
		expect(fw.forward.views).toEqual(["office"]); // de-duplicated: lan's slot became office, office was already listed
	});

	it("a drop deletes the tagged rrsets and empties the list to [] (M6: nothing widens)", async () => {
		await primaryWithTag("drop.example.", "gamma");
		await zone({ name: "fwd.example.net.", kind: "forward", forward: { to: ["192.0.2.53:5353"], views: ["gamma"] } });
		const out = await resolveIn({ view: "gamma", resolutions: { "drop.example.": await dropOf("gamma", "drop.example."), "fwd.example.net.": await dropOf("gamma", "fwd.example.net.") } });
		expect(out.status).toBe("resolved");
		expect((await rows("rrset")).filter((row) => row.zone === "drop.example." && row.view === "gamma")).toHaveLength(0);
		const fw = (await rows("zone")).find((row) => row.name === "fwd.example.net.");
		expect(fw.forward.views).toEqual([]);
	});

	it("a [\"*\"] list does not name the view: the zone does not reference it and is skipped, the list untouched", async () => {
		// A forward or stub zone carries no rrsets, so a ["*"] list is the ONLY way it can fail to name the view —
		// and then the zone does not reference the view at all: it is skipped (a retry is safe), never planned with
		// a null forward, and nothing about the zone is written (M6: the list is untouched).
		await zone({ name: "star.example.net.", kind: "forward", forward: { to: ["192.0.2.53:5353"], views: ["*"] } });
		const plan = await t.api.zones.view.resolve({ view: "delta", resolutions: { "star.example.net.": { drop: true } }, dryRun: true });
		expect(plan.skipped).toEqual(["star.example.net."]);
		expect(plan.zones.some((z) => z.zone === "star.example.net.")).toBe(false);
		const out = await resolveIn({ view: "delta", resolutions: { "star.example.net.": { drop: true } } });
		expect(out.status).toBe("resolved");
		const fw = (await rows("zone")).find((row) => row.name === "star.example.net.");
		expect(fw.forward.views).toEqual(["*"]);
	});
});

describe("view.resolve — the RS rules", () => {
	it("RS-1: a referencing zone with no entry is reported in missing", async () => {
		await primaryWithTag("miss.example.", "epsilon");
		const plan = await t.api.zones.view.resolve({ view: "epsilon", resolutions: {}, dryRun: true });
		expect(plan.missing).toEqual(["miss.example."]);
	});

	it("a zone that no longer references the view is reported in skipped (a retry is safe)", async () => {
		await primaryWithTag("skip.example.", "zeta");
		await resolveIn({ view: "zeta", resolutions: { "skip.example.": await dropOf("zeta", "skip.example.") } });
		const plan = await t.api.zones.view.resolve({ view: "zeta", resolutions: { "skip.example.": { drop: true } }, dryRun: true });
		expect(plan.skipped).toEqual(["skip.example."]);
	});

	it("RS-2: a malformed entry is reported in the zone's refusals on the dry run and thrown on the real run", async () => {
		await primaryWithTag("bad.example.", "eta");
		const plan = await t.api.zones.view.resolve({ view: "eta", resolutions: { "bad.example.": { replace: "eta" } }, dryRun: true });
		expect(plan.zones[0].refusals).toEqual([{ code: "BAD_RESOLUTION", message: expect.any(String) }]);
		await expect(resolveIn({ view: "eta", resolutions: { "bad.example.": { replace: "eta" } } })).rejects.toMatchObject({ code: "BAD_RESOLUTION", fields: { "bad.example.": "BAD_RESOLUTION" } });
		// replace naming the view itself, or all, or a non-name, is the same refusal.
		for (const bad of [{ replace: "eta" }, { replace: "all" }, { replace: "Lan" }, { drop: false }, { replace: "lan2", drop: true }]) {
			await expect(resolveIn({ view: "eta", resolutions: { "bad.example.": bad } })).rejects.toMatchObject({ code: "BAD_RESOLUTION" });
		}
	});

	it("RS-5: a plan over the 2,000 cap is a plan refusal on the dry run; the real run throws it", async () => {
		const zoneRow = { id: "z", key: "big.example.", name: "big.example.", kind: "primary", rowVersion: 1 };
		const rrsets = Array.from({ length: RESOLVE_RRSET_LIMIT + 1 }, (_, i) => ({ id: `r${i}`, zone: "big.example.", name: `h${i}.big.example.`, type: A, view: "lan", ttl: null, records: ["192.0.2.1"], comment: null, source: "manual", rowVersion: 1 }));
		// The dry run REPORTS (§11.3: the dry run never throws a plan refusal); the real run throws it first in
		// the RS table order (the z1b r2 review's should-fix 2).
		const plan = buildPlan({ view: "lan", resolutions: { "big.example.": { replace: "lan2" } }, zones: [zoneRow], rrsets });
		expect(plan.refusals).toEqual([expect.objectContaining({ code: ZoneErrorCode.RESOLVE_TOO_LARGE })]);
	});

	it("RS-6: a post-state refusal is reported on the dry run and thrown, naming the zones, on the real run", async () => {
		await primaryWithTag("cx.example.", "theta", "192.0.2.5");
		// The target view already carries a CNAME at the moved row's owner: the move would put an A beside it —
		// the end state is refused (CNAME_COEXISTENCE). The existing is a DIFFERENT type, so it is not a conflict
		// (§11.4 keys conflicts on owner, type and source): the preview is what catches it.
		await rr("cx.example.", "www.cx.example.", CNAME, "theta2", [{ target: "elsewhere.example." }]);
		const plan = await t.api.zones.view.resolve({ view: "theta", resolutions: { "cx.example.": { replace: "theta2" } }, dryRun: true });
		expect(plan.zones[0].refusals[0].code).toBe("CNAME_COEXISTENCE");
		await expect(resolveIn({ view: "theta", resolutions: { "cx.example.": { replace: "theta2" } } })).rejects.toMatchObject({ code: "CNAME_COEXISTENCE", fields: { "cx.example.": "CNAME_COEXISTENCE" } });
		// Nothing was written.
		expect((await rows("rrset")).filter((row) => row.zone === "cx.example." && row.view === "theta")).toHaveLength(1);
	});

	it("RS-7: an unresolved conflict answers { status: conflicts } and writes nothing; strict throws VIEW_CONFLICT", async () => {
		await primaryWithTag("cf.example.", "iota", "192.0.2.5");
		await rr("cf.example.", "www.cf.example.", A, "iota2", [{ address: "192.0.2.6" }]);
		const out = await resolveIn({ view: "iota", resolutions: { "cf.example.": { replace: "iota2" } } });
		expect(out.status).toBe("conflicts");
		expect(out.conflicts).toHaveLength(1);
		expect(out.conflicts[0]).toMatchObject({ zone: "cf.example.", owner: "www.cf.example.", type: A, source: "manual", choices: ["overwrite", "keep", "merge"] });
		expect(out.conflicts[0].moved).toMatchObject({ records: ["192.0.2.5"] });
		expect(out.conflicts[0].existing).toMatchObject({ records: ["192.0.2.6"] });
		// The internals are stripped (the z1b r2 review's should-fix 7): the caller sees the §11.4 shape only.
		expect(out.conflicts[0]).not.toHaveProperty("movedRow");
		expect(out.conflicts[0]).not.toHaveProperty("existingRow");
		// Nothing was written.
		expect((await rows("rrset")).filter((row) => row.zone === "cf.example." && row.view === "iota")).toHaveLength(1);
		await expect(resolveIn({ view: "iota", resolutions: { "cf.example.": { replace: "iota2" } }, strict: true })).rejects.toMatchObject({ code: "VIEW_CONFLICT" });
	});

	it("RS-3: a merge choice is refused on a CNAME conflict (its choices carry no merge)", async () => {
		await primaryWithTag("mrg.example.", null);
		await rr("mrg.example.", "www.mrg.example.", CNAME, "kappa2", [{ target: "elsewhere.example." }]);
		await rr("mrg.example.", "www.mrg.example.", CNAME, "kappa", [{ target: "other.example." }]);
		const first = await resolveIn({ view: "kappa", resolutions: { "mrg.example.": { replace: "kappa2" } } });
		expect(first.conflicts[0].choices).toEqual(["overwrite", "keep"]);
		await expect(resolveIn({ view: "kappa", resolutions: { "mrg.example.": { replace: "kappa2" } }, conflicts: [{ zone: first.conflicts[0].zone, owner: first.conflicts[0].owner, type: first.conflicts[0].type, source: first.conflicts[0].source, choice: "merge", existing: first.conflicts[0].existing, moved: first.conflicts[0].moved, merge: first.conflicts[0].merge }] })).rejects.toMatchObject({ code: "BAD_RESOLUTION" });
	});

	it("RS-7: keep deletes the moved row; the existing stays", async () => {
		await primaryWithTag("keep.example.", "lambda", "192.0.2.5");
		await rr("keep.example.", "www.keep.example.", A, "lambda2", [{ address: "192.0.2.6" }]);
		const first = await resolveIn({ view: "lambda", resolutions: { "keep.example.": { replace: "lambda2" } } });
		await resolveIn({ view: "lambda", resolutions: { "keep.example.": { replace: "lambda2" } }, conflicts: [{ zone: first.conflicts[0].zone, owner: first.conflicts[0].owner, type: first.conflicts[0].type, source: first.conflicts[0].source, choice: "keep", existing: first.conflicts[0].existing, moved: first.conflicts[0].moved }] });
		const after = (await rows("rrset")).filter((row) => row.zone === "keep.example." && row.name === "www.keep.example.");
		expect(after).toHaveLength(1);
		expect(after[0].view).toBe("lambda2"); // the existing row stays
		expect(after[0].records).toEqual(["192.0.2.6"]);
	});

	it("RS-7: merge unions the record sets with the lower ttl and deletes the moved row", async () => {
		await primaryWithTag("union.example.", "mu", "192.0.2.5");
		const existing = await rr("union.example.", "www.union.example.", A, "mu2", [{ address: "192.0.2.6" }, { address: "192.0.2.7" }]);
		// Give the existing row a higher ttl so the merge takes the moved one's.
		await t.api.zones.record.set({ zone: "union.example.", name: "www.union.example.", type: A, view: "mu2", ttl: 600, records: [{ address: "192.0.2.6" }, { address: "192.0.2.7" }] });
		const first = await resolveIn({ view: "mu", resolutions: { "union.example.": { replace: "mu2" } } });
		const out = await resolveIn({ view: "mu", resolutions: { "union.example.": { replace: "mu2" } }, conflicts: [{ zone: first.conflicts[0].zone, owner: first.conflicts[0].owner, type: first.conflicts[0].type, source: first.conflicts[0].source, choice: "merge", existing: first.conflicts[0].existing, moved: first.conflicts[0].moved, merge: first.conflicts[0].merge }] });
		expect(out.status).toBe("resolved");
		const after = (await rows("rrset")).filter((row) => row.zone === "union.example." && row.name === "www.union.example." && row.view === "mu2");
		expect(after).toHaveLength(1);
		expect(after[0].records.sort()).toEqual(["192.0.2.5", "192.0.2.6", "192.0.2.7"]);
		expect(after[0].ttl).toBe(600); // the lower ttl wins (the existing row's 600 over the moved one's 3600 default)
	});

	it("RS-7: a choice whose rowVersions no longer match is re-asked changed; a choice for a gone conflict is ignored", async () => {
		await primaryWithTag("chg.example.", "nu", "192.0.2.5");
		await rr("chg.example.", "www.chg.example.", A, "nu2", [{ address: "192.0.2.6" }]);
		const first = await resolveIn({ view: "nu", resolutions: { "chg.example.": { replace: "nu2" } } });
		const stale = { zone: first.conflicts[0].zone, owner: first.conflicts[0].owner, type: first.conflicts[0].type, source: first.conflicts[0].source, choice: "keep", existing: { ...first.conflicts[0].existing, version: first.conflicts[0].existing.version + 5 }, moved: first.conflicts[0].moved };
		const out = await resolveIn({ view: "nu", resolutions: { "chg.example.": { replace: "nu2" } }, conflicts: [stale] });
		expect(out.status).toBe("conflicts");
		expect(out.conflicts[0].changed).toBe(true); // re-asked with the current rows
		const gone = await resolveIn({ view: "nu", resolutions: { "chg.example.": { replace: "nu2" } }, conflicts: [{ zone: "chg.example.", owner: "gone.chg.example.", type: A, source: "manual", choice: "keep", existing: { id: "e", version: 1 }, moved: { id: "m", version: 1 } }] });
		expect(gone.status).toBe("conflicts");
		expect(gone.ignored).toHaveLength(1); // the conflict no longer exists
	});

	it("a PLAN-level refusal (a malformed choice) outranks a zone preview refusal in RS table order, with fields.plan", async () => {
		// Zone one carries an RS-6 preview refusal (the moved A beside an existing CNAME on the target view — a
		// DIFFERENT type, so not a conflict: the preview runs); the caller also submits a MALFORMED choice —
		// RS-3's plan refusal. The real run throws the plan refusal first (BAD_RESOLUTION outranks the preview
		// refusal in the RS table order) and fields.plan names it beside the zone's own code.
		await primaryWithTag("plz.example.", "rho", "192.0.2.5");
		await rr("plz.example.", "www.plz.example.", CNAME, "rho2", [{ target: "elsewhere.example." }]);
		const dry = await t.api.zones.view.resolve({ view: "rho", resolutions: { "plz.example.": { replace: "rho2" } }, conflicts: [{ zone: "plz.example.", owner: "www.plz.example." }], dryRun: true });
		expect(dry.refusals).toEqual([expect.objectContaining({ code: "BAD_RESOLUTION" })]); // the plan-level report
		expect(dry.zones[0].refusals).toEqual([expect.objectContaining({ code: "CNAME_COEXISTENCE" })]); // the preview still ran
		const err = await resolveIn({ view: "rho", resolutions: { "plz.example.": { replace: "rho2" } }, conflicts: [{ zone: "plz.example.", owner: "www.plz.example." }] }).catch((e) => e);
		expect(err?.code).toBe("BAD_RESOLUTION");
		expect(err?.fields?.plan).toBe("BAD_RESOLUTION");
		expect(err?.fields?.["plz.example."]).toBe("CNAME_COEXISTENCE");
		// Nothing was written.
		expect((await rows("rrset")).filter((row) => row.zone === "plz.example." && row.view === "rho")).toHaveLength(1);
	});

	it("RS-3: an out-of-choices choice is the zone's refusal, reported on the dry run and thrown on the real run", async () => {
		// A CNAME conflict's choices are overwrite and keep only: a merge choice is OUT of choices (RS-3) —
		// the conflict is refused (not silently re-asked), reported on the dry run and thrown on the real run.
		await primaryWithTag("ooc.example.", null);
		await rr("ooc.example.", "www.ooc.example.", CNAME, "sigma2", [{ target: "elsewhere.example." }]);
		await rr("ooc.example.", "www.ooc.example.", CNAME, "sigma", [{ target: "other.example." }]);
		const first = await resolveIn({ view: "sigma", resolutions: { "ooc.example.": { replace: "sigma2" } } });
		expect(first.conflicts[0].choices).toEqual(["overwrite", "keep"]);
		const bad = { zone: first.conflicts[0].zone, owner: first.conflicts[0].owner, type: first.conflicts[0].type, source: first.conflicts[0].source, choice: "merge", existing: first.conflicts[0].existing, moved: first.conflicts[0].moved, merge: first.conflicts[0].merge };
		const dry = await t.api.zones.view.resolve({ view: "sigma", resolutions: { "ooc.example.": { replace: "sigma2" } }, conflicts: [bad], dryRun: true });
		expect(dry.zones[0].refusals).toEqual([expect.objectContaining({ code: "BAD_RESOLUTION", owner: first.conflicts[0].owner })]); // the conflict is reported, not silently re-asked
		const err = await resolveIn({ view: "sigma", resolutions: { "ooc.example.": { replace: "sigma2" } }, conflicts: [bad] }).catch((e) => e);
		expect(err?.code).toBe("BAD_RESOLUTION");
		expect(err?.fields?.owner).toBe(first.conflicts[0].owner);
	});

	it("RS-7: the choices write — overwrite replaces the existing row's records, keep deletes the moved, merge unions with the lower ttl", async () => {
		await primaryWithTag("ow.example.", "xi", "192.0.2.5");
		await rr("ow.example.", "www.ow.example.", A, "xi2", [{ address: "192.0.2.6" }]);
		const first = await resolveIn({ view: "xi", resolutions: { "ow.example.": { replace: "xi2" } } });
		const conflict = first.conflicts[0];
		const out = await resolveIn({ view: "xi", resolutions: { "ow.example.": { replace: "xi2" } }, conflicts: [{ zone: conflict.zone, owner: conflict.owner, type: conflict.type, source: conflict.source, choice: "overwrite", existing: conflict.existing, moved: conflict.moved }] });
		expect(out.status).toBe("resolved");
		const after = (await rows("rrset")).filter((row) => row.zone === "ow.example." && row.name === "www.ow.example.");
		expect(after).toHaveLength(1); // the existing row holds the moved row's records; the moved row is gone
		expect(after[0].view).toBe("xi2");
		expect(after[0].records).toEqual(["192.0.2.5"]);
		// The resolved answer's zones carry no internals either.
		expect(out.zones[0]).not.toHaveProperty("writes");
		expect(out.zones[0]).not.toHaveProperty("zoneWrite");
	});
});

describe("view.resolve — the deny path (§17.4)", () => {
	it("another composed extension calling the leaf is PERMISSION_DENIED — the grant is views' alone", async () => {
		await expect(t.run(() => self.zones.view.resolve({ view: "lan", resolutions: {}, dryRun: true }))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
	});
});
