/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/io-import.test.vitest.mjs
 *	@Date: 2026-11-30T08:42:36-08:00 (1796056956)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:52-08:00 (1797808192)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The import lib (`src/lib/import.mjs`) at the unit, over the REAL wire, against a fake store: the R3
 * merge (records concatenate in file order, the first TTL wins, a differing TTL warns TTL_MERGED), the R2 cap, the
 * modes (create refuses ZONE_EXISTS, replace refuses ZONE_NOT_FOUND), the name option's folded match, the R6 diff
 * (removes, then updates, then creates; an update names only ttl/records/comment; records compared canonically; the
 * sourced skip counted in the plan), the zone field diff (soa compared WITHOUT its serial — R4), the R1 pre-check
 * (checkZone before any write; any error refuses IMPORT_REFUSED and nothing is applied), dryRun (the plan and the
 * check, no writes), the post-apply status assertion and the answer wrap — and the round trip through the exporter.
 * Pure over injected deps, no host; the composed suite proves the real store end to end.
 */

// The REAL wire, captured before anything else evaluates — this suite's stand-in only (see tests/helpers/real-wire.mjs).
import "../helpers/real-wire.mjs";

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { answer } from "@cldmv/rummage/answer";
import { importZoneFile } from "../../src/lib/import.mjs";
import { exportZone } from "../../src/lib/export.mjs";
import { parseZoneFile } from "../../src/lib/reader.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import { zoneValueOf } from "../../src/lib/records.mjs";
import { TYPE, formatRdata } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

const fixture = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");

const BASE = fixture("example.com.zone");

/** A master file over $ORIGIN bulk.example.com. carrying `count` rrsets besides the apex NS and ns1's A. */
const bulkFile = (count) =>
	[
		"$ORIGIN bulk.example.com.",
		"$TTL 300",
		"@ SOA ns1.bulk.example.com. hostmaster.bulk.example.com. 1 7200 900 1209600 300",
		"@ NS ns1.bulk.example.com.",
		"ns1 A 192.0.2.1",
		...Array.from({ length: count }, (_, i) => `bulk${i} A 192.0.2.${(i % 250) + 2}`)
	].join("\n") + "\n";

/**
 * A fake store the lib runs against: real create/update/delete semantics over plain lists, every apply recorded.
 * Rows keep `id`/`rowVersion` the way the store's do, so a replace's `ifRevision` and the diff's reads are honest.
 */
function fakeStore() {
	const zones = [];
	const rrsets = [];
	const applied = [];
	const applyOne = async (m) => {
		const list = m.recordType === "zone" ? zones : rrsets;
		if (m.op === "create") {
			const row = { id: m.id, rowVersion: 1, ...m.fields };
			list.push(row);
			return { status: "applied", record: row };
		}
		if (m.op === "update") {
			const row = list.find((r) => r.id === m.id);
			Object.assign(row, m.fields);
			row.rowVersion += 1;
			return { status: "applied", record: row };
		}
		if (m.op === "delete") {
			const at = list.findIndex((r) => r.id === m.id);
			list.splice(at, 1);
			return { status: "tombstoned", record: null };
		}
		throw new Error(`fakeStore: unknown op ${m.op}`);
	};
	return {
		zones,
		rrsets,
		applied,
		zoneOf: async (name) => zones.find((z) => foldKey(z.name) === foldKey(name)) ?? null,
		rrsetsOf: async (name) => rrsets.filter((r) => foldKey(r.zone) === foldKey(name)),
		apply: async (mutation) => {
			applied.push(mutation);
			if (mutation.op !== "batch") return applyOne(mutation);
			const results = [];
			for (const item of mutation.items) results.push(await applyOne({ ...item, recordType: mutation.recordType }));
			return { status: "applied", results };
		}
	};
}

/** The ZoneError an awaited import raises (failing the test when nothing, or something else, is thrown). */
const zoneErrorOf = async (p) => {
	let out;
	try {
		await p;
	} catch (e) {
		out = e;
	}
	expect(out, "expected a ZoneError").toBeInstanceOf(ZoneError);
	return out;
};

