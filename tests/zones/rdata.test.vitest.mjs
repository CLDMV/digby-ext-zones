/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/rdata.test.vitest.mjs
 *	@Date: 2026-11-30T10:50:09-08:00 (1796064609)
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
 * @fileoverview The stored-form lib's own suite (digby#61), over the REAL wire — the canonical-form and idempotence
 * assertions run here, never on the fake (the design's R4):
 *
 *   - `parseStoredRrset` is a pure function, unit-tested on its own: a string is parsed, an already-parsed value
 *     passes through unchanged, a string that does not parse and a stored NON-STRING (the legacy object a JSON column
 *     made of bytes) refuse BAD_RECORD naming the owner and type, and a records field that is not a non-empty array
 *     is refused the same way;
 *   - the canonical form (S3): for every type the stored-form fixture carries — TXT (multi-string, quotes, spaces,
 *     the `\"` escape), CAA, SSHFP, TLSA and the RFC 3597 generic — `normalize(normalize(x)) === normalize(x)` in
 *     text AND value form, and both forms normalize to the same canonical string;
 *   - the type change (the review's R3/M3): a write that changes the type without sending records parses the stored
 *     strings with the CURRENT type first, then formats them as the new type — A→TXT and MX→TXT are refused
 *     BAD_RECORD on the real wire, the same refusals the data earned when it was written;
 *   - a bad stored string is set aside (the compile pass leaves out that record and compiles its zone and the
 *     others), `check` reports it instead of throwing, and deleting the row is allowed — only data written outside
 *     the validate leaf can put one there, so this suite plants it by hand.
 */

// The REAL wire, captured before anything else evaluates — the canonical-form assertions are the real codec's.
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { checkZone } from "../../src/lib/check.mjs";
import { exportZone } from "../../src/lib/export.mjs";
import { normalizeValue, parseStoredRrset, validateRrsetWrite, SELF_MODULE } from "../../src/lib/records.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import { isWireError, parseRdata, TYPE } from "../../src/lib/codec.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";

const enc = (s) => new TextEncoder().encode(s);
const hex = (s) => Uint8Array.from(s.match(/../g).map((h) => Number.parseInt(h, 16)));

const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 300 };

/** A stored rrset row (the framework's own columns beside its fields). */
const row = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.com.", name: "gw.example.com.", type: TYPE.A, view: null, ttl: null, records: ["192.0.2.1"], comment: null, source: "manual", ...over });

/** A writer with no verified caller and a module of its own (the common leaf write). */
const by = (module = SELF_MODULE) => ({ caller: null, module });

describe("parseStoredRrset — the one conversion from the stored strings (pure, unit)", () => {
	it("a string is parsed; an already-parsed value passes through unchanged (both forms accepted)", () => {
		const parsed = parseStoredRrset(row({ type: TYPE.A, records: ["192.0.2.1"] }));
		expect(parsed.records).toEqual([{ address: "192.0.2.1" }]);
		const value = { address: "192.0.2.2" };
		const ridden = parseStoredRrset(row({ type: TYPE.A, records: [value] }));
		expect(ridden.records[0]).toBe(value); // unchanged — the very value, not a copy
	});

	it("a stored string that does not parse refuses BAD_RECORD naming the owner and the type", () => {
		try {
			parseStoredRrset(row({ type: TYPE.A, records: ["not an address"] }));
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			expect(err.owner).toBe("gw.example.com.");
			expect(err.zone).toBe("example.com.");
			expect(String(err.message)).toContain("not an address");
			expect(String(err.message)).toContain("gw.example.com.");
		}
	});

	it("a stored NON-STRING — the legacy object a JSON column made of bytes — refuses BAD_RECORD (no migration: refused, not converted)", () => {
		for (const legacy of [{ "0": 1, "1": 2 }, { strings: null }, 42, null]) {
			try {
				parseStoredRrset(row({ type: TYPE.TXT, records: [legacy] }));
				throw new Error(`expected a BAD_RECORD refusal for ${JSON.stringify(legacy)}, got none`);
			} catch (err) {
				expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
				expect(err.owner).toBe("gw.example.com.");
			}
		}
	});

	it("a records field that is not a non-empty array is refused BAD_RECORD the same way", () => {
		for (const records of [undefined, null, [], "x", {}]) {
			try {
				parseStoredRrset(row({ records }));
				throw new Error(`expected a BAD_RECORD refusal for ${JSON.stringify(records)}, got none`);
			} catch (err) {
				expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			}
		}
	});
});

describe("the canonical form — idempotence for every stored-fixture type, text and value form (S3)", () => {
	const CASES = [
		[TYPE.TXT, '"hello world" "say \\"hi\\"" "trailing space "', { strings: [enc("hello world"), enc('say "hi"'), enc("trailing space ")] }],
		[TYPE.CAA, '0 issue "ca.example.net"', { flags: 0, tag: "issue", value: enc("ca.example.net") }],
		[TYPE.SSHFP, "1 2 0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF", { algorithm: 1, fpType: 2, fingerprint: hex("0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF") }],
		[TYPE.TLSA, "3 1 1 DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF", { usage: 3, selector: 1, matchingType: 1, data: hex("DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF") }],
		[65534, "\\# 4 DEADBEEF", { data: hex("DEADBEEF") }]
	];

	it("text and value form normalize to one canonical string, and the canonical string is a fixed point", () => {
		for (const [type, text, value] of CASES) {
			const canonical = normalizeValue(type, text);
			expect(normalizeValue(type, value)).toBe(canonical); // the value form → the same canonical string
			expect(normalizeValue(type, canonical)).toBe(canonical); // the canonical string is a fixed point
			expect(normalizeValue(type, canonical)).toBe(normalizeValue(type, normalizeValue(type, canonical))); // normalize(normalize(x)) === normalize(x)
			// And the canonical string parses back to the very value it came from (the round trip).
			expect(parseRdata(type, canonical)).toEqual(value);
		}
	});

	it("a presentation spelling normalizes to the canonical form — equal data, equal strings", () => {
		// Lower-case hex, extra spaces around the integers: the same data, the same canonical string.
		expect(normalizeValue(TYPE.SSHFP, "1  2  0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")).toBe(
			normalizeValue(TYPE.SSHFP, "1 2 0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF")
		);
		expect(normalizeValue(65534, "\\# 4 deadbeef")).toBe(normalizeValue(65534, "\\# 4 DEADBEEF"));
	});
});

describe("the type change re-checks the stored strings against the NEW type (the review's R3/M3 + the r2 review's M1)", () => {
	it("RED — an A rrset cannot become a TXT carrying its A rdata: refused BAD_RECORD on the real wire", () => {
		try {
			validateRrsetWrite({ op: "update", fields: { name: "gw.example.com.", type: TYPE.TXT } }, row(), by(), {});
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			expect(err.owner).toBe("gw.example.com.");
			expect(String(err.message)).toContain("not a value the wire can carry");
		}
	});

	it("RED — an MX rrset cannot become a TXT carrying its MX rdata: refused BAD_RECORD the same way", () => {
		const mx = row({ name: "mail.example.com.", type: TYPE.MX, records: ["10 mail.example.com."] });
		try {
			validateRrsetWrite({ op: "update", fields: { name: "mail.example.com.", type: TYPE.TXT } }, mx, by(), {});
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			expect(String(err.message)).toContain("not a value the wire can carry");
		}
	});

	it("RED — the rule keys on the TYPE CHANGING, not on the records being absent: the leaf-merge shape (fields.records IS the stored records) refuses too (the r2 review's M1)", () => {
		// record.set merges the stored row into the write, so the write's records ARE the stored ones — the shape
		// the composed record.set probe sends, and the shape the r1 rule (keyed on records === undefined) missed.
		const a = row();
		try {
			validateRrsetWrite({ op: "update", fields: { name: "gw.example.com.", type: TYPE.TXT, records: a.records } }, a, by(), {});
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			expect(String(err.message)).toContain("not a value the wire can carry");
		}
		const mx = row({ name: "mail.example.com.", type: TYPE.MX, records: ["10 mail.example.com."] });
		try {
			validateRrsetWrite({ op: "update", fields: { name: "mail.example.com.", type: TYPE.TXT, records: mx.records } }, mx, by(), {});
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
		}
	});

	it("a type-only update names the OWNER in the refusal — the record's own name, never the question mark (the r3 review's nit)", () => {
		// The direct records.apply shape: fields carry no name (record.set's merge always does), so the refusal's
		// owner comes from the merged/current record.
		try {
			validateRrsetWrite({ op: "update", fields: { type: TYPE.TXT } }, row(), by(), {});
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			expect(err.owner).toBe("gw.example.com.");
			expect(String(err.message)).toContain("gw.example.com.");
			expect(String(err.message)).not.toContain('"?"');
		}
	});

	it("RED — the compare is the sorted canonical strings, order-blind: a REVERSED A pair rides the re-check and is refused (the r3 review's SF-1)", () => {
		const a = row({ id: "rev", records: ["192.0.2.22", "192.0.2.23"] });
		try {
			validateRrsetWrite({ op: "update", fields: { name: "gw.example.com.", type: TYPE.TXT, records: ["192.0.2.23", "192.0.2.22"] } }, a, by(), {});
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
		}
	});

	it("a write that supplies DIFFERENT records with the change normalizes those as the new type (the positive pair)", () => {
		const out = validateRrsetWrite({ op: "update", fields: { name: "gw.example.com.", type: TYPE.TXT, records: ["hello"] } }, row(), by(), {});
		expect(out.fields.records).toEqual(['"hello"']);
		const outValues = validateRrsetWrite({ op: "update", fields: { name: "gw.example.com.", type: TYPE.TXT, records: [{ strings: [enc("second form")] }] } }, row(), by(), {});
		expect(outValues.fields.records).toEqual(['"second form"']);
	});

	it("an update that names the SAME type and no records writes no records field — the stored ones stand untouched", () => {
		const out = validateRrsetWrite({ op: "update", fields: { type: TYPE.A } }, row(), by(), {});
		expect(out.fields.records).toBeUndefined();
	});
});

describe("the exporter prints a string record only after the wire re-validates it (the r2 review's M2 — the digby#37 hole stays closed)", () => {
	const ZONE = { name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 300 };

	it("a newline in a string record cannot smuggle an extra RR into the export — refused BAD_RECORD", () => {
		try {
			exportZone(ZONE, [{ name: "www.example.com.", type: TYPE.A, records: ["192.0.2.1\nevil.example.com. 300 IN A 203.0.113.66"] }]);
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			expect(isWireError(err.cause)).toBe(true);
		}
	});

	it("a string the type refuses — \"not-an-ip\" on an A rrset — is refused BAD_RECORD, the wire failure as cause", () => {
		try {
			exportZone(ZONE, [{ name: "www.example.com.", type: TYPE.A, records: ["not-an-ip"] }]);
			throw new Error("expected a BAD_RECORD refusal, got none");
		} catch (err) {
			expect(err.code).toBe(ZoneErrorCode.BAD_RECORD);
			expect(isWireError(err.cause)).toBe(true);
			expect(String(err.message)).toContain("does not format");
		}
	});

	it("a `;` in a string record cannot inject a comment — the parse strips it, exactly as the reader does", () => {
		// A bare `;` starts a comment in the master-file rdata grammar, so parseRdata strips it (the reader accepts
		// the same text and stores "192.0.2.1"): the refusal shape would refuse rdata the reader itself accepts.
		// The hole is closed the same way — nothing of the comment reaches the text, and the line is the record's
		// canonical form alone.
		const out = exportZone(ZONE, [{ name: "www.example.com.", type: TYPE.A, records: ["192.0.2.1 ; hidden"] }]);
		expect(out).toContain("www A 192.0.2.1\n");
		expect(out).not.toContain("hidden");
	});

	it("a canonical string parses and formats back to itself — get() rows export unchanged (A, TXT, generic)", () => {
		const out = exportZone(ZONE, [
			{ name: "www.example.com.", type: TYPE.A, records: ["192.0.2.1"] },
			{ name: "txt.example.com.", type: TYPE.TXT, records: ['"hello world" "say \\"hi\\""'], },
			{ name: "gen.example.com.", type: 65534, records: ["\\# 4 DEADBEEF"] }
		]);
		expect(out).toContain("www A 192.0.2.1");
		// One multi-string record (one line); the strings quoted and escaped exactly as the codec formats.
		expect(out).toContain('txt TXT "hello world" "say \\"hi\\""');
		expect(out).toContain("gen TYPE65534 \\# 4 DEADBEEF");
	});
});

describe("a bad stored string is set aside; check reports it; deleting the row is allowed (S3)", () => {
	const BAD = "not an address";
	const badRow = row({ id: "bad", records: [BAD] });
	const goodRow = row({ id: "good", records: ["192.0.2.5"] });
	const zones = [
		{ id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 300, disabled: false },
		{ id: "z2", rowVersion: 1, name: "healthy.example.com.", kind: "primary", soa: SOA, defaultTtl: 300, disabled: false }
	];
	const rows = [badRow, goodRow, row({ id: "ns1", name: "example.com.", type: TYPE.NS, records: ["ns1.example.com."] }), row({ id: "ns2", zone: "healthy.example.com.", name: "healthy.example.com.", type: TYPE.NS, records: ["ns1.healthy.example.com."] })];

	it("the compile pass sets the bad row aside and compiles both zones", async () => {
		const out = await compileAll({
			query: async (type) => (type === "zone" ? zones : rows).map((r) => ({ ...r })),
			apply: async () => ({ status: "applied" }),
			snapshots: new Map(),
			log: () => {}
		});
		const bad = out.find((r) => r.zone === "example.com.");
		const healthy = out.find((r) => r.zone === "healthy.example.com.");
		expect(bad).toMatchObject({ ok: true, aside: 1 });
		expect(bad.fault).toBeUndefined(); // a record set aside, not an operational fault
		expect(healthy).toMatchObject({ ok: true });
	});

	it("check reports the bad stored string as that group's error, never thrown", () => {
		const result = checkZone(
			{ name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 300 },
			[row({ id: "ns", name: "example.com.", type: TYPE.NS, records: ["ns1.example.com."] }), badRow]
		);
		expect(result.ok).toBe(false);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toMatchObject({ code: ZoneErrorCode.BAD_RECORD, owner: "gw.example.com." });
	});

	it("deleting the row is allowed — a delete never reads the stored records", () => {
		expect(validateRrsetWrite({ op: "delete" }, badRow, by(), { zoneOf: () => zones[0], rrsetsOf: () => [badRow] })).toBeUndefined();
	});
});
