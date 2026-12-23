/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-resolve-edges.test.vitest.mjs
 */

/**
 * @fileoverview view.resolve in the composed host, transactions on (CLDMV/digby#15 §11.3–§11.5): a real run only
 * inside one action, a drop that doesn't say which records were shown, two choices for one conflict, a staying row
 * that is gone, the zones whose entry went unused, the order the writes reach the store, and a run that fails partway
 * leaving every record as it was. The leaf runs through `t.actions.act`, as the views extension's remove calls it.
 * The view being removed is "lan"; its records go to "office".
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

// The tamper seam: wraps buildPlan so a test can make one write stale, as if its row changed after the plan was read.
vi.mock("../src/lib/resolve.mjs", async (importOriginal) => {
	const m = await importOriginal();
	return { ...m, buildPlan: (input) => (globalThis.__edgesOut ? globalThis.__edgesOut(m.buildPlan(input)) : m.buildPlan(input)) };
});

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;
const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };

let t;
const call = (leaf, input) => t.actions.act(`zones.${leaf}`, [input], ADMIN);
const live = (type) =>
	t.storage.raw
		.prepare(`SELECT id, row_version, data FROM store__records WHERE record_type = ? AND deleted_at IS NULL`)
		.all(type)
		.map((row) => ({ ...JSON.parse(row.data), id: row.id, rowVersion: row.row_version }));
/** The zone's tagged rows as "view name type records", sorted. */
const state = (zone) =>
	live("rrset")
		.filter((row) => row.zone === zone && row.view)
		.map((row) => `${row.view} ${row.name.slice(0, -zone.length - 1)} ${row.type} ${[...row.records].sort().join(",")}`)
		.sort();
const put = async (zone, host, view, last, type = A) => {
	const records = type === NS ? [{ target: `ns1.${zone}` }] : last.map((n) => ({ address: `10.0.10.${n}` }));
	const res = await call("record.set", { zone, name: host ? `${host}.${zone}` : zone, type, ...(view ? { view } : {}), records });
	expect(res.status).toBe("applied");
};
const primary = async (zone) => {
	expect((await call("record.set", { name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 })).status).toBe("applied");
	await put(zone, "", null, [], NS);
};
const pair = async (zone) => {
	await primary(zone);
	await put(zone, "www", "office", [1]);
	await put(zone, "www", "lan", [2]);
};
const outcome = (run) =>
	run.then(
		(value) => ({ is: value.status, value }),
		(err) => ({ is: err?.code ?? String(err), err })
	);
const toOffice = (zone) => ({ view: "lan", resolutions: { [zone]: { replace: "office" } } });
/** The input that carries `choice` for the zone's one conflict, as the dialog submits it. */
const chosen = async (zone, choice) => {
	const input = toOffice(zone);
	const first = await call("view.resolve", input);
	expect(first.conflicts).toHaveLength(1);
	const c = first.conflicts[0];
	return { ...input, conflicts: [{ zone, owner: c.owner, type: c.type, source: c.source, choice, existing: c.existing, moved: c.moved, merge: c.merge }] };
};
/** The drop entry the dry run shows for the zone, as the dialog submits it. */
const dropSeen = async (zone) => {
	const { rows, forward } = (await call("view.resolve", { view: "lan", resolutions: { [zone]: { drop: true } }, dryRun: true })).zones.find((z) => z.zone === zone);
	return { drop: true, rows, forward };
};
/** Nothing keeps using "lan" when the next case starts. */
const clear = async () => {
	for (const row of live("rrset").filter((r) => r.view === "lan")) await call("record.remove", { id: row.id });
};