describe("the merge (R3)", () => {
	it("merges the reader's rrsets by folded (name, type): records concatenate in file order, the first TTL wins", async () => {
		const text = [
			"$ORIGIN m.example.com.",
			"$TTL 3600",
			"@ SOA ns1.m.example.com. hostmaster.m.example.com. 1 7200 900 1209600 3600",
			"@ NS ns1.m.example.com.",
			"ns1 A 192.0.2.1",
			"www 300 A 192.0.2.10",
			"other A 192.0.2.2",
			"www 600 A 192.0.2.11"
		].join("\n") + "\n";
		const store = fakeStore();
		const out = await importZoneFile(text, {}, store);
		// The two www records are one rrset: four rrsets stored, the www one carrying both records at the first TTL.
		expect(out.plan).toEqual({ zone: "create", create: 4, update: 0, remove: 0, unchanged: 0, sourced: 0 });
		const www = store.rrsets.find((r) => r.name === "www.m.example.com.");
		expect(www.ttl).toBe(300);
		// The stored form (digby#61): the records the store holds are the canonical presentation strings.
		expect(www.records).toEqual(["192.0.2.10", "192.0.2.11"]);
	});

	it("a differing TTL inside one merged rrset warns TTL_MERGED with the owner, the type and the group's first line", async () => {
		const text = [
			"$ORIGIN m.example.com.",
			"$TTL 3600",
			"@ SOA ns1.m.example.com. hostmaster.m.example.com. 1 7200 900 1209600 3600",
			"@ NS ns1.m.example.com.",
			"www 300 A 192.0.2.10",
			"other A 192.0.2.2",
			"www 600 A 192.0.2.11"
		].join("\n") + "\n";
		const out = await importZoneFile(text, {}, fakeStore());
		expect(out.warnings).toHaveLength(1);
		expect(out.warnings[0]).toMatchObject({ code: "TTL_MERGED", owner: "www.m.example.com.", type: TYPE.A, line: 5 });
	});
});

describe("the cap (R2)", () => {
	it("501 merged rrsets refuse IMPORT_TOO_LARGE on the text field, before any write", async () => {
		const store = fakeStore();
		const err = await zoneErrorOf(importZoneFile(bulkFile(499), {}, store));
		expect(err.code).toBe(ZoneErrorCode.IMPORT_TOO_LARGE);
		expect(err.field).toBe("text");
		expect(err.message).toMatch(/digby#58/);
		expect(store.applied).toEqual([]);
	});

	it("500 merged rrsets pass the cap", async () => {
		const store = fakeStore();
		const out = await importZoneFile(bulkFile(498), {}, store);
		expect(out.plan.create).toBe(500);
	});
});

describe("the modes", () => {
	it("create writes the zone first, then the rrsets in batches of at most 200 (R1, R6)", async () => {
		const store = fakeStore();
		const out = await importZoneFile(bulkFile(248), {}, store); // 250 rrsets with the apex NS and ns1's A
		expect(out.mode).toBe("create");
		expect(store.applied).toHaveLength(3);
		const [zoneWrite, first, second] = store.applied;
		expect(zoneWrite.recordType).toBe("zone");
		expect(zoneWrite.op).toBe("create");
		expect(zoneWrite.fields).toMatchObject({ name: "bulk.example.com.", kind: "primary", defaultTtl: 300 });
		expect(zoneWrite.fields.views).toBeUndefined();
		expect(zoneWrite.fields.soa.serial).toBe(1); // R4: the soa is stored exactly as parsed, serial included
		expect(zoneWrite.fields.serial).toBeUndefined(); // the zone record's serial is server-written; the file's is not imported
		expect(first.recordType).toBe("rrset");
		expect(first.op).toBe("batch");
		expect(first.items).toHaveLength(200);
		expect(second.items).toHaveLength(50);
		expect(first.items[0].op).toBe("create");
		expect(first.items[0].fields).toMatchObject({ zone: "bulk.example.com.", view: null, ttl: 300, source: "manual" });
		expect(new Set(first.items.map((i) => i.id)).size).toBe(200);
	});

	it("a create of a stored zone refuses ZONE_EXISTS", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		const err = await zoneErrorOf(importZoneFile(BASE, {}, store));
		expect(err.code).toBe(ZoneErrorCode.ZONE_EXISTS);
		expect(err.field).toBe("name");
	});

	it("a replace of an unstored zone refuses ZONE_NOT_FOUND", async () => {
		const store = fakeStore();
		const err = await zoneErrorOf(importZoneFile(BASE, { mode: "replace" }, store));
		expect(err.code).toBe(ZoneErrorCode.ZONE_NOT_FOUND);
		expect(err.field).toBe("name");
	});

	it("a name option that does not fold to the file's origin refuses IMPORT_NAME_MISMATCH (field name)", async () => {
		const store = fakeStore();
		const err = await zoneErrorOf(importZoneFile(BASE, { name: "other.example.com." }, store));
		expect(err.code).toBe(ZoneErrorCode.IMPORT_NAME_MISMATCH);
		expect(err.field).toBe("name");
		expect(store.applied).toEqual([]);
	});

	it("the name option matches case-insensitively — the folded forms decide", async () => {
		const store = fakeStore();
		const out = await importZoneFile(BASE, { name: "EXAMPLE.COM." }, store);
		expect(out.zone).toBe("example.com.");
	});
});

