/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-resolve-run-off.test.vitest.mjs
 */

/**
 * @fileoverview The view.resolve REAL-RUN suite, transactions OFF (CLDMV/digby#15 §11.5's partial-failure file,
 * §17.9; the z1b r2 review): each item applies on its own and a failure leaves every earlier item applied, so every
 * case here injects a fault mid-run and then re-runs, which must finish the job. The merge's update is a SINGLE
 * apply before the batch — a stale one throws before the delete of the moved row runs, so a partial merge never
 * loses the moved records (the z1b r2 review's must-fix 3). Fixtures: RFC names and documentation ranges only.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

// The tamper seam: wraps buildPlan so a test can stale one write's ifRevision mid-run.
vi.mock("../src/lib/resolve.mjs", async (importOriginal) => {
	const m = await importOriginal();
	return {
		...m,
		buildPlan: (input) => {
			const p = m.buildPlan(input);
			return globalThis.__z1bOut ? globalThis.__z1bOut(p) : p;
		}
	};
});

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, sqliteDir], store: "sqlite", app: "digby", actions: { transactions: false } });
}, 300_000);
afterAll(() => t?.close());

const rows = async (type) => {
	const out = [];
	for (const row of t.storage.raw.prepare(`SELECT id, row_version, data, created_at, deleted_at FROM store__records WHERE record_type = ?`).all(type)) {
		if (row.deleted_at !== null) continue;
		out.push({ id: row.id, rowVersion: row.row_version, ...JSON.parse(row.data) });
	}
	return out;
};
const rr = async (zone, name, type, view, records, extra = {}) => {
	const res = await t.api.zones.record.set({ zone, name, type, ...(view ? { view } : {}), records, ...extra });
	expect(res.status).toBe("applied");
	return res;
};
const primary = async (name) => {
	expect((await t.api.zones.record.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 })).status).toBe("applied");
	await rr(name, name, NS, null, [{ target: `ns1.${name}` }]);
};
const choiceOf = (c, choice) => ({ zone: c.zone, owner: c.owner, type: c.type, source: c.source, choice, existing: c.existing.rowVersion, moved: c.moved.rowVersion });

describe("view.resolve — transactions off: a partial run and its re-run (§11.5, §17.9)", () => {
	it("a stale item mid-chunk leaves the earlier items applied; a re-run finishes the job", async () => {
		await primary("mid.example.");
		for (const h of ["a", "b", "c"]) await rr("mid.example.", `${h}.mid.example.`, A, "qa", [{ address: "192.0.2.5" }]);
		globalThis.__z1bOut = (plan) => {
			for (const z of plan.zones) if (z.zone === "mid.example.") z.writes[1] = { ...z.writes[1], ifRevision: z.writes[1].ifRevision + 3 };
			return plan;
		};
		const err = await t.api.zones.view.resolve({ view: "qa", resolutions: { "mid.example.": { replace: "qa2" } } }).catch((e) => e);
		globalThis.__z1bOut = null;
		expect(err?.code).toBe("RESOLVE_STALE");
		const state = (await rows("rrset")).filter((row) => row.zone === "mid.example." && row.view).map((row) => `${row.name}:${row.view}`).sort();
		expect(state).toEqual(["a.mid.example.:qa2", "b.mid.example.:qa", "c.mid.example.:qa2"]); // partial
		const again = await t.api.zones.view.resolve({ view: "qa", resolutions: { "mid.example.": { replace: "qa2" } } });
		expect(again.status).toBe("resolved");
		const end = (await rows("rrset")).filter((row) => row.zone === "mid.example." && row.view).map((row) => `${row.name}:${row.view}`).sort();
		expect(end).toEqual(["a.mid.example.:qa2", "b.mid.example.:qa2", "c.mid.example.:qa2"]);
	});

	it("a partial overwrite (the existing deleted, the retag stale) converges on re-run", async () => {
		await primary("ow.example.");
		await rr("ow.example.", "www.ow.example.", A, "qb", [{ address: "192.0.2.5" }]);
		await rr("ow.example.", "www.ow.example.", A, "qb2", [{ address: "192.0.2.6" }]);
		const first = await t.api.zones.view.resolve({ view: "qb", resolutions: { "ow.example.": { replace: "qb2" } } });
		globalThis.__z1bOut = (plan) => {
			for (const z of plan.zones) {
				if (z.zone !== "ow.example.") continue;
				const retag = z.writes.find((w) => w.op === "update");
				if (retag) retag.ifRevision = retag.ifRevision + 3;
			}
			return plan;
		};
		const err = await t.api.zones.view.resolve({ view: "qb", resolutions: { "ow.example.": { replace: "qb2" } }, conflicts: [choiceOf(first.conflicts[0], "overwrite")] }).catch((e) => e);
		globalThis.__z1bOut = null;
		expect(err?.code).toBe("RESOLVE_STALE");
		const again = await t.api.zones.view.resolve({ view: "qb", resolutions: { "ow.example.": { replace: "qb2" } } });
		expect(again.status).toBe("resolved");
		const end = (await rows("rrset")).filter((row) => row.zone === "ow.example." && row.view).map((row) => `${row.view}:${row.records}`);
		expect(end).toEqual(["qb2:192.0.2.5"]); // the move finished; nothing lost
	});

	it("a stale MERGE update is a single apply that throws before the delete runs — the moved row survives", async () => {
		await primary("mg.example.");
		await rr("mg.example.", "www.mg.example.", A, "qc", [{ address: "192.0.2.5" }]);
		const existing = await rr("mg.example.", "www.mg.example.", A, "qc2", [{ address: "192.0.2.6" }]);
		await rr("mg.example.", "www.mg.example.", A, "qc2", [{ address: "192.0.2.6" }], { ttl: 600 }); // the existing is now rowVersion 2
		const first = await t.api.zones.view.resolve({ view: "qc", resolutions: { "mg.example.": { replace: "qc2" } } });
		expect(first.status).toBe("conflicts");
		globalThis.__z1bOut = (plan) => {
			for (const z of plan.zones) {
				if (z.zone !== "mg.example.") continue;
				const upd = z.writes.find((w) => w.op === "update");
				if (upd) upd.ifRevision = upd.ifRevision - 1; // the preflight read predates the existing row's last edit
			}
			return plan;
		};
		const err = await t.api.zones.view.resolve({ view: "qc", resolutions: { "mg.example.": { replace: "qc2" } }, conflicts: [choiceOf(first.conflicts[0], "merge")] }).catch((e) => e);
		globalThis.__z1bOut = null;
		expect(err?.code).toBe("RESOLVE_STALE");
		// The moved (qc) row must still exist: the stale single update threw BEFORE the delete ran.
		const left = (await rows("rrset")).filter((row) => row.zone === "mg.example." && row.view).map((row) => `${row.view}:${row.records.sort().join(",")}`);
		expect(left).toEqual(expect.arrayContaining([expect.stringContaining("192.0.2.5")]));
		expect(left.some((s) => s.startsWith("qc2:"))).toBe(true);
		// The stale update never landed, so nothing changed: a re-run with the same choice matches and finishes
		// (the design's `changed: true` re-ask is the partial merge whose UPDATE landed — §11.5).
		const again = await t.api.zones.view.resolve({ view: "qc", resolutions: { "mg.example.": { replace: "qc2" } }, conflicts: [choiceOf(first.conflicts[0], "merge")] });
		expect(again.status).toBe("resolved");
		const after = (await rows("rrset")).filter((row) => row.zone === "mg.example." && row.name === "www.mg.example.");
		expect(after).toHaveLength(1);
		expect(after[0].view).toBe("qc2");
		expect(after[0].records.sort()).toEqual(["192.0.2.5", "192.0.2.6"]);
	});

	it("a partial keep (the conflict's delete landed, the move stale) converges on re-run", async () => {
		await primary("kp.example.");
		await rr("kp.example.", "www.kp.example.", A, "qd", [{ address: "192.0.2.5" }]);
		await rr("kp.example.", "b.kp.example.", A, "qd", [{ address: "192.0.2.7" }]);
		await rr("kp.example.", "www.kp.example.", A, "qd2", [{ address: "192.0.2.6" }]);
		const first = await t.api.zones.view.resolve({ view: "qd", resolutions: { "kp.example.": { replace: "qd2" } } });
		globalThis.__z1bOut = (plan) => {
			for (const z of plan.zones) {
				if (z.zone !== "kp.example.") continue;
				const retag = z.writes.find((w) => w.op === "update");
				if (retag) retag.ifRevision = retag.ifRevision + 3; // the move goes stale (a delete does not CAS —
				// it lands as a tombstone regardless, so the partial state is: the conflict's moved row gone)
			}
			return plan;
		};
		const err = await t.api.zones.view.resolve({ view: "qd", resolutions: { "kp.example.": { replace: "qd2" } }, conflicts: [choiceOf(first.conflicts[0], "keep")] }).catch((e) => e);
		globalThis.__z1bOut = null;
		expect(err?.code).toBe("RESOLVE_STALE");
		const mid = (await rows("rrset")).filter((row) => row.zone === "kp.example." && row.view);
		// The keep's delete landed (the conflict's moved row is gone — a delete does not CAS), so the tagged rows
		// are the kept existing at qd2 and b still at qd: the move did not land.
		expect(mid).toHaveLength(2);
		expect(mid.map((row) => `${row.name}:${row.view}`).sort()).toEqual(["b.kp.example.:qd", "www.kp.example.:qd2"]);
		// A re-run with the same choices: the conflict is gone (the moved row was deleted), b's move re-plans and
		// finishes — the design's "after a partial keep, the retry finds the moved row gone and the conflict gone".
		const again = await t.api.zones.view.resolve({ view: "qd", resolutions: { "kp.example.": { replace: "qd2" } }, conflicts: [choiceOf(first.conflicts[0], "keep")] });
		expect(again.status).toBe("resolved");
		const after = (await rows("rrset")).filter((row) => row.zone === "kp.example." && row.view);
		expect(after).toHaveLength(2);
		expect(after.every((row) => row.view === "qd2")).toBe(true);
	});
});
