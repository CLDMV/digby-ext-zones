/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-resolve-stale.test.vitest.mjs
 */

/**
 * @fileoverview view.resolve against data that changes after the admin's review or after the run's own read
 * (CLDMV/digby#15). Every edit here is a real write through the real store; an edit during a run lands while the run is
 * held at its last read. The leaf runs through `t.actions.act`, inside one action, as the views extension's remove
 * calls it. The view being removed is "lan"; its records go to "office".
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

const toOffice = (zone) => ({ view: "lan", resolutions: { [zone]: { replace: "office" } } });
/** The input that carries `choice` for the zone's one conflict, as the dialog submits it. */
const chosen = async (zone, choice) => {
	const input = toOffice(zone);
	const first = await call("view.resolve", input);
	expect(first.conflicts).toHaveLength(1);
	const c = first.conflicts[0];
	return { ...input, conflicts: [{ zone, owner: c.owner, type: c.type, source: c.source, choice, existing: c.existing, moved: c.moved, merge: c.merge }] };
};
/** The input that drops the zone's rows as the dry run shows them now, as the dialog submits it. */
const dropSeen = async (zone) => {
	const { rows, forward } = (await call("view.resolve", { view: "lan", resolutions: { [zone]: { drop: true } }, dryRun: true })).zones.find((z) => z.zone === zone);
	return { view: "lan", resolutions: { [zone]: { drop: true, rows, forward } } };
};
const both = (view) => [view, [{ address: view === "lan" ? "10.0.10.2" : "10.0.10.1" }, { address: "10.0.10.3" }]];

/** Nothing keeps using "lan" when the next case starts. */
const clear = async () => {
	for (const row of live("rrset").filter((r) => r.view === "lan")) await call("record.remove", { id: row.id });
	for (const zone of live("zone").filter((z) => z.forward?.views?.includes("lan"))) await call("record.set", { name: zone.name, kind: "forward", forward: { ...zone.forward, views: ["office"] } });
};