describe("view.resolve, transactions on", () => {
	beforeAll(async () => {
		t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, sqliteDir], store: "sqlite", app: "digby", actions: { transactions: true, effects: true, queue: true } });
	}, 300_000);
	afterEach(async () => {
		globalThis.__edgesOut = null;
		await clear();
	});
	afterAll(() => t?.close());

	it("a real run outside an action is refused and writes nothing; the dry run still answers", async () => {
		const zone = "bare.example.";
		await primary(zone);
		await put(zone, "www", "lan", [2]);
		const input = toOffice(zone);
		expect((await t.api.zones.view.resolve({ ...input, dryRun: true })).zones[0]).toMatchObject({ zone, rrsets: 1 });
		await expect(t.api.zones.view.resolve(input)).rejects.toMatchObject({ code: "NEEDS_TRANSACTION" });
		expect(state(zone)).toEqual(["lan www 1 10.0.10.2"]);
	});

	it("a drop that doesn't say which records were shown: planned in the dry run, refused for real, nothing deleted", async () => {
		const zone = "norows.example.";
		await primary(zone);
		await put(zone, "www", "lan", [2]);
		const input = { view: "lan", resolutions: { [zone]: { drop: true } } };
		const dry = await call("view.resolve", { ...input, dryRun: true });
		expect(dry.zones[0]).toMatchObject({ zone, action: "drop", rrsets: 1, refusals: [] });
		await expect(call("view.resolve", input)).rejects.toMatchObject({ code: "BAD_RESOLUTION" });
		expect(state(zone)).toEqual(["lan www 1 10.0.10.2"]);
	});

	it("strict: a drop whose rows changed is a conflict like any other", async () => {
		const zone = "strictdrop.example.";
		await primary(zone);
		await put(zone, "www", "lan", [2]);
		const drop = await dropSeen(zone);
		await put(zone, "www", "lan", [2, 3]);
		await expect(call("view.resolve", { view: "lan", resolutions: { [zone]: drop }, strict: true })).rejects.toMatchObject({ code: "VIEW_CONFLICT", fields: { unresolved: "1" } });
		expect(state(zone)).toEqual(["lan www 1 10.0.10.2,10.0.10.3"]);
	});

	for (const [first, second] of [["keep", "merge"], ["merge", "keep"]]) {
		it(`two choices for one conflict, ${first} then ${second}: refused, nothing written`, async () => {
			const zone = `twice-${first}.example.`;
			await pair(zone);
			const a = await chosen(zone, first);
			const b = await chosen(zone, second);
			await expect(call("view.resolve", { ...a, conflicts: [...a.conflicts, ...b.conflicts] })).rejects.toMatchObject({ code: "BAD_RESOLUTION" });
			expect(state(zone)).toEqual(["lan www 1 10.0.10.2", "office www 1 10.0.10.1"]);
		});
	}

	it("the staying row is gone after the choice: the moved row is asked about with no staying row, and moves when sent without one", async () => {
		const zone = "gone.example.";
		await pair(zone);
		const input = await chosen(zone, "keep");
		await call("record.remove", { id: live("rrset").find((r) => r.zone === zone && r.view === "office").id });
		const asked = await call("view.resolve", input);
		expect(asked.status).toBe("conflicts");
		expect(asked.conflicts).toMatchObject([{ zone, owner: `www.${zone}`, existing: null, choices: [], changed: true }]);
		expect(state(zone)).toEqual(["lan www 1 10.0.10.2"]);
		const done = await call("view.resolve", toOffice(zone));
		expect(done.status).toBe("resolved");
		expect(state(zone)).toEqual(["office www 1 10.0.10.2"]);
	});

	it("another admin moved the records first: a drop that comes after is told which zones it skipped", async () => {
		const zone = "second.example.";
		await primary(zone);
		await put(zone, "www", "lan", [2]);
		const second = await dropSeen(zone);
		expect((await call("view.resolve", toOffice(zone))).status).toBe("resolved");
		const out = await call("view.resolve", { view: "lan", resolutions: { [zone]: second } });
		expect(out).toMatchObject({ status: "resolved", zones: [], skipped: [zone] });
		expect(state(zone)).toEqual(["office www 1 10.0.10.2"]);
	});

	it("the writes reach the store in plan order: the choice's head, then its tail and the moves", async () => {
		const zone = "order.example.";
		await pair(zone);
		await put(zone, "mail", "lan", [4]);
		const input = await chosen(zone, "overwrite");
		const ids = Object.fromEntries(live("rrset").filter((r) => r.zone === zone && r.view).map((r) => [`${r.view} ${r.name.split(".")[0]}`, r.id]));
		const seen = [];
		const off = t.fault("store.partition", {
			answer: (partition) => ({
				...partition,
				repository: new Proxy(partition.repository, {
					get(target, key) {
						const member = Reflect.get(target, key, target);
						if (key !== "applyMutation" || typeof member !== "function") return member;
						return (mutation) => (mutation.recordType === "rrset" && seen.push(`${mutation.op} ${mutation.id}`), member.call(target, mutation));
					}
				})
			})
		});
		try {
			expect((await call("view.resolve", input)).status).toBe("resolved");
		} finally {
			off();
		}
		// The store's own words: an update is an upsert.
		expect(seen).toEqual([`upsert ${ids["office www"]}`, `delete ${ids["lan www"]}`, `upsert ${ids["lan mail"]}`]);
	});

	it("a run that fails partway leaves all three records as they were", async () => {
		const zone = "three.example.";
		await primary(zone);
		for (const host of ["a", "b", "c"]) await put(zone, host, "lan", [2]);
		const before = state(zone);
		globalThis.__edgesOut = (plan) => {
			const entry = plan.zones.find((z) => z.zone === zone);
			entry.writes[1] = { ...entry.writes[1], ifRevision: entry.writes[1].ifRevision + 3 }; // the second record changed after the read
			return plan;
		};
		const out = await outcome(call("view.resolve", toOffice(zone)));
		expect(out.is).toBe("RESOLVE_STALE");
		expect(state(zone)).toEqual(before);
	});

	it("a delete that lands on a row changed after the read is refused, and every record stays", async () => {
		const zone = "late.example.";
		await primary(zone);
		for (const host of ["a", "b"]) await put(zone, host, "lan", [2]);
		const input = { view: "lan", resolutions: { [zone]: await dropSeen(zone) } };
		const before = state(zone);
		globalThis.__edgesOut = (plan) => {
			const entry = plan.zones.find((z) => z.zone === zone);
			entry.writes[1] = { ...entry.writes[1], ifRevision: entry.writes[1].ifRevision + 3 };
			return plan;
		};
		const out = await outcome(call("view.resolve", input));
		expect({ is: out.is, after: state(zone) }).toEqual({ is: "RESOLVE_STALE", after: before });
	});
});