describe("the replace diff (R6)", () => {
	/** The base import, then one replace whose file changes www's A, adds host9, and drops host1. */
	async function replaceFixture() {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		const before = store.rrsets.map((r) => r.name);
		const text = [
			"$ORIGIN example.com.",
			"$TTL 3600",
			"@ SOA ns1.example.com. hostmaster.example.com. 2026010101 7200 900 1209600 3600",
			"@ NS ns1.example.com.",
			"@ NS ns2.example.com.",
			"ns1 A 192.0.2.10",
			"www A 192.0.2.120",
			"host9 A 192.0.2.90",
			"mail A 192.0.2.25"
		].join("\n") + "\n";
		const out = await importZoneFile(text, { mode: "replace" }, store);
		return { store, out, before };
	}

	it("removes, then updates, then creates; an update names only ttl, records and comment; removes carry nothing", async () => {
		const { store, out } = await replaceFixture();
		expect(out.plan).toEqual({ zone: "noop", create: 1, update: 1, remove: 33, unchanged: 3, sourced: 0 });
		expect(store.applied).toHaveLength(3); // the base's two, then ONE batch
		const batch = store.applied[2];
		expect(batch.recordType).toBe("rrset");
		expect(batch.op).toBe("batch");
		const ops = batch.items.map((i) => i.op);
		expect(ops.filter((op) => op === "delete")).toHaveLength(33); // removes first (R6)
		expect(ops[33]).toBe("update"); // then the update
		expect(ops[34]).toBe("create"); // then the create
		const host1Id = store.applied[1].items.find((i) => i.fields.name === "host1.example.com.").id;
		expect(batch.items.find((i) => i.op === "delete" && i.id === host1Id)).toEqual({ op: "delete", id: host1Id });
		const wwwRow = store.rrsets.find((r) => r.name === "www.example.com.");
		const update = batch.items[33];
		// The update named only the three fields — the row's zone, name, type, view and source stand.
		// An update writes the canonical presentation strings (digby#61).
		expect(update.fields).toEqual({ ttl: 3600, records: ["192.0.2.120"], comment: null });
		expect(update.id).toBe(wwwRow.id);
		expect(update.ifRevision).toBe(1);
		// The replace landed: the store's www carries the file's value, host1 is gone, host9 exists.
		expect(wwwRow.records).toEqual(["192.0.2.120"]);
		expect(store.rrsets.find((r) => r.name === "host1.example.com.")).toBeUndefined();
		expect(store.rrsets.find((r) => r.name === "host9.example.com.")).toBeTruthy();
	});

	it("records compare canonically — equal records are unchanged whatever their order, and the plan counts exactly", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		// Two A records at multi, reordered: canonically equal, so the replace writes nothing for them.
		await store.apply({
			recordType: "rrset", op: "batch",
			items: [
				{ op: "create", id: "m1", fields: { zone: "example.com.", name: "multi.example.com.", type: TYPE.A, view: null, ttl: 300, records: ["192.0.2.71", "192.0.2.72"], comment: null, source: "manual" } }
			]
		});
		const text = [
			"$ORIGIN example.com.",
			"$TTL 3600",
			"@ SOA ns1.example.com. hostmaster.example.com. 2026010101 7200 900 1209600 3600",
			"@ NS ns1.example.com.",
			"@ NS ns2.example.com.",
			"multi 300 A 192.0.2.72",
			"multi 300 A 192.0.2.71"
		].join("\n") + "\n";
		const out = await importZoneFile(text, { mode: "replace" }, store);
		expect(out.plan).toEqual({ zone: "noop", create: 0, update: 0, remove: 36, unchanged: 2, sourced: 0 });
		// The multi row is untouched: no update was written for it.
		const batch = store.applied[store.applied.length - 1];
		expect(batch.items.some((i) => i.op === "update")).toBe(false);
	});

	it("the sourced skip (R5): a file rrset equal to a stored sourced view-null rrset is skipped and counted, never a manual override", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		await store.apply({
			recordType: "rrset", op: "create", id: "dyn1",
			fields: { zone: "example.com.", name: "dyn.example.com.", type: TYPE.A, view: null, ttl: 300, records: ["192.0.2.50"], comment: null, source: "machines" }
		});
		const text = [
			"$ORIGIN example.com.",
			"$TTL 3600",
			"@ SOA ns1.example.com. hostmaster.example.com. 2026010101 7200 900 1209600 3600",
			"@ NS ns1.example.com.",
			"@ NS ns2.example.com.",
			"dyn 300 A 192.0.2.50"
		].join("\n") + "\n";
		const out = await importZoneFile(text, { mode: "replace" }, store);
		expect(out.plan).toEqual({ zone: "noop", create: 0, update: 0, remove: 36, unchanged: 1, sourced: 1 });
		const dyn = store.rrsets.filter((r) => r.name === "dyn.example.com.");
		expect(dyn).toHaveLength(1);
		expect(dyn[0].source).toBe("machines");
	});

	it("a file rrset that only DIFFERS from the stored sourced one is a manual create — the operator's data wins", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		await store.apply({
			recordType: "rrset", op: "create", id: "dyn1",
			fields: { zone: "example.com.", name: "dyn.example.com.", type: TYPE.A, view: null, ttl: 300, records: ["192.0.2.50"], comment: null, source: "machines" }
		});
		const text = [
			"$ORIGIN example.com.",
			"$TTL 3600",
			"@ SOA ns1.example.com. hostmaster.example.com. 2026010101 7200 900 1209600 3600",
			"@ NS ns1.example.com.",
			"@ NS ns2.example.com.",
			"dyn 300 A 192.0.2.51"
		].join("\n") + "\n";
		const out = await importZoneFile(text, { mode: "replace" }, store);
		expect(out.plan).toEqual({ zone: "noop", create: 1, update: 0, remove: 36, unchanged: 1, sourced: 0 });
		const dyn = store.rrsets.filter((r) => r.name === "dyn.example.com.");
		expect(dyn).toHaveLength(2);
	});

	it("the zone fields update when they differ; the soa compares WITHOUT its serial (R4)", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		// The same zone with a different defaultTtl and a different soa serial only.
		const text = BASE.replace("$TTL 3600", "$TTL 300").replace("2026010101 7200", "2099010101 7300");
		const out = await importZoneFile(text, { mode: "replace" }, store);
		expect(out.plan.zone).toBe("update");
		const zoneWrite = store.applied[2];
		expect(zoneWrite.recordType).toBe("zone");
		expect(zoneWrite.op).toBe("update");
		expect(zoneWrite.fields).toEqual({ soa: expect.anything(), defaultTtl: 300 });
		expect(zoneWrite.fields.soa.serial).toBe(2099010101); // the soa is written as parsed, serial included
		expect(zoneWrite.fields.soa.mname).toBe("ns1.example.com.");
		// A serial-only soa difference is no update at all (R4).
		const store2 = fakeStore();
		await importZoneFile(BASE, {}, store2);
		const out2 = await importZoneFile(BASE.replace("2026010101 7200", "2099010101 7200"), { mode: "replace" }, store2);
		expect(out2.plan.zone).toBe("noop");
	});

	it("a stray `views` option does nothing — the option is gone, no view list is ever written (CLDMV/digby#64)", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		const out = await importZoneFile(BASE, { mode: "replace", views: ["office"] }, store);
		expect(out.plan.zone).toBe("noop"); // the soa and defaultTtl match; the views option is not read
		expect(store.zones[0].views).toBeUndefined();
	});
});