describe("view.resolve, data changed after the plan was read — inside one action", () => {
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

	for (const [what, gone] of [["move", "lan"], ["merge", "office"], ["overwrite", "office"]]) {
		it(`${what}: a row it updates is deleted after the plan's read — RESOLVE_STALE, nothing written`, async () => {
			const zone = `${what}-gone.example.`;
			await pair(zone);
			if (what === "move") await drop(zone, "www", "office");
			const input = what === "move" ? toOffice(zone) : await chosen(zone, what);
			const out = await interleave(input, planRead, () => drop(zone, "www", gone));
			expect({ is: out.is, after: state(zone) }).toEqual({ is: "RESOLVE_STALE", after: gone === "lan" ? [] : ["lan www 1 10.0.10.2"] });
		});
	}

	it("drop: the run starts over on the new rows and asks again — nothing deleted", async () => {
		const zone = "drop.example.";
		await primary(zone);
		await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
		const out = await interleave(await dropSeen(zone), planRead, () => put(zone, "www", ...both("lan")));
		const after = state(zone);
		expect({ is: out.is, after }).toEqual({ is: "conflicts", after: ["lan www 1 10.0.10.2,10.0.10.3"] });
		const [entry] = out.value.conflicts;
		expect(entry).toMatchObject({ zone, action: "drop", changed: true });
		expect(entry.rows.map((row) => [row.owner, [...row.records].sort()])).toEqual([[`www.${zone}`, ["10.0.10.2", "10.0.10.3"]]]);
	});

	for (const [change, edit, after] of [
		["added", (zone) => put(zone, "mail", "lan", [{ address: "10.0.10.4" }]), ["lan mail 1 10.0.10.4", "lan www 1 10.0.10.2"]],
		["deleted and added again", async (zone) => (await drop(zone, "www", "lan"), await put(zone, "www", "lan", [{ address: "10.0.10.7" }])), ["lan www 1 10.0.10.7"]]
	]) {
		it(`drop: a row ${change} after the review is asked about — nothing deleted`, async () => {
			const zone = `drop-${change.split(" ").length}.example.`;
			await primary(zone);
			await put(zone, "www", "lan", [{ address: "10.0.10.2" }]);
			const input = await dropSeen(zone);
			await edit(zone);
			const out = await outcome(call("view.resolve", input));
			expect({ is: out.is, changed: out.value?.conflicts?.map((c) => c.changed), after: state(zone) }).toEqual({ is: "conflicts", changed: [true], after });
		});
	}

	// A row deleted and added again is at version 1 again: only its id tells it from the one the admin saw.
	for (const [choice, side] of [["merge", "lan"], ["keep", "lan"], ["overwrite", "office"]]) {
		it(`${choice}: a row deleted and added again after the review is asked about — nothing written`, async () => {
			const zone = `again-${choice}.example.`;
			await pair(zone);
			const input = await chosen(zone, choice);
			await drop(zone, "www", side);
			await put(zone, "www", side, [{ address: "10.0.10.7" }]);
			const out = await outcome(call("view.resolve", input));
			expect({ is: out.is, changed: out.value?.conflicts?.map((c) => c.changed), after: state(zone) }).toEqual({
				is: "conflicts",
				changed: [true],
				after: side === "lan" ? ["lan www 1 10.0.10.7", "office www 1 10.0.10.1"] : ["lan www 1 10.0.10.2", "office www 1 10.0.10.7"]
			});
		});
	}

	it("merge: the zone's default TTL changed after the review, so the merged TTL is another one — asked again", async () => {
		const zone = "ttl.example.";
		await primary(zone);
		await put(zone, "www", "office", [{ address: "10.0.10.1" }]);
		expect((await call("record.set", { zone, name: `www.${zone}`, type: A, view: "lan", ttl: 7200, records: [{ address: "10.0.10.2" }] })).status).toBe("applied");
		const input = await chosen(zone, "merge");
		expect((await call("record.set", { name: zone, defaultTtl: 60 })).status).toBe("applied");
		const out = await outcome(call("view.resolve", input));
		expect({ is: out.is, merge: out.value?.conflicts?.map((c) => c.merge), after: state(zone) }).toEqual({ is: "conflicts", merge: [{ ttl: 60 }], after: ["lan www 1 10.0.10.2", "office www 1 10.0.10.1"] });
	});

	it("drop: a forward zone's list changed after the review is asked about — the list stays", async () => {
		const zone = "fwd.example.net.";
		const forward = { to: ["10.0.10.53:5353"], views: ["lan", "guest"] };
		expect((await call("record.set", { name: zone, kind: "forward", forward })).status).toBe("applied");
		const input = await dropSeen(zone);
		expect((await call("record.set", { name: zone, forward: { ...forward, views: ["lan"] } })).status).toBe("applied");
		const out = await outcome(call("view.resolve", input));
		expect({ is: out.is, forward: out.value?.conflicts?.map((c) => c.forward), after: live("zone").find((z) => z.name === zone).forward.views }).toEqual({ is: "conflicts", forward: [{ before: ["lan"], after: [] }], after: ["lan"] });
		const [{ rows, forward: now }] = out.value.conflicts;
		const again = await outcome(call("view.resolve", { ...input, resolutions: { [zone]: { drop: true, rows, forward: now } } }));
		expect({ is: again.is, after: live("zone").find((z) => z.name === zone).forward.views }).toEqual({ is: "resolved", after: [] });
	});

	it("two conflicts, one of them edited: only that one is asked again, and the other choice still counts", async () => {
		const zone = "two.example.";
		await pair(zone);
		await put(zone, "mail", "office", [{ address: "10.0.10.4" }]);
		await put(zone, "mail", "lan", [{ address: "10.0.10.5" }]);
		const input = toOffice(zone);
		const carry = (c) => ({ zone, owner: c.owner, type: c.type, source: c.source, choice: "keep", existing: c.existing, moved: c.moved, merge: c.merge });
		const choices = (await call("view.resolve", input)).conflicts.map(carry);
		expect(choices).toHaveLength(2);
		await put(zone, "www", ...both("lan"));
		const again = await outcome(call("view.resolve", { ...input, conflicts: choices }));
		expect({ is: again.is, asked: again.value?.conflicts?.map((c) => [c.owner, c.changed]) }).toEqual({ is: "conflicts", asked: [[`www.${zone}`, true]] });
		const rest = choices.filter((c) => c.owner !== `www.${zone}`);
		const done = await outcome(call("view.resolve", { ...input, conflicts: [...rest, ...again.value.conflicts.map(carry)] }));
		expect({ is: done.is, after: state(zone) }).toEqual({ is: "resolved", after: ["office mail 1 10.0.10.4", "office www 1 10.0.10.1"] });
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
