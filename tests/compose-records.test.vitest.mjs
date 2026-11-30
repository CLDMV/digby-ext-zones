/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-records.test.vitest.mjs
 *	@Date: 2026-11-29T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The record model's composed suite: the REAL production boot over the REAL store — `composeTestHost`
 * with the structured-store orchestrator composed and its memory backend selected, the `zone`/`rrset` record types
 * declared in the manifest, their validate leaves composed under the shared `records` namespace, and the root leaf's
 * debounce on `data:changed` live. Nothing is stubbed: the leaves run as this package (host standing through `t.api`),
 * a peer's direct write runs as the probe (`t.run`), and the debounced compile fires the way the host scheduler fires
 * any job (`t.scheduler.run` — the harness owns the clock, so the serial's persistence is asserted deterministically,
 * never by waiting on real time).
 *
 * The red proofs the unit suite cannot give live here: a source write from a module that does not own it is refused by
 * the real apply (the probe's `records.apply`, its `by.module` the probe's), and the CNAME exclusivity refuses through
 * the real codec the boot captured. The serial flow is end to end: writes → `data:changed` → the debounce job → the
 * persisted compile → the serial stored on the zone record.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { self } from "@cldmv/rummage/runtime";
import { UUID } from "@cldmv/rummage/uuid";
import { createRequire } from "node:module";
import path from "node:path";

// The store orchestrator, by directory: production composes it from the app's module list (the framework's record
// apply opens the declaring extension's partition), not from this package's dependencies — the harness takes a package
// dir the same way it takes a name.
const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir], store: "memory", app: "digby" });
}, 300_000);
afterAll(() => t?.close());

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const APEX_NS = { zone: "example.", name: "example.", type: 2, records: [{ target: "ns1.example." }] };

