/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-actions.test.vitest.mjs
 *	@Date: 2026-11-29T21:23:37-08:00 (1796016217)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:50-08:00 (1797808190)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The record model's write path with the ATOMIC ACTIONS on (`actions: { transactions, effects, queue }`,
 * rummage docs/testing.md "The data client") — the suite the r2 review's S4 asked for and the r1 suites never ran: the
 * batch is all-or-none inside its one action (a refusal mid-batch rolls the whole batch back), and two writes fired
 * against the same name at once on one device are SERIALIZED by its queue, in the order it made them (the second one's
 * validate sees the first one's committed row, so a concurrent CNAME and A cannot both pass), and a client device's write
 * through the real data facade (`t.data`) reverts with its field when the rules refuse it — never parked.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { UUID } from "@cldmv/rummage/uuid";
import { createRequire } from "node:module";
import path from "node:path";
import { writeMachinesStandin, removeMachinesStandin } from "./helpers/machines-standin.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
// The SQLITE driver: the atomic actions' transactions are the storage channel's — the in-memory reference backend
// keeps none, and docs/testing.md's own data-client example composes the sqlite driver for exactly this.
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const machinesDir = writeMachinesStandin();

const ANN = { sub: "p_ada", email: "ada@acme.test", deviceId: "d_ada", isAdmin: true, roles: [] };

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir, sqliteDir, machinesDir],
		store: "sqlite",
		app: "digby",
		actions: { transactions: true, effects: true, queue: true }
	});
	// The zone every write below lands in.
	await t.api.zones.record.set({ name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600 });
	await t.api.zones.record.set({ zone: "example.", name: "example.", type: 2, records: [{ target: "ns1.example." }] });
}, 300_000);
afterAll(() => {
	t?.close();
	removeMachinesStandin(machinesDir);
});

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const uuid = () => UUID.TB().toString();

/** A command-bus invoke, settled: `{ ok, value }` or `{ ok: false, code, ... }` — never a thrown test. */
const settle = (p) =>
	p.then(
		(value) => ({ ok: true, value }),
		(err) => ({ ok: false, err, code: err?.code ?? null, field: err?.field ?? null })
	);

/** One client write through the real command bus, as the signed-in identity — the records.apply command. */
const applyAs = (who, mutation) => settle(t.as(who).invoke("records.apply", { opId: uuid(), ...mutation }));

const A = { type: 1, records: [{ address: "10.0.0.2" }] };
const CNAME = { type: 5, records: ["y.example."] };

/** Two new records for one name, made at once on one device through its real data client: the rows stored and the codes of the refused. */
async function atOnce(name, first, second) {
	const before = t.storage.raw.prepare("select coalesce(max(rowid), 0) as last from host__actions").get().last;
	const c = await t.data({ identity: ANN });
	const rrsets = c.data.records("rrset");
	await Promise.all([rrsets.create({ zone: "example.", name, ...first }), rrsets.create({ zone: "example.", name, ...second })]);
	await expect.poll(() => c.outbox(), { timeout: 10_000, interval: 50 }).toEqual([]);
	await t.actions.journal.rejectionsWritten();
	const refused = t.storage.raw.prepare("select errors from host__actions where state = 'rejected' and rowid > ? order by rowid").all(before);
	const rows = (await t.api.zones.get("example.")).rrsets.filter((x) => x.name === name);
	return { rows, refused: refused.map((x) => JSON.parse(x.errors)[0].code) };
}

describe("the record store under the atomic actions (the r2 review's S4)", () => {
	it("a batch is all-or-none: the refused item rolls the whole batch back", async () => {
		const r = await applyAs(ANN, {
			recordType: "rrset",
			op: "batch",
			items: [
				{ op: "create", id: uuid(), fields: { zone: "example.", name: "batch.example.", type: 1, records: [{ address: "10.0.0.1" }] } },
				{ op: "create", id: uuid(), fields: { zone: "example.", name: "batch.example.", type: 5, records: ["x.example."] } }
			]
		});
		expect(r.ok).toBe(false);
		expect(r.code).toBe("CNAME_COEXISTENCE");
		// All or none: the A the batch carried first is gone with the refusal.
		const got = await t.api.zones.get("example.");
		expect(got.rrsets.filter((x) => x.name === "batch.example.")).toEqual([]);
	});

	it("two writes a device makes at once are SERIALIZED in the order it made them: the second sees the first's committed row and is refused", async () => {
		// Both leave before either settles, through the device's own queue, which sends them one after another: the CNAME's
		// validate reads the A the first action committed.
		const { rows, refused } = await atOnce("race.example.", A, CNAME);
		expect(refused).toEqual(["CNAME_COEXISTENCE"]);
		expect(rows).toHaveLength(1);
		expect(rows[0].type).toBe(1);
	});

	it("the other way round the CNAME is stored and the A is refused", async () => {
		const { rows, refused } = await atOnce("race-back.example.", CNAME, A);
		expect(refused).toEqual(["CNAME_COEXISTENCE"]);
		expect(rows).toHaveLength(1);
		expect(rows[0].type).toBe(5);
	});

	it("a client device's write through the real data facade lands — and a refused one reverts with its field, never parked", async () => {
		const c = await t.data({ identity: ANN });
		const rrsets = c.data.records("rrset");
		const made = await rrsets.create({ zone: "example.", name: "facade.example.", type: 1, records: [{ address: "10.0.0.3" }] });
		expect(made.id).toBeTruthy();
		// The refused write: a negative ttl. The row is put back and flagged with the reason and the field — the
		// queue does not park it (rummage docs/testing.md, "The data client").
		await rrsets.update(made.id, { ttl: -5 });
		await expect.poll(async () => (await c.data.query("rrset")).find((x) => x.id === made.id)?.$action?.state, { timeout: 10_000, interval: 50 }).toBe("reverted");
		const row = (await c.data.query("rrset")).find((x) => x.id === made.id);
		expect(row.$action.field).toBe("ttl");
		// The stored form (digby#61): the value-form write landed as the canonical presentation string. KNOWN GAP
		// (CLDMV/rummage#1204, referenced only): the client data facade's query echoes the WRITING SESSION's own
		// form — the value form it sent — while the STORED row holds the normalized strings; the store's truth reads
		// through the host's get. Nothing in the app reads rrset records through the facade today; this pin labels
		// the divergence until the facade carries validate-normalized fields back to the writing session.
		expect(row.records).toEqual([{ address: "10.0.0.3" }]);
		const storedRow = (await t.api.zones.get("example.")).rrsets.find((x) => x.id === made.id);
		expect(storedRow.records).toEqual(["10.0.0.3"]);
		// And exactly one row for the name reached the store — the refused update wrote nothing.
		const stored = await t.api.zones.get("example.");
		expect(stored.rrsets.filter((x) => x.name === "facade.example.")).toHaveLength(1);
	});
});
