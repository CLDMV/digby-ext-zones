/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/compose-io.test.vitest.mjs
 *	@Date: 2026-11-30T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	@Last modified time: 2026-11-30T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The io round's composed suite (digby#14): the fixtures through the REAL host — the atomic actions on
 * (observe, transactions, effects — the digby app's posture, R11) over the sqlite store, every call through
 * `t.actions.act("zones.import.file" | "zones.export.file" | "zones.check" | "zones.import.parse", [...], ADA)`, a
 * signed-in caller. The round's pins live here: the rollback on refusal (nothing stored), the replace that never
 * touches the sourced or view-tagged rrsets, the serial that is never imported (the first compiled serial is strictly
 * greater than the file's — R4), the VIEW_REQUIRED export, and the R2 size cap (500 rrsets land inside the default
 * action deadline; 501 refuse). The fixtures are synthetic, RFC 2606 names and documentation ranges only.
 */

// The REAL wire for this suite's own parse side (the merge helper below); the composed host captures the real codec
// through activate() for the leaves.
import "./helpers/real-wire.mjs";

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { UUID } from "@cldmv/rummage/uuid";
import { writeMachinesStandin, removeMachinesStandin } from "./helpers/machines-standin.mjs";
import { parseZoneFile } from "../src/lib/reader.mjs";
import { foldKey } from "../src/lib/compiler.mjs";
import { TYPE, formatRdata } from "../src/lib/codec.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
// The SQLITE driver: the atomic actions' transactions are the storage channel's (R11 — the digby app's posture).
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const machinesDir = writeMachinesStandin();

const ADA = { sub: "p_ada", email: "ada@acme.test", deviceId: "d_ada", isAdmin: true, roles: [] };

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir, sqliteDir, machinesDir],
		store: "sqlite",
		app: "digby",
		actions: { observe: true, transactions: true, effects: true }
	});
}, 300_000);
afterAll(() => {
	t?.close();
	removeMachinesStandin(machinesDir);
});

/** One settled act as ADA: `{ ok, value }` or `{ ok: false, code, field, fields, err }` — never a thrown test. */
const settle = (p) =>
	p.then(
		(value) => ({ ok: true, value }),
		(err) => ({ ok: false, err, code: err?.code ?? null, field: err?.field ?? null, fields: err?.fields ?? null })
	);
const act = (leaf, args = []) => settle(t.actions.act(leaf, args, ADA));

/** Wait out the tick's quiet window, fire the changed job, and — when the zone is one the pass should persist a
 * serial for — POLL for the stored serial instead of sleeping a fixed stretch (the r2 review's S-d: the fixed sleep
 * raced the pass under load, and an export before the snapshot lands is NOT_COMPILED). A call without a zone (the
 * refusals whose shape does not depend on the pass — KIND_HAS_NO_DATA, ZONE_DISABLED, and a zone the pass itself
 * refuses) just fires the job. */
