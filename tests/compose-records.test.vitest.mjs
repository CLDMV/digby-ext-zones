/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-records.test.vitest.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
 * @fileoverview The record model's composed suite: the REAL production boot over the REAL store — `composeTestHost`
 * with the structured-store orchestrator composed and its memory backend selected, the `zone`/`rrset` record types
 * declared in the manifest, their validate leaves composed under the shared `records` namespace, and the pinned
 * compile jobs live. Nothing is stubbed: the leaves run as this package (host standing through `t.api`), a peer's
 * direct write runs as the probe (`t.run`), and the compile pass is FIRED BY NAME through `t.scheduler.run` — the
 * harness owns the clock, so the serial's persistence is asserted deterministically, never by waiting on real time.
 *
 * The red proofs the unit suite cannot give live here: a source write from a module that does not own it is refused by
 * the real apply (the probe's `records.apply`, its `by.module` the probe's), the CNAME exclusivity refuses through the
 * real codec the boot captured, a signed-in caller's change persists the serial (the pass runs from the pinned job, not
 * under the caller — the r2 review's M1), a manual override is stored BESIDE the sourced row it overrides (the r2
 * review's M2, through the machines owner stand-in), and a peer's case-twin zone is refused by the folded unique key
 * (the r2 review's S1).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { self } from "@cldmv/rummage/runtime";
import { UUID } from "@cldmv/rummage/uuid";
import { createRequire } from "node:module";
import path from "node:path";
import { writeMachinesStandin, removeMachinesStandin } from "./helpers/machines-standin.mjs";

// The store orchestrator, by directory: production composes it from the app's module list (the framework's record
// apply opens the declaring extension's partition), not from this package's dependencies — the harness takes a package
// dir the same way it takes a name.
const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");
const machinesDir = writeMachinesStandin();

/** The compile job the root leaf pinned at activate — the harness fires it by name. */
const CHANGED_JOB = "digby-ext-zones.compile.changed";

/** A signed-in caller, the shape the records apply sees through `t.as(...).run`. */
const ADA = { sub: "p_ada", email: "ada@acme.test", deviceId: "d_ada", isAdmin: true, roles: [] };

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, machinesDir], store: "memory", app: "digby" });
}, 300_000);
afterAll(() => {
	t?.close();
	removeMachinesStandin(machinesDir);
});

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const APEX_NS = { zone: "example.", name: "example.", type: 2, records: [{ target: "ns1.example." }] };

/** Fire the compile pass by name and wait for it. The tick is a real debounce now (the r4 review's M11): a dirty zone
 * compiles once the writes have been quiet for 250 ms, so the fired tick needs a quiet stretch first — the settle below
 * is that quiet, and the deterministic trigger the 250 ms poll serves. */
