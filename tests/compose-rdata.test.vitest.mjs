/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-rdata.test.vitest.mjs
 *	@Date: 2026-11-30T10:50:14-08:00 (1796064614)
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
 * @fileoverview The stored-form suite (digby#61): rrset records are CANONICAL PRESENTATION STRINGS in the store —
 * the record fields live in a JSON column, and parsed values that carry bytes (the TXT/SPF character-strings, a CAA
 * value, the SSHFP/TLSA digests, the RFC 3597 generic data) round-trip through it as `{"0":…}` objects, silently;
 * strings survive it, so strings are what the store holds. The design's test table, over the REAL host: the SQLITE
 * store (the point of the change — the memory driver hides the corruption), the atomic actions on
 * (`observe, transactions, effects` — the digby app's posture), every io call through `t.actions.act` as the
 * signed-in ADA, exactly as compose-io drives.
 *
 *   - T1 — the rdata.example.com. fixture (the byte-carrying types the io fixtures had to avoid, re-enabled) stored,
 *     read back through the store's reads (the zone getter's records.query): every stored `records`
 *     is the canonical string — it parses back to the reader's parse of the same text and normalizes to itself — and
 *     the compiled snapshot holds the parsed values the reader's parse holds;
 *   - T2 (the review's R5) — the export re-parses to the input's merged rrsets, rrset for rrset, the SOA compared
 *     WITHOUT its serial (the export inlines the compiled serial over the file's);
 *   - T3 — the same zone written once with value-form records and once with NON-CANONICAL text (the r2 review's
 *     S-a: lower-case hex, a split `#` hex, an unquoted CAA value, an A carried as the generic `#` form): the
 *     stored strings are identical, and a zone compiled from strings carries the same fingerprint as the same
 *     zone compiled from values;
 *   - M1 (the r2 review's must-fix) — a type change through record.set re-checks the stored strings against the
 *     NEW type: `record.set({ id, type: TXT })` on an A rrset and on an MX rrset is refused BAD_RECORD with the
 *     rows unchanged (record.set merges the stored row into the write, so the rule keys on the TYPE CHANGING,
 *     never on the records being absent), and a change that supplies new valid TXT records is accepted;
 *   - the design's follow-ups: record.set answers strings and a ttl-only write moves none of them, the record
 *     history holds readable strings after a TXT change, and the zone's soa round-trips the JSON store as parsed.
 *
 * The red-first T4 ran against the base tip in a throwaway worktree (the handback records the corruption: the stored
 * records assertion fails with objects, the snapshot holds `{"0":…}`, the export refuses BAD_RECORD "must be a
 * Uint8Array"); T5/T6 are the design's revert rows, run the same way. The unit layer holds parseStoredRrset's own
 * tests (tests/zones/rdata.test.vitest.mjs) and the check/compile-run refusal shapes (tests/zones/io-check,
 * tests/zones/compile-run).
 */

// The REAL wire for this suite's own parse/normalize side; the composed host captures the real codec through
// activate() for the leaves.
import "./helpers/real-wire.mjs";

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { writeMachinesStandin, removeMachinesStandin } from "./helpers/machines-standin.mjs";
import { parseZoneFile } from "../src/lib/reader.mjs";
import { foldKey } from "../src/lib/compiler.mjs";
import { parseRdata, formatRdata, TYPE } from "../src/lib/codec.mjs";
import { normalizeValue } from "../src/lib/records.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const machinesDir = writeMachinesStandin();

const ADA = { sub: "p_ada", email: "ada@acme.test", deviceId: "d_ada", isAdmin: true, roles: [] };

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const FIXTURE = fixture("rdata.example.com.zone");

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

/** Wait out the tick's quiet window, then fire the changed job — the compile pass runs deterministically. */
const compileNow = async () => {
	await new Promise((resolve) => setTimeout(resolve, 350));
	await t.scheduler.run("digby-ext-zones.compile.changed");
};

/** Merge parsed rrsets by folded (name, type) — the R3/R5 view of a file, records in file order. */
const merge = (rrsets) => {
	const byKey = new Map();
	for (const r of rrsets) {
		const key = `${foldKey(r.name)}|${r.type}`;
		if (!byKey.has(key)) byKey.set(key, { name: r.name, type: r.type, ttl: r.ttl, comment: r.comment, records: [] });
		byKey.get(key).records.push(...r.records);
	}
	return [...byKey.values()].sort((a, b) => `${foldKey(a.name)}|${a.type}`.localeCompare(`${foldKey(b.name)}|${b.type}`));
};

/** Bytes from hex — the value form of the SSHFP/TLSA/generic fixtures. */
const hex = (s) => Uint8Array.from(s.match(/../g).map((h) => Number.parseInt(h, 16)));
const enc = (s) => new TextEncoder().encode(s);

/** The fixture's parsed rrsets, keyed by folded owner — the reader's parse of the same text T1 compares against. */
const expectedRrsets = () => {
	const byOwner = new Map();
	for (const rrset of parseZoneFile(FIXTURE).rrsets) byOwner.set(`${foldKey(rrset.name)}|${rrset.type}`, rrset);
	return byOwner;
};

describe("T1 — the stored form is canonical presentation strings (sqlite)", () => {
	it("stores the byte-carrying fixture, reads strings back through the store's reads, and compiles the parsed values", async () => {
		const r = await act("zones.import.file", [FIXTURE]);
		expect(r.ok, r.ok ? "" : JSON.stringify({ code: r.code, message: r.err?.message })).toBe(true);
		expect(r.value.plan).toEqual({ zone: "create", create: 7, update: 0, remove: 0, unchanged: 0, sourced: 0 });

		// The zone getter's read (a records.query under the hood): every stored `records` is a STRING — the
		// canonical presentation text, not the parsed value the JSON column used to corrupt into `{"0":…}`.
		const got = await t.api.zones.get("rdata.example.com.");
		expect(got.rrsets).toHaveLength(7);
		const expected = expectedRrsets();
		for (const row of got.rrsets) {
			const want = expected.get(`${foldKey(row.name)}|${row.type}`);
			expect(want, `${row.name} ${row.type} is in the fixture`).toBeTruthy();
			expect(Array.isArray(row.records)).toBe(true);
			for (const record of row.records) expect(typeof record).toBe("string");
			// Each string parses back to the reader's parse of the same text, and normalizes to itself — the
			// canonical form is idempotent on the real wire.
			expect(row.records.map((s) => parseRdata(row.type, s))).toEqual(want.records);
			expect(row.records.map((s) => normalizeValue(row.type, s))).toEqual(row.records);
		}

	}, 60_000);

	it("compiles the stored strings into the snapshot the reader's parse holds (the served-path parse)", async () => {
		const got = await t.api.zones.get("rdata.example.com.");
		const snap = await t.api.zones.compile({ name: "rdata.example.com.", kind: "primary", soa: got.soa, defaultTtl: got.defaultTtl }, got.rrsets, null, {});
		const expected = expectedRrsets();
		for (const [key, node] of Object.entries(snap.variants.all.nodes)) {
			for (const [typeText, rrset] of Object.entries(node.rrsets)) {
				const type = Number(typeText);
				if (type === TYPE.SOA) continue; // the SOA rides the zone value
				const want = expected.get(`${key}|${type}`);
				expect(want, `${key} ${type} is in the fixture`).toBeTruthy();
				// The snapshot holds the parsed values — the same the reader's parse of the same text holds.
				expect(rrset.records).toEqual(want.records);
			}
		}
	});
});

describe("T2 — the export re-parses to the input's merged rrsets (the review's R5)", () => {
	it("export.file's text parses to the input file's merged rrsets, the SOA compared without its serial", async () => {
		await compileNow();
		const out = await act("zones.export.file", ["rdata.example.com."]);
		expect(out.ok, out.ok ? "" : JSON.stringify({ code: out.code, message: out.err?.message })).toBe(true);
		const exported = parseZoneFile(out.value);
		const input = parseZoneFile(FIXTURE);
		// The merged sets are equal rrset for rrset — the SOA's serial is the compiled one on the export's side, so
		// it is compared without it.
		expect(merge(exported.rrsets)).toEqual(merge(input.rrsets));
		const stripSerial = (soa) => {
			const { serial, ...rest } = soa;
			return rest;
		};
		expect(stripSerial(exported.zone.soa)).toEqual(stripSerial(input.zone.soa));
		expect(exported.zone.defaultTtl).toBe(input.zone.defaultTtl);
	});
});

describe("T3 — value form and text form store the same strings, and compile to the same fingerprint", () => {
	const FINGERPRINT = hex("0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF");
	const GEN = hex("DEADBEEF");
	const VALUES = [
		{ name: "txt.forms.example.com.", type: TYPE.TXT, records: [{ strings: [enc("hello world"), enc('say "hi"'), enc("trailing space ")] }] },
		{ name: "caa.forms.example.com.", type: TYPE.CAA, records: [{ flags: 0, tag: "issue", value: enc("ca.example.net") }] },
		{ name: "ssh.forms.example.com.", type: TYPE.SSHFP, records: [{ algorithm: 1, fpType: 2, fingerprint: FINGERPRINT }] },
		{ name: "tlsa.forms.example.com.", type: TYPE.TLSA, records: [{ usage: 3, selector: 1, matchingType: 1, data: FINGERPRINT }] },
		{ name: "a.forms.example.com.", type: TYPE.A, records: [{ address: "192.0.2.1" }] },
		{ name: "gen.forms.example.com.", type: 65534, records: [{ data: GEN }] }
	];
	// The TEXT form writes NON-CANONICAL spellings (the r2 review's S-a): the wire's own format output is already
	// canonical, so writing it back proves nothing about spelling drift. Each spelling normalizes to exactly the
	// string the value-form write stored — the review's idempotence table: lower-case hex, a split `#` hex, an
	// unquoted CAA value, and an A record carried as the RFC 3597 generic form.
	const SPELLINGS = {
		"txt.forms.example.com.": ['"hello world" "say \\"hi\\"" "trailing space "'], // one multi-string record, the canonical text (a TXT record tokenizes per string)
		"caa.forms.example.com.": ["0 issue ca.example.net"], // the value unquoted
		"ssh.forms.example.com.": ["1 2 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"], // lower-case hex
		"tlsa.forms.example.com.": ["3 1 1 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"], // lower-case hex, the same bytes the value form carries
		"a.forms.example.com.": ["\\# 4 C0000201"], // the A record as the generic form
		"gen.forms.example.com.": ["\\# 4 de adbe ef"] // split hex, lower-case
	};

	it("writes the same content as values and as non-canonical text — the stored strings are identical", async () => {
		await t.api.zones.record.set({ name: "forms.example.com.", kind: "primary", soa: { mname: "ns1.forms.example.com.", rname: "hostmaster.forms.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 300 }, defaultTtl: 300 });
		await t.api.zones.record.set({ zone: "forms.example.com.", name: "forms.example.com.", type: TYPE.NS, records: [{ target: "ns1.forms.example.com." }] });
		// The value form: the structured rdata the reader parses to.
		const ids = {};
		for (const rrset of VALUES) {
			const made = await t.api.zones.record.set({ zone: "forms.example.com.", name: rrset.name, type: rrset.type, records: rrset.records });
			expect(made.status).toBe("applied");
			ids[rrset.name] = made.record.id;
		}
		const asValues = await t.api.zones.get("forms.example.com.");
		// record.set answers the record as stored: strings (the design's "confirm that the returned record shows strings").
		for (const rrset of VALUES) {
			const made = asValues.rrsets.find((x) => x.id === ids[rrset.name]);
			for (const record of made.records) expect(typeof record).toBe("string");
		}
		// The text form: NON-CANONICAL spellings of the same data (S-a). Equal data normalizes to the stored
		// strings, so the write is a no-op change: the store answers applied or noop, and the row carries the same
		// strings either way.
		for (const rrset of VALUES) {
			const again = await t.api.zones.record.set({ zone: "forms.example.com.", name: rrset.name, type: rrset.type, records: SPELLINGS[rrset.name] });
			expect(["applied", "noop"]).toContain(again.status);
			const row = (await t.api.zones.get("forms.example.com.")).rrsets.find((x) => x.id === ids[rrset.name]);
			expect(row.records).toEqual(asValues.rrsets.find((x) => x.id === ids[rrset.name]).records);
		}
		const asText = await t.api.zones.get("forms.example.com.");
		const first = Object.fromEntries(asValues.rrsets.map((x) => [x.id, x.records]));
		const second = Object.fromEntries(asText.rrsets.map((x) => [x.id, x.records]));
		expect(second).toEqual(first);
	});

	it("a zone compiled from strings carries the same fingerprint as the same zone compiled from values", async () => {
		const got = await t.api.zones.get("forms.example.com.");
		const zoneValue = { name: got.name, kind: got.kind, soa: got.soa, defaultTtl: got.defaultTtl };
		const asValues = got.rrsets.map((row) => ({ ...row, records: row.records.map((s) => parseRdata(row.type, s)) }));
		const fromStrings = await t.api.zones.compile(zoneValue, got.rrsets, null, {});
		const fromValues = await t.api.zones.compile(zoneValue, asValues, null, {});
		expect(fromStrings.fingerprint).toBe(fromValues.fingerprint);
		// And the stored strings normalize to themselves — the canonical form is stable (the real wire's idempotence).
		for (const row of got.rrsets) expect(row.records.map((s) => normalizeValue(row.type, s))).toEqual(row.records);
	});
});

describe("M1 — a type change through record.set re-checks the stored strings against the NEW type (the r2 review's M1)", () => {
	it("RED — record.set({ id, type: TXT }) on an A rrset and on an MX rrset is refused BAD_RECORD, the stored rows unchanged", async () => {
		// record.set MERGES the stored row into the write, so the write's records ARE the stored strings — the
		// shape the r1 rule (keyed on records === undefined) missed: "192.0.2.1" is a valid bare TXT word, and so
		// is "10 mail…", so the merge path re-normalized the stored strings as the new type and accepted the
		// change. The rule keys on the type changing.
		const a = await t.api.zones.record.set({ zone: "forms.example.com.", name: "tc-a.forms.example.com.", type: TYPE.A, records: ["192.0.2.1"] });
		expect(a.status).toBe("applied");
		const mx = await t.api.zones.record.set({ zone: "forms.example.com.", name: "tc-mx.forms.example.com.", type: TYPE.MX, records: ["10 mail.forms.example.com."] });
		expect(mx.status).toBe("applied");
		const refusedA = await t.api.zones.record.set({ id: a.record.id, type: TYPE.TXT }).catch((err) => err);
		expect(refusedA).toMatchObject({ code: "BAD_RECORD" });
		// The refusal names the OWNER — the record's name on a type-only update, never "?" (the r3 review's nit).
		expect(String(refusedA.message)).toContain("tc-a.forms.example.com.");
		await expect(t.api.zones.record.set({ id: mx.record.id, type: TYPE.TXT })).rejects.toMatchObject({ code: "BAD_RECORD" });
		// The stored rows are unchanged: still A and MX, still their canonical strings.
		const got = await t.api.zones.get("forms.example.com.");
		expect(got.rrsets.find((x) => x.id === a.record.id)).toMatchObject({ type: TYPE.A, records: ["192.0.2.1"] });
		expect(got.rrsets.find((x) => x.id === mx.record.id)).toMatchObject({ type: TYPE.MX, records: ["10 mail.forms.example.com."] });
	});

	it("RED — a type change whose records are the stored ones REVERSED is refused too: the sorted canonical strings compare (the r3 review's SF-1)", async () => {
		// "The stored ones" is the sorted canonical strings' equality — order-blind, the compare the replace diff
		// uses and docs/zones.md defines. An in-order compare let the reversed A pair through as TXT (base b24499f
		// refuses it); the sorted compare rides it into the re-check and the A rdata is refused as TXT.
		const a = await t.api.zones.record.set({ zone: "forms.example.com.", name: "tc-rev.forms.example.com.", type: TYPE.A, records: ["192.0.2.22", "192.0.2.23"] });
		expect(a.status).toBe("applied");
		const refused = await t.api.zones.record.set({ id: a.record.id, type: TYPE.TXT, records: ["192.0.2.23", "192.0.2.22"] }).catch((err) => err);
		expect(refused).toMatchObject({ code: "BAD_RECORD" });
		// The row is unchanged: still the A pair, in the stored order.
		const row = (await t.api.zones.get("forms.example.com.")).rrsets.find((x) => x.id === a.record.id);
		expect(row).toMatchObject({ type: TYPE.A, records: ["192.0.2.22", "192.0.2.23"] });
	});

	it("a type change that supplies NEW valid TXT records is accepted (the positive pair)", async () => {
		const a = await t.api.zones.record.set({ zone: "forms.example.com.", name: "tc-pos.forms.example.com.", type: TYPE.A, records: ["192.0.2.3"] });
		expect(a.status).toBe("applied");
		const out = await t.api.zones.record.set({ id: a.record.id, type: TYPE.TXT, records: ["hello"] });
		expect(out.status).toBe("applied");
		const row = (await t.api.zones.get("forms.example.com.")).rrsets.find((x) => x.id === a.record.id);
		expect(row).toMatchObject({ type: TYPE.TXT, records: ['"hello"'] });
	});
});

describe("the record model over the stored strings (the design's follow-ups)", () => {
	it("a ttl-only record.set leaves the strings unchanged (S3)", async () => {
		const got = await t.api.zones.get("forms.example.com.");
		const txt = got.rrsets.find((x) => x.name === "txt.forms.example.com.");
		const before = txt.records;
		const out = await t.api.zones.record.set({ id: txt.id, type: TYPE.TXT, ttl: 600 });
		expect(out.status).toBe("applied");
		const after = (await t.api.zones.get("forms.example.com.")).rrsets.find((x) => x.id === txt.id);
		expect(after.records).toEqual(before);
		expect(after.ttl).toBe(600);
	});

	it("the record history holds readable strings after a TXT change (the design's history test)", async () => {
		const made = await t.api.zones.record.set({ zone: "forms.example.com.", name: "hist.forms.example.com.", type: TYPE.TXT, records: [{ strings: [enc("first version")] }] });
		expect(made.status).toBe("applied");
		await t.api.zones.record.set({ id: made.record.id, type: TYPE.TXT, records: [{ strings: [enc("second version")] }] });
		const past = await t.api.zones.record.history(made.record.id);
		expect(past.length).toBeGreaterThanOrEqual(2);
		expect(past[0].op).toBe("update");
		for (const entry of past) for (const record of entry.record.records) expect(typeof record).toBe("string");
		expect(past[0].record.records).toEqual([formatRdata(TYPE.TXT, { strings: [enc("second version")] })]);
		expect(past.at(-1).record.records).toEqual([formatRdata(TYPE.TXT, { strings: [enc("first version")] })]);
	});

	it("the zone's soa round-trips the JSON store as parsed (S8)", async () => {
		const soa = { mname: "ns1.forms.example.com.", rname: "hostmaster.forms.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 300 };
		const got = await t.api.zones.get("forms.example.com.");
		expect(got.soa).toEqual(soa);
		// JSON round-trip equality: the stored value survives the record column's stringify/parse unchanged.
		expect(JSON.parse(JSON.stringify(got.soa))).toEqual(soa);
	});
});