describe("the pre-check (R1)", () => {
	it("a file whose merged state refuses is IMPORT_REFUSED with the first error's owner, type, line and rule — and nothing is applied", async () => {
		const store = fakeStore();
		const err = await zoneErrorOf(importZoneFile(fixture("broken.example.org.zone"), {}, store));
		expect(err.code).toBe(ZoneErrorCode.IMPORT_REFUSED);
		expect(err.owner).toBe("www.broken.example.org.");
		expect(err.type).toBe(TYPE.CNAME);
		expect(err.line).toBe(9);
		expect(err.message).toMatch(/1 problem/);
		expect(err.rule).toBe("CNAME_COEXISTENCE"); // the rule rides the context (the answer's `rule` field), beside owner, type and line
		expect(store.applied).toEqual([]);
	});

	it("a zone-level pre-check error names the zone apex as its owner (note 3, digby#14)", async () => {
		const text = [
			"$ORIGIN apex.example.com.",
			"$TTL 300",
			"@ SOA ns1.apex.example.com. hostmaster.apex.example.com. 1 7200 900 1209600 300",
			"ns1 A 192.0.2.1"
		].join("\n") + "\n";
		const store = fakeStore();
		const err = await zoneErrorOf(importZoneFile(text, {}, store));
		expect(err.code).toBe(ZoneErrorCode.IMPORT_REFUSED);
		expect(err.owner).toBe("apex.example.com.");
		expect(err.rule).toBe("APEX_NS_REQUIRED");
		expect(err.message).toMatch(/the first is APEX_NS_REQUIRED at "apex\.example\.com\."/);
		expect(store.applied).toEqual([]);
	});

	it("dryRun returns the plan and the check without writing anything", async () => {
		const store = fakeStore();
		const out = await importZoneFile(fixture("broken.example.org.zone"), { dryRun: true }, store);
		expect(out.dryRun).toBe(true);
		expect(out.plan).toEqual({ zone: "create", create: 6, update: 0, remove: 0, unchanged: 0, sourced: 0 });
		expect(out.check.errors).toHaveLength(1);
		expect(out.check.errors[0]).toMatchObject({ code: "CNAME_COEXISTENCE", owner: "www.broken.example.org.", type: TYPE.CNAME });
		expect(store.applied).toEqual([]);
	});

	it("a dryRun of a clean file returns an ok check and still writes nothing", async () => {
		const store = fakeStore();
		const out = await importZoneFile(BASE, { dryRun: true }, store);
		// The check report now carries the private-range warnings (the setting defaults empty: NO_PRIVATE_RANGES) and the visibility report (§10.5, §15.2).
		expect(out.check).toMatchObject({ zone: "example.com.", ok: true, errors: [], warnings: [expect.objectContaining({ code: "NO_PRIVATE_RANGES" })], visibility: { setting: "local", effective: "all", reason: "AUTO_HAS_PUBLIC" } });
		expect(store.applied).toEqual([]);
	});

	it("the result carries the file's serial, and the stored soa keeps it (R4)", async () => {
		const store = fakeStore();
		const out = await importZoneFile(BASE, {}, store);
		expect(out.fileSerial).toBe(2026010101);
		expect(store.zones[0].soa.serial).toBe(2026010101);
		expect(store.zones[0].serial).toBeUndefined();
	});
});

