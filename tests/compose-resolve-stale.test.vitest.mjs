/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-resolve-stale.test.vitest.mjs
 */

/**
 * @fileoverview view.resolve against data that changes after its plan was read (CLDMV/digby#15). Every edit here is a
 * real write through the real store: the run is held at a chosen read or write, the edit lands, and the run goes on.
 * Transactions off runs the leaf through `t.api`; transactions on runs it through `t.actions.act`, inside one action,
 * as the views extension's remove does. The view being removed is "lan"; its records go to "office".
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;
const CNAME = 5;

/** Marks the calls made by the run under test, so a hold never catches an edit or the compile tick. */
const underTest = new AsyncLocalStorage();

let t;
let call; // (leaf path under zones, input) → the leaf's answer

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
const put = async (zone, host, view, records, type = A) => {
	const name = host ? `${host}.${zone}` : zone;
	const res = await call("record.set", { zone, name, type, ...(view ? { view } : {}), records });
	expect(res.status).toBe("applied");
};
const drop = async (zone, host, view) => {
	const row = live("rrset").find((r) => r.zone === zone && r.name === `${host}.${zone}` && r.view === view);
	expect((await call("record.remove", { id: row.id })).status).toBe("tombstoned");
};
const primary = async (zone) => {
	expect((await call("record.set", { name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 })).status).toBe("applied");
	await put(zone, "", null, [{ target: `ns1.${zone}` }], NS);
};
/** The conflicting pair: the row staying in "office" and the row moving out of "lan". */
const pair = async (zone) => {
	await primary(zone);
	await put(zone, "www", "office", [{ address: "10.0.10.1" }]);
	await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
};
/** The run's outcome: its status, or the refusal's code. */
const outcome = (run) =>
	run.then(
		(value) => ({ is: value.status, value }),
		(err) => ({ is: err?.code ?? String(err), err })
	);
/**
 * Run resolve, hold it once right after the store call `at` names has finished (before the run sees its answer), make
 * the edit, let it go on. The store is the real one: the hold only delays the answer.
 */
const interleave = async (input, at, edit) => {
	const token = {};
	const reached = Promise.withResolvers();
	const go = Promise.withResolvers();
	let held = false;
	const hold = (repository) =>
		new Proxy(repository, {
			get(target, key) {
				const member = Reflect.get(target, key, target);
				if (typeof member !== "function") return member;
				return (...args) => {
					const result = member.apply(target, args);
					if (held || key !== at.method || underTest.getStore() !== token || !at.when(...args)) return result;
					held = true;
					return result.then(async (value) => {
						reached.resolve("held");
						await go.promise;
						return value;
					});
				};
			}
		});
	const off = t.fault("store.partition", { answer: (partition) => ({ ...partition, repository: hold(partition.repository) }) });
	try {
		const run = underTest.run(token, () => outcome(call("view.resolve", input)));
		expect(await Promise.race([reached.promise, run])).toBe("held");
		await edit();
		go.resolve();
		return await run;
	} finally {
		go.resolve();
		off();
	}
};
/** The plan's last read: the rows are read, nothing is planned or written yet. */
const planRead = { method: "query", when: (type) => type === "rrset" };
/** The first write landed. */
const firstWrite = { method: "applyMutation", when: () => true };

const toOffice = (zone) => ({ view: "lan", resolutions: { [zone]: { replace: "office" } } });
/** The input that carries `choice` for the zone's one conflict, as the dialog submits it. */
const chosen = async (zone, choice) => {
	const input = toOffice(zone);
	const first = await call("view.resolve", input);
	expect(first.conflicts).toHaveLength(1);
	const c = first.conflicts[0];
	return { ...input, conflicts: [{ zone, owner: c.owner, type: c.type, source: c.source, choice, existing: c.existing.rowVersion, moved: c.moved.rowVersion }] };
};
const both = (view) => [view, [{ address: view === "lan" ? "10.0.10.2" : "10.0.10.1" }, { address: "10.0.10.3" }]];

/** Nothing keeps using "lan" when the next case starts. */
const clear = async () => {
	for (const row of live("rrset").filter((r) => r.view === "lan")) await call("record.remove", { id: row.id });
	for (const zone of live("zone").filter((z) => z.forward?.views?.includes("lan"))) await call("record.set", { name: zone.name, kind: "forward", forward: { ...zone.forward, views: ["office"] } });
};

