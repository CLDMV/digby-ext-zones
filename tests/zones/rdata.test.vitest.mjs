/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/rdata.test.vitest.mjs
 *	@Date: 2026-11-30T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	@Last modified time: 2026-11-30T00:00:00-08:00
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
 *   - a bad stored string refuses only its zone (the compile pass classifies it a refusal and the other zones
 *     compile), `check` reports it instead of throwing, and deleting the row is allowed — only data written outside
 *     the validate leaf can put one there, so this suite plants it by hand.
 */

// The REAL wire, captured before anything else evaluates — the canonical-form assertions are the real codec's.
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { checkZone } from "../../src/lib/check.mjs";
import { normalizeValue, parseStoredRrset, validateRrsetWrite, SELF_MODULE } from "../../src/lib/records.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import { parseRdata, TYPE } from "../../src/lib/codec.mjs";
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
		[TYPE.CAA, '0 issue "letsencrypt.org"', { flags: 0, tag: "issue", value: enc("letsencrypt.org") }],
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

describe("the type change re-checks the stored strings against the NEW type (the review's R3/M3)", () => {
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

	it("the stored strings that DO fit the new type ride it: an A→A change re-stores the canonical string, a value-form row rides too", () => {
		const out = validateRrsetWrite({ op: "update", fields: { type: TYPE.A } }, row(), by(), {});
		expect(out.fields.records).toEqual(["192.0.2.1"]);
		const valueRow = row({ records: [{ address: "192.0.2.3" }] });
		const outValue = validateRrsetWrite({ op: "update", fields: { type: TYPE.A } }, valueRow, by(), {});
		expect(outValue.fields.records).toEqual(["192.0.2.3"]);
	});
});

describe("a bad stored string refuses only its zone; check reports it; deleting the row is allowed (S3)", () => {
	const BAD = "not an address";
	const badRow = row({ id: "bad", records: [BAD] });
	const goodRow = row({ id: "good", records: ["192.0.2.5"] });
	const zones = [
		{ id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 300, disabled: false },
		{ id: "z2", rowVersion: 1, name: "healthy.example.com.", kind: "primary", soa: SOA, defaultTtl: 300, disabled: false }
	];
	const rows = [badRow, goodRow, row({ id: "ns2", zone: "healthy.example.com.", name: "healthy.example.com.", type: TYPE.NS, records: ["ns1.healthy.example.com."] })];

	it("the compile pass refuses the bad row's zone and compiles the others — the refusal is per zone, classified", async () => {
		const out = await compileAll({
			query: async (type) => (type === "zone" ? zones : rows).map((r) => ({ ...r })),
			apply: async () => ({ status: "applied" }),
			snapshots: new Map(),
			log: () => {}
		});
		const bad = out.find((r) => r.zone === "example.com.");
		const healthy = out.find((r) => r.zone === "healthy.example.com.");
		expect(bad).toMatchObject({ ok: false, code: ZoneErrorCode.BAD_RECORD });
		expect(bad.fault).toBeUndefined(); // a refusal, not an operational fault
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