describe("the write gate (R1)", () => {
	it("an apply result outside applied/rebased/tombstoned/noop refuses IMPORT_REFUSED with the item's owner and type", async () => {
		const store = fakeStore();
		store.apply = async (mutation) => {
			store.applied.push(mutation);
			return { status: "review", results: [] };
		};
		const err = await zoneErrorOf(importZoneFile(BASE, {}, store));
		expect(err.code).toBe(ZoneErrorCode.IMPORT_REFUSED);
		expect(err.owner).toBe("example.com.");
		expect(err.message).toMatch(/review/);
	});

	it("a batch item that did not land refuses with THAT item's owner and type", async () => {
		const store = fakeStore();
		const inner = store.apply;
		store.apply = async (mutation) => {
			if (mutation.op !== "batch") return inner(mutation);
			store.applied.push(mutation);
			const results = [];
			for (const item of mutation.items) {
				if (item.fields?.name === "www.example.com.") results.push({ status: "review" });
				else results.push(await (async () => ({ status: "applied" }))());
			}
			return { status: "applied", results };
		};
		const err = await zoneErrorOf(importZoneFile(BASE, {}, store));
		expect(err.code).toBe(ZoneErrorCode.IMPORT_REFUSED);
		expect(err.owner).toBe("www.example.com.");
	});

	it("an answer thrown by the apply is wrapped IMPORT_REFUSED — the rule's code underneath as cause", async () => {
		const store = fakeStore();
		store.apply = async () => {
			throw answer("CNAME_COEXISTENCE", `"www" has a CNAME beside other data in view "all"`);
		};
		const err = await zoneErrorOf(importZoneFile(BASE, {}, store));
		expect(err.code).toBe(ZoneErrorCode.IMPORT_REFUSED);
		expect(err.cause.code).toBe("CNAME_COEXISTENCE");
	});

	it("a store fault is not an answer — it propagates unwrapped", async () => {
		const store = fakeStore();
		store.apply = async () => {
			throw new TypeError("the store is broken");
		};
		await expect(importZoneFile(BASE, {}, store)).rejects.toBeInstanceOf(TypeError);
	});
});