const compileNow = async (serialOf) => {
	await new Promise((resolve) => setTimeout(resolve, 350));
	await t.scheduler.run("digby-ext-zones.compile.changed");
	if (!serialOf) return;
	for (let at = 0; at < 100; at++) {
		if (Number.isInteger(await serialOf())) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("the compile pass did not persist a serial in 5 s");
};
const serialOf = (name) => async () => (await t.api.zones.get(name))?.serial;

/** Merge parsed rrsets by folded (name, type): the R3 view of a file — records in file order, the first TTL wins.
 * Records compare through the canonical presentation strings (digby#61): the stored rows ARE the strings, a reparse
 * holds the parsed values the exported text's rdata formats back to. */
const canonical = (type, v) => (typeof v === "string" ? v : formatRdata(type, v));
const merge = (rrsets) => {
	const byKey = new Map();
	for (const r of rrsets) {
		const key = `${foldKey(r.name)}|${r.type}`;
		if (!byKey.has(key)) byKey.set(key, { name: r.name, type: r.type, ttl: r.ttl, comment: r.comment, records: [] });
		byKey.get(key).records.push(...r.records.map((v) => canonical(r.type, v)));
	}
	return [...byKey.values()].sort((a, b) => `${foldKey(a.name)}|${a.type}`.localeCompare(`${foldKey(b.name)}|${b.type}`));
};

/** A master file over $ORIGIN bulk.example.com. carrying `total` rrsets (the apex NS and ns1's A included). */
const bulkZone = (total) =>
	[
		"$ORIGIN bulk.example.com.",
		"$TTL 300",
		"@ SOA ns1.bulk.example.com. hostmaster.bulk.example.com. 1 7200 900 1209600 300",
		"@ NS ns1.bulk.example.com.",
		"ns1 A 192.0.2.1",
		...Array.from({ length: total - 2 }, (_, i) => `bulk${i} A 192.0.2.${(i % 250) + 2}`)
	].join("\n") + "\n";

describe("the io round over the real host (digby#14)", () => {
	it("import.file creates example.com and its rrsets in one action — the plan, the fileSerial, the soa as parsed (R4)", async () => {
		const r = await act("zones.import.file", [fixture("example.com.zone"), { name: "example.com.", views: ["office"] }]);
		expect(r.ok).toBe(true);
		expect(r.value.zone).toBe("example.com.");
		expect(r.value.mode).toBe("create");
		expect(r.value.dryRun).toBe(false);
		expect(r.value.fileSerial).toBe(2026010101);
		expect(r.value.warnings).toEqual([]);
		expect(r.value.plan).toEqual({ zone: "create", create: 37, update: 0, remove: 0, unchanged: 0, sourced: 0 });
		const got = await t.api.zones.get("example.com.");
		expect(got.soa).toEqual({ mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 2026010101, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 });
		expect(got.serial).toBeUndefined(); // the zone record's serial is server-written — the file's serial is NOT imported (the pin)
		expect(got.rrsets).toHaveLength(37);
	}, 60_000);

	it("the first compiled serial is strictly greater than the file's, across the migration (R4)", async () => {
		await compileNow(serialOf("example.com."));
		const got = await t.api.zones.get("example.com.");
		expect(Number.isInteger(got.serial)).toBe(true);
		expect(got.serial).toBeGreaterThan(2026010101);
	});

	it("compile, export.file, reparse — the round trip is the merged set, rrset for rrset (serial aside)", async () => {
		const text = await act("zones.export.file", ["example.com."]);
		expect(text.ok, text.ok ? "" : JSON.stringify({ code: text.code, field: text.field, message: text.err?.message })).toBe(true);
		expect(text.value).toMatch(/^\$ORIGIN example\.com\.\n/);
		const reparsed = parseZoneFile(text.value);
		const before = merge((await t.api.zones.get("example.com.")).rrsets);
		const after = merge(reparsed.rrsets);
		expect(after).toEqual(before);
		// Serial aside: the export inlines the compiled serial, which reparses to the zone's compiled serial — not the file's.
		expect(reparsed.zone.soa.serial).toBe((await t.api.zones.get("example.com.")).serial);
		expect(reparsed.zone.defaultTtl).toBe(3600);
	});

	it("the empty zone imports and compiles", async () => {
		const r = await act("zones.import.file", [fixture("empty.example.net.zone")]);
		expect(r.ok).toBe(true);
		expect(r.value.plan).toEqual({ zone: "create", create: 1, update: 0, remove: 0, unchanged: 0, sourced: 0 });
		await compileNow(serialOf("empty.example.net."));
		const text = await act("zones.export.file", ["empty.example.net."]);
		expect(text.ok).toBe(true);
		expect(text.value).toMatch(/NS ns1\.empty\.example\.net\./);
	});

	it("the reverse zone: replace-before-create refuses ZONE_NOT_FOUND, then the snapshot serves the PTRs", async () => {
		const missing = await act("zones.import.file", [fixture("2.0.192.in-addr.arpa.zone"), { mode: "replace" }]);
		expect(missing.ok).toBe(false);
		expect(missing.code).toBe("ZONE_NOT_FOUND");
		const r = await act("zones.import.file", [fixture("2.0.192.in-addr.arpa.zone")]);
		expect(r.ok).toBe(true);
		await compileNow(serialOf("2.0.192.in-addr.arpa."));
		const text = await act("zones.export.file", ["2.0.192.in-addr.arpa."]);
		expect(text.ok).toBe(true);
		expect(text.value).toContain("20 PTR www.example.com.");
		expect(text.value).toContain("25 PTR mail.example.com.");
	});

	it("a broken file is refused whole and nothing is stored (the rollback pin)", async () => {
		const r = await act("zones.import.file", [fixture("broken.example.org.zone")]);
		expect(r.ok).toBe(false);
		expect(r.code).toBe("IMPORT_REFUSED");
		expect(r.fields).toEqual({ owner: "www.broken.example.org.", type: String(TYPE.CNAME), line: "9", rule: "CNAME_COEXISTENCE" });
		expect(await t.api.zones.get("broken.example.org.")).toBeNull();
	});

	it("dryRun returns the plan and the errors without writing", async () => {
		const r = await act("zones.import.file", [fixture("broken.example.org.zone"), { dryRun: true }]);
		expect(r.ok).toBe(true);
		expect(r.value.dryRun).toBe(true);
		expect(r.value.plan).toEqual({ zone: "create", create: 6, update: 0, remove: 0, unchanged: 0, sourced: 0 });
		expect(r.value.check.errors).toHaveLength(1);
		expect(r.value.check.errors[0]).toMatchObject({ code: "CNAME_COEXISTENCE", owner: "www.broken.example.org.", type: TYPE.CNAME });
		expect(r.value.check.warnings).toEqual([]); // the warnings wait for the errors (R9)
		expect(await t.api.zones.get("broken.example.org.")).toBeNull();
	});

	it("the corrected copy checks clean and warns W1 and W2 (digby#14's broken.example.org row)", async () => {
		const r = await act("zones.import.file", [fixture("broken.example.org.fixed.zone"), { dryRun: true }]);
		expect(r.ok).toBe(true);
		expect(r.value.check.errors).toEqual([]);
		const codes = r.value.check.warnings.map((w) => w.code);
		expect(codes).toContain("DANGLING_TARGET");
		expect(codes).toContain("TARGET_IS_ALIAS");
	});

	it("replace: the plan counts are exact, and the sourced and view-tagged rrsets are untouched (the pin)", async () => {
		// The machines rrset, written by the machines stand-in — the source's owner (the plan's §6.11).
		const machines = await t.api.machines.apply({
			recordType: "rrset",
			op: "create",
			id: UUID.TB().toString(),
			fields: { zone: "example.com.", name: "dyn.example.com.", type: TYPE.A, view: null, ttl: 300, records: [{ address: "192.0.2.50" }], comment: null, source: "machines" }
		});
		expect(machines.status).toBe("applied");
		// The view-tagged rrset: the stored zone carries views ["office"], so the tag is legal.
		const tagged = await t.api.zones.record.set({ zone: "example.com.", name: "office-only.example.com.", type: TYPE.A, view: "office", records: [{ address: "192.0.2.70" }] });
		expect(tagged.status).toBe("applied");

		const before = await t.api.zones.get("example.com.");
		const dynBefore = before.rrsets.find((x) => x.name === "dyn.example.com.");
		const officeBefore = before.rrsets.find((x) => x.name === "office-only.example.com.");
		const ns1Before = before.rrsets.find((x) => x.name === "ns1.example.com.");

		const r = await act("zones.import.file", [fixture("example.com.replace.zone"), { mode: "replace" }]);
		expect(r.ok, r.ok ? "" : JSON.stringify({ code: r.code, field: r.field, fields: r.fields, message: r.err?.message })).toBe(true);
		expect(r.value.plan).toEqual({ zone: "noop", create: 2, update: 3, remove: 2, unchanged: 32, sourced: 1 });

		const got = await t.api.zones.get("example.com.");
		// The sourced rrset is untouched and no manual override was created for it (R5).
		const dyn = got.rrsets.filter((x) => x.name === "dyn.example.com.");
		expect(dyn).toHaveLength(1);
		expect(dyn[0].source).toBe("machines");
		expect(dyn[0].records).toEqual(["192.0.2.50"]); // the stored form is the canonical string (digby#61)
		expect(dyn[0].rowVersion).toBe(dynBefore.rowVersion);
		// The view-tagged rrset is untouched.
		const office = got.rrsets.filter((x) => x.name === "office-only.example.com.");
		expect(office).toHaveLength(1);
		expect(office[0].view).toBe("office");
		expect(office[0].rowVersion).toBe(officeBefore.rowVersion);
		// The touched rows carry the file's values; the removed ones are gone.
		expect(got.rrsets.find((x) => x.name === "www.example.com." && x.type === TYPE.A).records).toEqual(["192.0.2.120"]); // the stored form (digby#61)
		expect(got.rrsets.find((x) => x.name === "host1.example.com.")).toBeUndefined();
		expect(got.rrsets.find((x) => x.name === "host2.example.com.")).toBeUndefined();
		expect(got.rrsets.find((x) => x.name === "host9.example.com.")).toBeTruthy();
		// History: one change per touched rrset, none per untouched one.
		expect(await t.api.zones.record.history(got.rrsets.find((x) => x.name === "www.example.com." && x.type === TYPE.A).id)).toHaveLength(2);
		expect(await t.api.zones.record.history(ns1Before.id)).toHaveLength(1);
		expect(await t.api.zones.record.history(dyn[0].id)).toHaveLength(1);
	}, 60_000);

	it("the check leaf: the replaced zone checks clean, and a missing zone answers null", async () => {
		const clean = await act("zones.check", ["example.com."]);
		expect(clean.ok).toBe(true);
		expect(clean.value).toEqual({ zone: "example.com.", ok: true, errors: [], warnings: [] });
		expect(await act("zones.check", ["ghost.example."])).toEqual({ ok: true, value: null });
	});

	it("export.file refuses VIEW_REQUIRED on a multi-view zone without one (the pin), and takes the view when given", async () => {
		const made = await act("zones.import.file", [fixture("100.51.198.in-addr.arpa.zone"), { views: ["lan", "wan"] }]);
		expect(made.ok).toBe(true);
		await compileNow(serialOf("100.51.198.in-addr.arpa."));
		const refused = await act("zones.export.file", ["100.51.198.in-addr.arpa."]);
		expect(refused.ok).toBe(false);
		expect(refused.code).toBe("VIEW_REQUIRED");
		expect(refused.field).toBe("view");
		const lan = await act("zones.export.file", ["100.51.198.in-addr.arpa.", { view: "lan" }]);
		expect(lan.ok).toBe(true);
		expect(lan.value).toContain("1 PTR www.example.net.");
	});

	it("a zone whose views include a literal \"all\" still refuses VIEW_REQUIRED without one (M1)", async () => {
		const text = [
			"$ORIGIN allviews.example.com.",
			"$TTL 300",
			"@ SOA ns1.allviews.example.com. hostmaster.allviews.example.com. 1 7200 900 1209600 300",
			"@ NS ns1.allviews.example.com.",
			"ns1 A 192.0.2.1"
		].join("\n") + "\n";
		const made = await act("zones.import.file", [text, { views: ["all", "wan"] }]);
		expect(made.ok).toBe(true);
		await compileNow(serialOf("allviews.example.com."));
		const refused = await act("zones.export.file", ["allviews.example.com."]);
		expect(refused.ok, refused.ok ? "" : JSON.stringify({ code: refused.code, message: refused.err?.message })).toBe(false);
		expect(refused.code).toBe("VIEW_REQUIRED");
		expect(refused.field).toBe("view");
	});

	it("the size cap: 500 rrsets land inside the default action deadline; 501 refuse IMPORT_TOO_LARGE (R2)", async () => {
		const t0 = Date.now();
		const r = await act("zones.import.file", [bulkZone(500), { name: "bulk.example.com." }]);
		const ms = Date.now() - t0;
		// The default action deadline (rummage's actions.deadlineMs) is 15 s; the import is one action, so landing at
		// all proves it stayed inside. The number is reported in the handback.
		console.info(`[compose-io] the 500-rrset import took ${ms} ms (deadline 15000)`);
		expect(r.ok, `the 500-rrset import took ${ms} ms`).toBe(true);
		expect(ms).toBeLessThan(15_000);
		const refused = await act("zones.import.file", [bulkZone(501), { name: "bulk.example.com." }]);
		expect(refused.ok).toBe(false);
		expect(refused.code).toBe("IMPORT_TOO_LARGE");
		expect(refused.field).toBe("text");
		expect(await t.api.zones.get("bulk.example.com.")).not.toBeNull(); // the 500 landed before it
	}, 120_000);

	it("the export refusals: a forward zone is KIND_HAS_NO_DATA, a disabled one ZONE_DISABLED", async () => {
		const fwd = await t.api.zones.record.set({ name: "fwd.example.com.", kind: "forward", forward: { to: ["192.0.2.253"] } });
		expect(fwd.status).toBe("applied");
		const off = await t.api.zones.record.set({ name: "off.example.com.", kind: "primary", soa: { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600, disabled: true });
		expect(off.status).toBe("applied");
		await compileNow();
		const fwdExport = await act("zones.export.file", ["fwd.example.com."]);
		expect(fwdExport.ok).toBe(false);
		expect(fwdExport.code).toBe("KIND_HAS_NO_DATA");
		const offExport = await act("zones.export.file", ["off.example.com."]);
		expect(offExport.ok).toBe(false);
		expect(offExport.code).toBe("ZONE_DISABLED");
		expect(offExport.field).toBe("disabled");
	});

	it("NOT_COMPILED points at recompile — a zone the pass could not compile has no snapshot", async () => {
		// record.set builds record by record (the preview relaxes the completeness rules), so a zone with no apex NS
		// can be stored; the pass refuses it APEX_NS_REQUIRED and no snapshot is recorded.
		const pending = await t.api.zones.record.set({ name: "pending.example.com.", kind: "primary", soa: { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600 });
		expect(pending.status).toBe("applied");
		await compileNow();
		const r = await act("zones.export.file", ["pending.example.com."]);
		expect(r.ok).toBe(false);
		expect(r.code).toBe("NOT_COMPILED");
		expect(r.field).toBe("name");
		expect(r.err.message).toMatch(/recompile/);
	});
});
