/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/views-io.test.vitest.mjs
 *	@Date: 2026-12-01T02:08:36-08:00 (1796119716)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:53-08:00 (1797808193)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The io round under record-level views (CLDMV/digby#64): the import's `views` option is gone — an
 * import never writes a view list, and every rrset it writes is view-null — and the export never refuses for a
 * view: no view gives the `all` variant, a view whose tag no rrset carries falls back to `all` (`VIEW_REQUIRED` is
 * gone; §10.1). Runs against the fake store the io suite shapes.
 */

// The REAL wire, captured into the seam before anything else evaluates — the reader and the exporter run the
// codec's real parse/format here (the fake's record.parse is one canned SOA; see tests/helpers/real-wire.mjs).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { importZoneFile } from "../../src/lib/import.mjs";
import { exportSnapshot } from "../../src/lib/export.mjs";
import { foldKey, compileZone } from "../../src/lib/compiler.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";

const BASE = [
	"$ORIGIN example.com.",
	"$TTL 3600",
	"@ SOA ns1.example.com. host.example.com. 1 7200 900 1209600 3600",
	"@ NS ns1.example.com.",
	"ns1 A 192.0.2.1",
	"www A 203.0.113.5"
].join("\n") + "\n";

/** A fake store the lib runs against (the io suite's shape): rows keep `id`/`rowVersion`, every apply recorded. */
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

describe("the import: the `views` option is gone", () => {
	it("an import accepts no views option and writes a zone record with no view list", async () => {
		const store = fakeStore();
		const out = await importZoneFile(BASE, {}, store);
		expect(out.mode).toBe("create");
		const zoneWrite = store.applied.find((m) => m.recordType === "zone" && m.op === "create");
		expect(zoneWrite.fields).toMatchObject({ name: "example.com.", kind: "primary", soa: { mname: "ns1.example.com." }, defaultTtl: 3600 });
		expect(zoneWrite.fields.views).toBeUndefined();
		// Every rrset the import writes is view-null.
		for (const item of store.applied.find((m) => m.recordType === "rrset" && m.op === "batch").items) expect(item.fields.view).toBeNull();
	});

	it("a stray `views` option rides in and does nothing — the lib never reads it", async () => {
		const store = fakeStore();
		await importZoneFile(BASE, { views: ["office"] }, store);
		const zoneWrite = store.applied.find((m) => m.recordType === "zone" && m.op === "create");
		expect(zoneWrite.fields.views).toBeUndefined();
	});
});

describe("the export: never a refusal for a view (§10.1)", () => {
	const snap = compileZone(
		{ name: "example.com.", kind: "primary", soa: { mname: "ns1.example.com.", rname: "host.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600, disabled: false },
		[
			{ zone: "example.com.", name: "example.com.", type: TYPE.NS, view: null, ttl: null, records: [{ target: "ns1.example.com." }], comment: null, source: "manual" },
			{ zone: "example.com.", name: "www.example.com.", type: TYPE.A, view: null, ttl: null, records: [{ address: "203.0.113.5" }], comment: null, source: "manual" },
			{ zone: "example.com.", name: "www.example.com.", type: TYPE.A, view: "lan", ttl: null, records: [{ address: "192.0.2.5" }], comment: null, source: "manual" }
		],
		null,
		{ now: 0 }
	);

	it("no view gives the `all` variant", () => {
		const text = exportSnapshot(snap);
		expect(text).toContain("www A 203.0.113.5");
		expect(text).not.toContain("192.0.2.5");
	});

	it("a view with its own variant gives that variant", () => {
		const text = exportSnapshot(snap, { view: "lan" });
		expect(text).toContain("www A 192.0.2.5");
		expect(text).not.toContain("203.0.113.5");
	});

	it("a view whose tag no rrset carries falls back to `all`", () => {
		const text = exportSnapshot(snap, { view: "tailnet" });
		expect(text).toContain("www A 203.0.113.5");
	});

	it("VIEW_REQUIRED is not a code any more", () => {
		expect(ZoneErrorCode.VIEW_REQUIRED).toBeUndefined();
	});
});