describe("view.resolve, data changed after the plan was read — transactions off", () => {
	beforeAll(async () => {
		t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, sqliteDir], store: "sqlite", app: "digby", actions: { transactions: false } });
		call = (leaf, input) => leaf.split(".").reduce((at, key) => at[key], t.api.zones)(input);
	}, 300_000);
	afterEach(clear);
	afterAll(() => t?.close());

	it("merge: a record added to the moving row survives and the run says stale", async () => {
		const zone = "merge.example.";
		await pair(zone);
		const out = await interleave(await chosen(zone, "merge"), planRead, () => put(zone, "www", ...both("lan")));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan www 1 10.0.10.2,10.0.10.3", "office www 1 10.0.10.1,10.0.10.2"] });
	});

	it("keep: a record added to the row being deleted survives and the run says stale", async () => {
		const zone = "keep.example.";
		await pair(zone);
		const out = await interleave(await chosen(zone, "keep"), planRead, () => put(zone, "www", ...both("lan")));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan www 1 10.0.10.2,10.0.10.3", "office www 1 10.0.10.1"] });
	});

	it("overwrite: a record added to the row being replaced survives and the run says stale", async () => {
		const zone = "over.example.";
		await pair(zone);
		const out = await interleave(await chosen(zone, "overwrite"), planRead, () => put(zone, "www", ...both("office")));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan www 1 10.0.10.2", "office www 1 10.0.10.1,10.0.10.3"] });
	});

	it("drop: a record added to the row being deleted survives and the run says stale", async () => {
		const zone = "drop.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave({ view: "lan", resolutions: { [zone]: { drop: true } } }, planRead, () => put(zone, "www", ...both("lan")));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan www 1 10.0.10.2,10.0.10.3"] });
	});

	it("merge: the moving row deleted by someone else is noticed, not merged back in silence", async () => {
		const zone = "gone.example.";
		await pair(zone);
		const out = await interleave(await chosen(zone, "merge"), planRead, () => drop(zone, "www", "lan"));
		expect(out.is).toBe("RESOLVE_STALE");
	});

	it("a row added to the view after the plan was read is never left behind a `resolved`", async () => {
		const zone = "added.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), planRead, () => put(zone, "mail", "lan", [{ address: "10.0.10.4" }]));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan mail 1 10.0.10.4", "office www 1 10.0.10.2"] });
	});

	it("a row added to the view partway through the writes is never left behind a `resolved`", async () => {
		const zone = "partway.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), firstWrite, () => put(zone, "mail", "lan", [{ address: "10.0.10.4" }]));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan mail 1 10.0.10.4", "office www 1 10.0.10.2"] });
	});

	it("a zone that starts using the view after the plan was read is never left behind a `resolved`", async () => {
		const zone = "list.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), planRead, async () => {
			expect((await call("record.set", { name: "late.example.net.", kind: "forward", forward: { to: ["10.0.10.53:5353"], views: ["lan"] } })).status).toBe("applied");
		});
		expect(out.is).toBe("RESOLVE_STALE");
	});

	it("a new row in the target view that the move now collides with says stale (same type)", async () => {
		const zone = "same.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), planRead, () => put(zone, "www", "office", [{ address: "10.0.10.1" }]));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan www 1 10.0.10.2", "office www 1 10.0.10.1"] });
	});

	it("a new row in the target view that the move now collides with says stale (a CNAME beside the moving A)", async () => {
		const zone = "cname.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), planRead, () => put(zone, "www", "office", [{ target: "web.example.net." }], CNAME));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLVE_STALE", after: ["lan www 1 10.0.10.2", "office www 5 web.example.net."] });
	});

	it("a moving row deleted by someone else says stale", async () => {
		const zone = "missing.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), planRead, () => drop(zone, "www", "lan"));
		expect(out.is).toBe("RESOLVE_STALE");
	});

	it("drop: a record added partway through the deletes survives and the run says stale", async () => {
		const zone = "batch.example.";
		await primary(zone);
		await put(zone, "a", "lan", [{ address: "10.0.10.2" }]);
		await put(zone, "b", "lan", [{ address: "10.0.10.4" }]);
		let edited;
		const out = await interleave({ view: "lan", resolutions: { [zone]: { drop: true } } }, firstWrite, async () => {
			edited = live("rrset").find((row) => row.zone === zone && row.view === "lan").name.split(".")[0];
			await put(zone, edited, "lan", [{ address: "10.0.10.3" }]);
		});
		expect({ is: out.is, after: state(zone) }).toEqual({ is: "RESOLVE_STALE", after: [`lan ${edited} 1 10.0.10.3`] });
	});

	it("overwrite: the moving row deleted by someone else says stale", async () => {
		const zone = "overgone.example.";
		await pair(zone);
		const out = await interleave(await chosen(zone, "overwrite"), planRead, () => drop(zone, "www", "lan"));
		expect(out.is).toBe("RESOLVE_STALE");
	});

	it("merge: an edit of the row staying in the target view survives and nothing else is written", async () => {
		const zone = "stay.example.";
		await pair(zone);
		const out = await interleave(await chosen(zone, "merge"), planRead, () => put(zone, "www", ...both("office")));
		expect({ is: out.is, after: state(zone) }).toEqual({ is: "RESOLVE_STALE", after: ["lan www 1 10.0.10.2", "office www 1 10.0.10.1,10.0.10.3"] });
	});

	it("a forward zone's list edited after the plan was read keeps the edit and says stale", async () => {
		const zone = "fwd.example.net.";
		const forward = (views) => call("record.set", { name: zone, kind: "forward", forward: { to: ["10.0.10.53:5353"], views } });
		expect((await forward(["lan"])).status).toBe("applied");
		const out = await interleave(toOffice(zone), planRead, async () => expect((await forward(["lan", "guest"])).status).toBe("applied"));
		expect({ is: out.is, views: live("zone").find((row) => row.name === zone).forward.views }).toEqual({ is: "RESOLVE_STALE", views: ["lan", "guest"] });
	});
});