const compileNow = async () => {
	await new Promise((r) => setTimeout(r, 350));
	return t.scheduler.run(CHANGED_JOB);
};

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
		// The stored form (digby#61): the value-form write landed as the canonical presentation string.
		expect(got.rrsets.find((r) => r.name === "gw.example.").records).toEqual(["10.0.0.2"]);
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

	it("the machines owner stand-in stores its sourced rrset (the rules admit the owner's write), and a manual override is stored BESIDE it (the r2 review's M2)", async () => {
		const machinesRow = await t.api.machines.apply({
			recordType: "rrset",
			op: "create",
			id: UUID.TB().toString(),
			fields: { zone: "example.", name: "override.example.", type: 1, view: null, ttl: null, records: [{ address: "10.0.0.10" }], comment: null, source: "machines" }
		});
		expect(machinesRow.status).toBe("applied");
		// The manual override at the same (zone, name, type, view): a DIFFERENT unique key now — the store holds both.
		const manual = await t.api.zones.record.set({ zone: "example.", name: "override.example.", type: 1, records: [{ address: "10.0.0.11" }] });
		expect(manual.status).toBe("applied");
		expect(manual.record.id).not.toBe(machinesRow.record.id);
		const got = await t.api.zones.get("example.");
		const rows = got.rrsets.filter((r) => r.name === "override.example.");
		expect(rows).toHaveLength(2);
		expect(rows.map((r) => r.source).sort()).toEqual(["machines", "manual"]);
		// Every stored rrset carries the derived folded `owner` beside its key (the r3 review's M7.1) — the field the
		// owner-group reads go by.
		expect(rows.every((r) => r.owner === "example.|override.example.")).toBe(true);
		// And the compiled view serves the override: the compiler drops the sourced entry the manual one shadows.
		const snap = await t.api.zones.compile({ name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600 }, got.rrsets, null, {});
		const served = snap.variants.all.nodes["override.example."].rrsets[1];
		expect(served.records).toEqual([{ address: "10.0.0.11" }]);
		expect(served.source).toBe("manual");
	});

	it("RED — a signed-in client cannot rewrite, flip or tombstone a machines-sourced rrset; the owner still can (the r2 review's M3)", async () => {
		const got = await t.api.zones.get("example.");
		const row = got.rrsets.find((r) => r.name === "override.example." && r.source === "machines");
		const attempt = (mutation) =>
			t.as(ADA).run(async () => {
				try {
					return await self.host.records.client.apply(mutation);
				} catch (e) {
					return { err: String(e?.code ?? e) };
				}
			});
		expect((await attempt({ recordType: "rrset", op: "update", id: row.id, fields: { records: [{ address: "6.6.6.6" }] } })).err).toBe("BAD_SOURCE");
		expect((await attempt({ recordType: "rrset", op: "update", id: row.id, fields: { source: "manual", records: [{ address: "6.6.6.6" }] } })).err).toBe("BAD_SOURCE");
		expect((await attempt({ recordType: "rrset", op: "delete", id: row.id })).err).toBe("BAD_SOURCE");
		// The owner's own write still lands.
		const owner = await t.api.machines.apply({ recordType: "rrset", op: "update", id: row.id, fields: { comment: "the fleet's record" } });
		expect(owner.status).toBe("applied");
	});

	it("RED — a peer's zone that differs only by case is refused by the folded unique key; the compile reads one zone (the r2 review's S1)", async () => {
		const caught = await t.run(async () => {
			try {
				await self.host.records.apply({ recordType: "zone", op: "create", id: UUID.TB().toString(), fields: { name: "EXAMPLE.", kind: "primary", soa: SOA, disabled: false } });
				return { refused: false };
			} catch (e) {
				return { refused: true, code: e?.code ?? String(e), field: e?.field ?? null };
			}
		});
		expect(caught.refused).toBe(true);
		expect(caught.field).toBe("key");
		const listed = await t.api.zones.list();
		expect(listed.filter((z) => z.name.toLowerCase() === "example.")).toHaveLength(1);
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
		expect(past[0].record.records).toEqual(["10.0.0.2"]); // the history holds the stored strings (digby#61)
		expect(past.at(-1).op).toBe("create");
		for (const entry of past) {
			expect(Number.isFinite(entry.at)).toBe(true);
			expect(entry.record.id).toBe(gw.id);
		}
	});

	it("the pinned compile persists the serial: a write marks the state dirty, the fired tick runs the pass, and the serial lands on the zone record", async () => {
		// The writes above announced data:changed and marked the state dirty; the tick (the 250 ms poll behind a real debounce,
		// wait) is fired BY NAME — the harness owns the clock, so this is deterministic.
		await compileNow();
		const serialOf = async () => (await t.api.zones.get("example.")).serial;
		const first = await serialOf();
		expect(first).toEqual(expect.any(Number));
		// A content change bumps it by one (the date policy's same-day step).
		await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 1, records: [{ address: "10.0.0.3" }] });
		await compileNow();
		expect(await serialOf()).toBe(first + 1);
		// A comment-only write does not: the compile's content fingerprint excludes comments (compiler.mjs).
		await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 1, comment: "the gateway", records: [{ address: "10.0.0.3" }] });
		await compileNow();
		expect(await serialOf()).toBe(first + 1);
		// And the fingerprint travelled with the serial: the stored record carries both.
		const zone = await t.api.zones.get("example.");
		expect(typeof zone.fingerprint).toBe("string");
		expect(zone.fingerprint.length).toBeGreaterThan(0);
	});

	it("a signed-in caller's change persists the serial — the r1 K1 probe's green twin: the pass runs from the pinned job, not under the caller (the r2 review's M1)", async () => {
		const serialOf = async () => (await t.api.zones.get("example.")).serial;
		const before = await serialOf();
		// The write the r1 review's K1 probe made: a client rrset create through the framework's client path, by a
		// signed-in caller. The data:changed listener runs under that caller — but it only marks the state dirty; the
		// pass runs from the job pinned at activate (no caller), so its serial write is admitted.
		const w = await t.as(ADA).run(async () => {
			try {
				return await self.host.records.client.apply({ recordType: "rrset", op: "create", id: UUID.TB().toString(), fields: { zone: "example.", name: "callerset.example.", type: 1, records: [{ address: "10.0.0.1" }] } });
			} catch (e) {
				return { err: String(e?.code ?? e?.message ?? e) };
			}
		});
		expect(w.err).toBeUndefined();
		await compileNow();
		expect(await serialOf()).toBe(before + 1);
		// A client can still not write the serial itself: the write reaches the rules (the zone id read OUTSIDE the
		// caller flow — reading it inside made the refusal the GET's PERMISSION_DENIED, not the write's, the r2
		// review's S-new-1) and the server-written rule refuses it SERIAL_SERVER_WRITTEN.
		const zoneId = (await t.api.zones.get("example.")).id;
		const job = await t.as(ADA).run(async () => {
			try {
				return await self.host.records.client.apply({ recordType: "zone", op: "update", id: zoneId, fields: { serial: 1 } });
			} catch (e) {
				return { err: String(e?.code ?? e) };
			}
		});
		expect(job.err).toBe("SERIAL_SERVER_WRITTEN");
	});

	it("recompile runs the same pass on demand and persists a pending change through its own write path", async () => {
		const serialOf = async () => (await t.api.zones.get("example.")).serial;
		const before = await serialOf();
		// A content change the debounce tick has not necessarily run yet: the pass on demand persists the serial itself.
		await t.api.zones.record.set({ zone: "example.", name: "gw.example.", type: 1, records: [{ address: "10.0.0.5" }] });
		const out = await t.api.zones.recompile();
		expect(out.find((r) => r.zone === "example.").ok).toBe(true);
		await compileNow(); // whatever the tick still owed, it owes no more
		expect(await serialOf()).toBe(before + 1);
		// A second pass on demand: nothing left to write.
		const again = await t.api.zones.recompile();
		expect(again.find((r) => r.zone === "example.").changed).toBe(false);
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
		expect(byId.record.records).toEqual(["10.0.0.4"]); // the returned record shows the stored strings (digby#61)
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

	it("a removed zone's orphans: the re-create is refused until the pass sweeps them, and served records do not come back (the r3 review's S-new-3)", async () => {
		await t.api.zones.record.set({ name: "doomed.", kind: "primary", soa: SOA });
		await t.api.zones.record.set({ zone: "doomed.", name: "www.doomed.", type: 1, records: [{ address: "10.0.0.77" }] });
		const doomed = await t.api.zones.get("doomed.");
		await t.api.zones.record.remove({ id: doomed.id, type: "zone" });
		// The record rules refuse the re-create while the orphans live: the pass's removed-zone sweep has not run yet.
		await expect(t.api.zones.record.set({ name: "doomed.", kind: "primary", soa: SOA })).rejects.toMatchObject({ code: "ZONE_HAS_ORPHANS", field: "name" });
		// The fired tick sweeps: the orphans are tombstoned as this package's own server writes, and the zone's
		// snapshot is dropped.
		await compileNow();
		expect(await t.api.zones.get("doomed.")).toBeNull();
		// The re-create is accepted now, and the swept records are not served under the fresh zone.
		const again = await t.api.zones.record.set({ name: "doomed.", kind: "primary", soa: SOA });
		expect(again.status).toBe("applied");
		const rebuilt = await t.api.zones.get("doomed.");
		expect(rebuilt.rrsets).toEqual([]);
	});
	it("RED — an rrset's zone cannot change: the move by id is refused ZONE_IMMUTABLE (the r4 review's M10)", async () => {
		const w = await t.api.zones.record.set({ zone: "example.", name: "ch1.example.", type: 1, records: [{ address: "10.0.0.7" }] });
		expect(w.status).toBe("applied");
		// The move names another zone on the record's own id — the same shape the zone no-rename rule refuses for zones.
		let code = null;
		let field = null;
		try {
			await t.api.zones.record.set({ id: w.record.id, zone: "sub.example.", name: "ch1.example.", type: 1, records: [{ address: "10.0.0.7" }] });
		} catch (err) {
			code = err?.code;
			field = err?.field;
		}
		expect(code).toBe("ZONE_IMMUTABLE");
		expect(field).toBe("zone");
		// To move a record: delete it and create it in the new zone — the delete marks the old zone dirty (its frame's
		// tombstone row names it), the create the new one.
		await t.api.zones.record.remove({ id: w.record.id });
		await t.api.zones.record.set({ name: "sub.example.", kind: "primary", soa: SOA });
		const created = await t.api.zones.record.set({ zone: "sub.example.", name: "gw.sub.example.", type: 1, records: [{ address: "10.0.0.7" }] });
		expect(created.status).toBe("applied");
		await compileNow();
		const sub = await t.api.zones.get("sub.example.");
		expect(sub.rrsets.map((r) => r.name)).toEqual(["gw.sub.example."]);
		const old = await t.api.zones.get("example.");
		expect(old.rrsets.find((r) => r.name === "ch1.example.")).toBeUndefined();
	});
	it("the slice-1 forward zones compile to forwarding snapshots, served as kind forward (the Q4 decision)", async () => {
		await t.api.zones.record.set({ name: "localdomain.", kind: "forward", forward: { to: ["10.0.0.1"] } });
		await t.api.zones.record.set({ name: "tail935f4f.ts.net.", kind: "forward", forward: { to: ["100.100.100.100"] } });
		for (const name of ["localdomain.", "tail935f4f.ts.net."]) {
			const zone = await t.api.zones.get(name);
			expect(zone.kind).toBe("forward");
			const snap = await t.api.zones.compile({ name, kind: "forward", forward: zone.forward }, [], null, {});
			expect(snap.kind).toBe("forward");
			expect(snap.serial).toBeUndefined();
			expect(snap.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		}
		// An rrset into one is refused KIND_HAS_NO_DATA, the answer naming `kind`.
		await expect(t.api.zones.record.set({ zone: "localdomain.", name: "gw.localdomain.", type: 1, records: [{ address: "10.0.0.5" }] })).rejects.toMatchObject({ code: "KIND_HAS_NO_DATA", field: "kind" });
		// The pass persists the forwarding fingerprint and no serial: the stored record carries the digest, no serial.
		await compileNow();
		const stored = await t.api.zones.get("localdomain.");
		expect(stored.serial).toBeUndefined();
		expect(stored.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	});
});

/** A partition answer whose `repository.findBy` rejects ASYNCHRONOUSLY (the store's own await, never a fault's throw)
 * for the matching (type, field) read only — every other read passes through untouched. */
function failFindBy(match, message) {
	const hits = [];
	return {
		hits,
		fault: {
			answer: (part) =>
				new Proxy(part, {
					get(target, key) {
						const v = Reflect.get(target, key, target);
						if (key !== "repository") return typeof v === "function" ? v.bind(target) : v;
						return new Proxy(v, {
							get(rt, rk) {
								const rv = Reflect.get(rt, rk, rt);
								if (rk !== "findBy") return typeof rv === "function" ? rv.bind(rt) : rv;
								return async (type, field, value, opts) => {
									if (match(type, field)) {
										hits.push(`${type}.${field}`);
										await new Promise((r) => setTimeout(r, 1));
										throw Object.assign(new Error(message), { code: "SQLITE_IOERR" });
									}
									return rv.call(rt, type, field, value, opts);
								};
							}
						});
					}
				})
		}
	};
}

describe("a read that fails fails the write (fail closed — the r4 follow-up)", () => {
	it("RED — the rrset leaf's store read failing with a SYNCHRONOUS throw (the fault's throw mode) fails the rrset write with that error; it is never accepted", async () => {
		const remove = t.fault("host.records.find", { throw: "the zone store is unavailable" });
		try {
			const caught = await t.run(async () => {
				try {
					await self.host.records.apply({
						recordType: "rrset",
						op: "create",
						id: UUID.TB().toString(),
						fields: { zone: "example.", name: "failclosed.example.", type: 1, view: null, ttl: null, records: [{ address: "10.0.0.4" }], comment: null, source: "manual" }
					});
					return { applied: true };
				} catch (err) {
					return { applied: false, message: String(err?.message ?? err) };
				}
			});
			expect(caught.applied).toBe(false);
			expect(caught.message).toMatch(/the zone store is unavailable/);
		} finally {
			remove();
		}
		// The fault is gone: the same write applies now — the suite proves the FAULT failed it, not the setup.
		const after = await t.api.zones.record.set({ zone: "example.", name: "failclosed.example.", type: 1, records: [{ address: "10.0.0.4" }] });
		expect(after.status).toBe("applied");
	});

	it("RED — the zone leaf's store read failing with a SYNCHRONOUS throw (the fault's throw mode) fails the zone write with that error; it is never accepted", async () => {
		const remove = t.fault("host.records.find", { throw: "the zone store is unavailable" });
		try {
			const caught = await t.run(async () => {
				try {
					await self.host.records.apply({
						recordType: "zone",
						op: "create",
						id: UUID.TB().toString(),
						fields: { name: "fc-zone.example.", kind: "primary", soa: SOA, disabled: false }
					});
					return { applied: true };
				} catch (err) {
					return { applied: false, message: String(err?.message ?? err) };
				}
			});
			expect(caught.applied).toBe(false);
			expect(caught.message).toMatch(/the zone store is unavailable/);
		} finally {
			remove();
		}
		const after = await t.api.zones.record.set({ name: "fc-zone.example.", kind: "primary", soa: SOA });
		expect(after.status).toBe("applied");
	});

	it("RED — the rrset leaf's store read failing ASYNCHRONOUSLY (the repository's own rejection, never a fault's throw) fails the rrset write with that rejection; it is never accepted", async () => {
		// The genuine shape: the store's own await rejects (SQLITE_IOERR-shaped), not a throw injected at the seam.
		// Only the leaf's owner-group read rejects — the zone read passes through — and the write must fail with the
		// store's rejection, never land.
		const f = failFindBy((type, field) => type === "rrset" && field === "owner", "asyncfailclosed: the store's disk I/O error");
		const remove = t.fault("store.partition", f.fault);
		try {
			const caught = await t.run(async () => {
				try {
					await self.host.records.apply({
						recordType: "rrset",
						op: "create",
						id: UUID.TB().toString(),
						fields: { zone: "example.", name: "asyncfailclosed.example.", type: 1, view: null, ttl: null, records: [{ address: "10.0.0.5" }], comment: null, source: "manual" }
					});
					return { applied: true };
				} catch (err) {
					return { applied: false, code: err?.code ?? null, message: String(err?.message ?? err) };
				}
			});
			expect(caught.applied).toBe(false);
			expect(caught.code).toBe("SQLITE_IOERR");
			expect(caught.message).toMatch(/asyncfailclosed: the store's disk I\/O error/);
			expect(f.hits).toEqual(["rrset.owner"]); // the owner-group read is the one that failed
		} finally {
			remove();
		}
		// The fault is gone: the same write applies now — the suite proves the REJECTION failed it, not the setup.
		const after = await t.api.zones.record.set({ zone: "example.", name: "asyncfailclosed.example.", type: 1, records: [{ address: "10.0.0.5" }] });
		expect(after.status).toBe("applied");
	});

	it("RED — the zone leaf's store read failing ASYNCHRONOUSLY (the repository's own rejection, never a fault's throw) fails the zone write with that rejection; it is never accepted", async () => {
		const f = failFindBy((type, field) => type === "rrset" && field === "zone", "asyncfailclosed-zone: the store's disk I/O error");
		const remove = t.fault("store.partition", f.fault);
		try {
			const caught = await t.run(async () => {
				try {
					await self.host.records.apply({
						recordType: "zone",
						op: "create",
						id: UUID.TB().toString(),
						fields: { name: "async-fc-zone.example.", kind: "primary", soa: SOA, disabled: false }
					});
					return { applied: true };
				} catch (err) {
					return { applied: false, code: err?.code ?? null, message: String(err?.message ?? err) };
				}
			});
			expect(caught.applied).toBe(false);
			expect(caught.code).toBe("SQLITE_IOERR");
			expect(caught.message).toMatch(/asyncfailclosed-zone: the store's disk I\/O error/);
			expect(f.hits).toEqual(["rrset.zone"]); // the zone's rrset read is the one that failed
		} finally {
			remove();
		}
		const after = await t.api.zones.record.set({ name: "async-fc-zone.example.", kind: "primary", soa: SOA });
		expect(after.status).toBe("applied");
	});

	it("a name that does not parse still reads nothing — the parse catch stays a swallow, the lib rules' refusal speaks", async () => {
		// The parse failure the outer catch was written for: the leaf reads nothing and the derived-key derivation
		// refuses with its own answer, exactly as before the fail-closed fix.
		const rrset = await t.api.zones.record.set({ zone: "example.", name: "gw", type: 1, records: [{ address: "10.0.0.8" }] }).catch((err) => err);
		expect(rrset.code).toBe("BAD_OWNER");
		const zone = await t.api.zones.record.set({ name: "example", kind: "primary", soa: SOA }).catch((err) => err);
		expect(zone.code).toBe("BAD_ZONE");
		// Neither record landed (the stored keys are all folded — absolute — names; a relative one is absent).
		const got = await t.api.zones.get("example.");
		expect(got.rrsets.find((r) => r.name === "gw")).toBeUndefined();
		const listed = await t.api.zones.list();
		expect(listed.some((z) => z.key === "example")).toBe(false);
	});
});