describe("the round trip", () => {
	it("import, export, reparse: the merged sets are equal, rrset for rrset (serial aside)", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, {}, store);
		const zoneRow = store.zones[0];
		const text = exportZone(zoneValueOf(zoneRow), store.rrsets.filter((r) => r.view === null));
		const reparsed = parseZoneFile(text);
		// Merge both sides by (folded name, type) and compare canonically: the stored rows are the strings, the reparse the values they format back from.
		const keyOf = (r) => `${foldKey(r.name)}|${r.type}`;
		// Both sides compared through the canonical presentation strings (digby#61): the stored rows ARE the strings,
		// the reparse holds the parsed values the export text's rdata formats back to.
		const canonical = (type, v) => (typeof v === "string" ? v : formatRdata(type, v));
		const merge = (rrsets) => {
			const byKey = new Map();
			for (const r of rrsets) {
				const k = keyOf(r);
				if (!byKey.has(k)) byKey.set(k, { name: r.name, type: r.type, ttl: r.ttl, comment: r.comment, records: [] });
				byKey.get(k).records.push(...r.records.map((v) => canonical(r.type, v)));
			}
			return [...byKey.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
		};
		const before = merge(store.rrsets.filter((r) => r.view === null));
		const after = merge(reparsed.rrsets);
		expect(after).toEqual(before);
		expect(reparsed.zone.soa.mname).toBe(zoneRow.soa.mname);
		expect(reparsed.zone.defaultTtl).toBe(zoneRow.defaultTtl);
		// Serial aside: the exporter writes the stored soa's own serial back, which reparses to the same value.
		expect(reparsed.zone.soa.serial).toBe(zoneRow.soa.serial);
	});
});