describe("the zone/rrset store over the composed host (CLDMV/digby#55)", () => {
	it("creates a zone record through record.set and answers it through list/get", async () => {
		const applied = await t.api.zones.record.set({ name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600 });
		expect(applied.status).toBe("applied");
		expect(applied.record.name).toBe("example.");
		expect(applied.record.id).toBeTruthy();
		expect(applied.record.rowVersion).toBeTruthy();
		const listed = await t.api.zones.list();
		expect(listed.map((z) => z.name)).toEqual(["example."]);
		const got = await t.api.zones.get("EXAMPLE."); // case-insensitive, the DNS way
		expect(got.name).toBe("example.");
		expect(got.rrsets).toEqual([]);
	});

	it("creates and updates rrsets, and get attaches them to the zone", async () => {
		const ns = await t.api.zones.record.set(APEX_NS);
		expect(ns.status).toBe("applied");
		const gw = await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 1, records: [{ address: "10.0.0.1" }] });
		expect(gw.status).toBe("applied");
		// A set to the same natural key UPDATES: no second record, the new rdata in place.
		const again = await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 1, records: [{ address: "10.0.0.2" }] });
		expect(again.record.id).toBe(gw.record.id);
		const got = await t.api.zones.get("example.");
		expect(got.rrsets.map((r) => `${r.name}/${r.type}`).sort()).toEqual(["example./2", "gw.example./1"]);
		expect(got.rrsets.find((r) => r.name === "gw.example.").records).toEqual([{ address: "10.0.0.2" }]);
	});

	it("a peer cannot reach the record leaves — they are the host's surface, not published", async () => {
		const denied = await t.run(() => {
			try {
				void self.zones.record.set({ name: "example.", kind: "primary", soa: SOA });
				return { denied: false };
			} catch (err) {
				return { denied: true, code: err?.code ?? null, message: String(err?.message ?? err) };
			}
		});
		expect(denied.denied).toBe(true);
		expect(`${denied.code} ${denied.message}`).toMatch(/PERMISSION_DENIED/i);
	});

	it("RED — a source write from a module that does not own it is refused BAD_SOURCE by the real apply", async () => {
		const caught = await t.run(async () => {
			try {
				await self.host.records.apply({
					recordType: "rrset",
					op: "create",
					id: UUID.TB().toString(),
					fields: { zone: "example.", name: "box.example.", type: 1, view: null, ttl: null, records: [{ address: "10.0.0.9" }], comment: null, source: "machines" }
				});
				return { refused: false };
			} catch (err) {
				return { refused: true, code: err?.code ?? null, answer: err?.answer === true, message: String(err?.message ?? err) };
			}
		});
		expect(caught.refused).toBe(true);
		expect(caught.code).toBe("BAD_SOURCE");
		expect(caught.answer).toBe(true);
	});

	it("RED — CNAME exclusivity refuses through the real codec, per view", async () => {
		const caught = await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 5, records: ["other.example."] }).catch((err) => err);
		expect(caught.code).toBe("CNAME_COEXISTENCE");
		expect(caught.field).toBe("name");
	});

	it("the write rules answer with the field the rule is about", async () => {
		const caught = await t.api.zones.record.set({ zone: "example.", name: "example.", type: 6, records: [SOA] }).catch((err) => err);
		expect(caught.code).toBe("SOA_ON_RRSET");
		expect(caught.field).toBe("type");
	});

	it("a record's history rides the framework's history leaf, newest first", async () => {
		const got = await t.api.zones.get("example.");
		const gw = got.rrsets.find((r) => r.name === "gw.example.");
		const past = await t.api.zones.record.history(gw.id);
		expect(past.length).toBeGreaterThanOrEqual(2);
		expect(past[0].op).toBe("update");
		expect(past[0].record.records).toEqual([{ address: "10.0.0.2" }]);
		expect(past.at(-1).op).toBe("create");
		for (const entry of past) {
			expect(Number.isFinite(entry.at)).toBe(true);
			expect(entry.record.id).toBe(gw.id);
		}
	});

	it("the debounced compile persists the serial: writes announce their change, the pass runs, and the serial lands on the zone record", async () => {
		// The writes above announced data:changed; the debounce (250 ms) runs the pass. The zone record carried no
		// serial until the first compile wrote one — wait for it, whichever side of the poll the timer is on.
		const serialOf = async () => (await t.api.zones.get("example.")).serial;
		await expect.poll(serialOf, { timeout: 10_000, interval: 25 }).toEqual(expect.any(Number));
		const first = await serialOf();
		// A content change bumps it by one (the date policy's same-day step).
		await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 1, records: [{ address: "10.0.0.3" }] });
		await expect.poll(serialOf, { timeout: 10_000, interval: 25 }).toBe(first + 1);
		// A comment-only write does not: the compile's content fingerprint excludes comments (compiler.mjs).
		await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 1, comment: "the gateway", records: [{ address: "10.0.0.3" }] });
		await new Promise((resolve) => setTimeout(resolve, 500)); // wait out the debounce, then confirm no bump
		expect(await serialOf()).toBe(first + 1);
	});

	it("recompile runs the same pass on demand and reports every zone", async () => {
		const out = await t.api.zones.recompile();
		const entry = out.find((r) => r.zone === "example.");
		expect(entry.ok).toBe(true);
		expect(entry.changed).toBe(false); // the serial already stands
	});

	it("a zone that is not stored answers null — and so does a name that is not one", async () => {
		expect(await t.api.zones.get("missing.example.")).toBeNull();
		expect(await t.api.zones.get("")).toBeNull();
	});

	it("an update by id lands on that record; a malformed write, an unnamed zone and a zone-less rrset are refused", async () => {
		const got = await t.api.zones.get("example.");
		const gw = got.rrsets.find((r) => r.name === "gw.example.");
		const byId = await t.api.zones.record.set({ id: gw.id, type: 1, records: [{ address: "10.0.0.4" }] });
		expect(byId.record.id).toBe(gw.id);
		expect(byId.record.records).toEqual([{ address: "10.0.0.4" }]);
		await expect(t.api.zones.record.set(null)).rejects.toMatchObject({ code: "invalid-request" });
		await expect(t.api.zones.record.set({ kind: "primary", soa: SOA })).rejects.toMatchObject({ code: "invalid-request", field: "name" });
		await expect(t.api.zones.record.set({ zone: "ghost.", name: "a.ghost.", type: 1, records: [{ address: "10.0.0.5" }] })).rejects.toMatchObject({ code: "BAD_OWNER" });
	});

	it("a primary zone created without its soa is refused with the field the rule is about", async () => {
		await expect(t.api.zones.record.set({ name: "nosoa.example.", kind: "primary" })).rejects.toMatchObject({ code: "APEX_SOA_REQUIRED", field: "soa" });
	});

	it("a record remove and a history read name their type and id", async () => {
		await expect(t.api.zones.record.remove({ id: "x", type: "bogus" })).rejects.toMatchObject({ code: "invalid-request", field: "type" });
		await expect(t.api.zones.record.remove({})).rejects.toMatchObject({ code: "invalid-request", field: "id" });
		await expect(t.api.zones.record.history("x", { type: "bogus" })).rejects.toMatchObject({ code: "invalid-request", field: "type" });
		await expect(t.api.zones.record.history()).rejects.toMatchObject({ code: "invalid-request", field: "id" });
	});

	it("a remove tombstones; the record is gone from the zone and the history keeps the delete", async () => {
		const got = await t.api.zones.get("example.");
		const gw = got.rrsets.find((r) => r.name === "gw.example.");
		const removed = await t.api.zones.record.remove({ id: gw.id });
		expect(removed.status).toBe("tombstoned");
		const after = await t.api.zones.get("example.");
		expect(after.rrsets.find((r) => r.name === "gw.example.")).toBeUndefined();
		const past = await t.api.zones.record.history(gw.id);
		expect(past[0].op).toBe("delete");
		expect(past[0].deletedAt).toBeTruthy(); // the tombstone entry carries it (history's entry shape)
	});
});