describe("view.resolve, data changed after the plan was read — transactions on, inside one action", () => {
	const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
	beforeAll(async () => {
		t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, sqliteDir], store: "sqlite", app: "digby", actions: { transactions: true, effects: true, queue: true } });
		call = (leaf, input) => t.actions.act(`zones.${leaf}`, [input], ADMIN);
	}, 300_000);
	afterEach(clear);
	afterAll(() => t?.close());

	for (const [choice, edited] of [["merge", "lan"], ["keep", "lan"], ["overwrite", "office"]]) {
		it(`${choice}: the run starts over on the new rows and asks again — nothing written`, async () => {
			const zone = `${choice}.example.`;
			await pair(zone);
			const out = await interleave(await chosen(zone, choice), planRead, () => put(zone, "www", ...both(edited)));
			const after = state(zone);
				expect({ is: out.is, changed: out.value?.conflicts?.map((c) => c.changed), after }).toEqual({
				is: "conflicts",
				changed: [true],
				after: edited === "lan" ? ["lan www 1 10.0.10.2,10.0.10.3", "office www 1 10.0.10.1"] : ["lan www 1 10.0.10.2", "office www 1 10.0.10.1,10.0.10.3"]
			});
		});
	}

	// What a drop should do with a record its dry run never showed is an open choice; this row records what it does.
	it("drop: the run starts over and deletes the row as it now stands", async () => {
		const zone = "drop.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave({ view: "lan", resolutions: { [zone]: { drop: true } } }, planRead, () => put(zone, "www", ...both("lan")));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "resolved", after: [] });
	});

	it("a row added to the view after the plan was read moves with the rest", async () => {
		const zone = "added.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), planRead, () => put(zone, "mail", "lan", [{ address: "10.0.10.4" }]));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "resolved", after: ["office mail 1 10.0.10.4", "office www 1 10.0.10.2"] });
	});

	it("a zone that starts using the view after the plan was read is asked about — nothing written", async () => {
		const zone = "list.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(toOffice(zone), planRead, async () => {
			expect((await call("record.set", { name: "late.example.net.", kind: "forward", forward: { to: ["10.0.10.53:5353"], views: ["lan"] } })).status).toBe("applied");
		});
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "RESOLUTION_MISSING", after: ["lan www 1 10.0.10.2"] });
	});
});
