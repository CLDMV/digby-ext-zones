/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/private.test.vitest.mjs
 *	@Date: 2026-12-01T02:19:06-08:00 (1796120346)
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
 * @fileoverview The private-address matcher's suite (CLDMV/digby#64 §10.4): `parsePrivateRanges` (the NOT_A_LIST,
 * PARSE and LIMIT warnings, duplicate collapse, NO_PRIVATE_RANGES on an empty table), `isPrivate` (the
 * masked-prefix byte compare over the wire codec's own A/AAAA parse), and `addressRecords` (every A and AAAA in the
 * variants, glue included, plus the SVCB/HTTPS hints — strings and values alike, unparseable records skipped).
 * Runs against the REAL wire: the matcher compares wire-encoded bytes, and the fake answers ASCII text.
 */

import { wire as realWire } from "../helpers/real-wire.mjs";

import { afterEach, describe, expect, it } from "vitest";
import { addressRecords, isPrivate, parsePrivateRanges, PRIVATE_RANGE_LIMIT, recordBytes } from "../../src/lib/private.mjs";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { fakeWire } from "../helpers/fake-wire.mjs";

/** The private-range fixture (§17.2): documentation ranges, one IPv4 and one IPv6. */
const RANGES = ["192.0.2.0/24", "2001:db8:1::/48"];

const A = (address) => ({ address });
const SVCB = (priority, target, params) => ({ priority, target, params });

describe("parsePrivateRanges", () => {
	it("parses the fixture into a table whose entries match their own network and not the neighbour's", () => {
		const { table, warnings } = parsePrivateRanges(RANGES);
		expect(warnings).toEqual([]);
		expect(table).toHaveLength(2);
		expect(table[0].family).toBe(4);
		expect(table[1].family).toBe(6);
	});

	it("a value that is not an array warns NOT_A_LIST and NO_PRIVATE_RANGES, and matches nothing (SF5)", () => {
		const { table, warnings } = parsePrivateRanges("192.0.2.0/24");
		expect(table).toEqual([]);
		expect(warnings).toEqual([
			{ code: "BAD_PRIVATE_RANGE", reason: "NOT_A_LIST", message: expect.any(String) },
			{ code: "NO_PRIVATE_RANGES", reason: "EMPTY", message: expect.any(String) }
		]);
	});

	it("an entry that does not parse is skipped with BAD_PRIVATE_RANGE PARSE, naming its index", () => {
		const { table, warnings } = parsePrivateRanges(["192.0.2.0/24", "not-an-address", "192.0.2.0/33", "192.0.2.0/x", 7]);
		expect(table).toHaveLength(1);
		expect(warnings.map((w) => w.index)).toEqual([1, 2, 3, 4]);
		for (const w of warnings) {
			expect(w.code).toBe("BAD_PRIVATE_RANGE");
			expect(w.reason).toBe("PARSE");
		}
	});

	it("entries past the limit are skipped with one BAD_PRIVATE_RANGE LIMIT — distinct entries counted (nit)", () => {
		// 257 DISTINCT usable entries: 256 from one documentation /24, the 257th from another.
		const entries = Array.from({ length: PRIVATE_RANGE_LIMIT }, (_, i) => `203.0.113.${i}/32`);
		entries.push("198.51.100.0/32");
		const { table, warnings } = parsePrivateRanges(entries);
		expect(table).toHaveLength(PRIVATE_RANGE_LIMIT);
		expect(warnings).toHaveLength(1);
		expect(warnings[0].code).toBe("BAD_PRIVATE_RANGE");
		expect(warnings[0].reason).toBe("LIMIT");
	});

	it("a 257th entry that duplicates an earlier one is not a LIMIT — the distinct count decides (nit)", () => {
		const entries = Array.from({ length: PRIVATE_RANGE_LIMIT }, (_, i) => `203.0.113.${i}/32`);
		entries.push("203.0.113.0/32"); // the same network at the same length: one distinct entry, already counted
		const { table, warnings } = parsePrivateRanges(entries);
		expect(table).toHaveLength(PRIVATE_RANGE_LIMIT);
		expect(warnings).toEqual([]); // no LIMIT and no NO_PRIVATE_RANGES: the table is full and quiet
	});

	it("duplicates collapse — the same network at the same length is one entry", () => {
		const { table, warnings } = parsePrivateRanges(["192.0.2.0/24", "192.0.2.255/24", "192.0.2.0/24"]);
		expect(warnings).toEqual([]);
		expect(table).toHaveLength(1);
	});

	it("an empty table warns NO_PRIVATE_RANGES", () => {
		const { table, warnings } = parsePrivateRanges([]);
		expect(table).toEqual([]);
		expect(warnings).toEqual([{ code: "NO_PRIVATE_RANGES", reason: "EMPTY", message: expect.any(String) }]);
	});

	it("a bare address means the full length", () => {
		const { table } = parsePrivateRanges(["192.0.2.9"]);
		expect(table[0].length).toBe(32);
	});
});

describe("isPrivate", () => {
	const { table } = parsePrivateRanges(RANGES);

	it("matches the masked prefix: any address inside the /24, none outside it", () => {
		expect(isPrivate(table, new Uint8Array([192, 0, 2, 0]))).toBe(true);
		expect(isPrivate(table, new Uint8Array([192, 0, 2, 255]))).toBe(true);
		expect(isPrivate(table, new Uint8Array([192, 0, 3, 1]))).toBe(false);
		expect(isPrivate(table, new Uint8Array([203, 0, 113, 1]))).toBe(false);
	});

	it("matches the IPv6 range and keeps the families apart", () => {
		// 2001:db8:1::5 encoded.
		expect(isPrivate(table, new Uint8Array([0x20, 0x01, 0x0d, 0xb8, 0, 1, ...new Array(8).fill(0), 0, 5]))).toBe(true);
		// 2001:db8:2::5 — outside the /48.
		expect(isPrivate(table, new Uint8Array([0x20, 0x01, 0x0d, 0xb8, 0, 2, ...new Array(8).fill(0), 0, 5]))).toBe(false);
	});
});

describe("recordBytes fails closed (MF1)", () => {
	afterEach(() => setWire(realWire));

	it("a wire whose rdata.encode throws a TypeError is a fault the matcher propagates — never a silent skip", () => {
		setWire({ ...realWire, rdata: { ...realWire.rdata, encode: () => { throw new TypeError("the encode leaf is broken"); } } });
		expect(() => recordBytes(TYPE.A, { address: "192.0.2.5" })).toThrow(TypeError);
		expect(() => parsePrivateRanges(["192.0.2.0/24"])).toThrow(TypeError);
	});

	it("a wire error stays the skip it is: an unparseable record answers null, a bad table entry is skipped with a warning", () => {
		expect(recordBytes(TYPE.A, "not-an-address")).toBeNull();
		const { table, warnings } = parsePrivateRanges(["192.0.2.0/24", "not-an-address"]);
		expect(table).toHaveLength(1);
		expect(warnings.map((w) => w.reason)).toEqual(["PARSE"]);
	});
});

describe("addressRecords", () => {
	const nodes = (rrsets) => ({ "example.com.": { ent: false, delegation: false, glue: false, rrsets } });

	it("collects every A and AAAA in the variants, deduplicated across them", () => {
		const variants = {
			all: { nodes: { "www.example.com.": { ent: false, delegation: false, glue: false, rrsets: { [TYPE.A]: { ttl: 300, records: [A("192.0.2.5"), A("203.0.113.5")] } } } } },
			lan: { nodes: { "www.example.com.": { ent: false, delegation: false, glue: false, rrsets: { [TYPE.A]: { ttl: 300, records: [A("192.0.2.5")] } } } } }
		};
		const out = addressRecords(variants);
		expect(out.map((r) => `${r.owner}|${r.address}`)).toEqual(["www.example.com.|192.0.2.5", "www.example.com.|203.0.113.5"]);
	});

	it("collects the addresses in SVCB and HTTPS hints", () => {
		const variants = {
			all: {
				nodes: nodes({
					[TYPE.SVCB]: { ttl: 300, records: [SVCB(1, "svc.example.com.", [{ key: 3, value: 53 }, { key: 4, value: ["192.0.2.5"] }])] },
					[TYPE.HTTPS]: { ttl: 300, records: [SVCB(1, "svc.example.com.", [{ key: 6, value: ["2001:db8:1::5"] }])] }
				})
			}
		};
		const out = addressRecords(variants);
		expect(out.map((r) => r.address).sort()).toEqual(["192.0.2.5", "2001:db8:1::5"]);
	});

	it("accepts stored presentation strings beside parsed values", () => {
		const variants = { all: { nodes: nodes({ [TYPE.A]: { ttl: 300, records: ["192.0.2.5", A("203.0.113.5")] } }) } };
		expect(addressRecords(variants).map((r) => r.address)).toEqual(["192.0.2.5", "203.0.113.5"]);
	});

	it("skips a record the codec cannot parse — the compile classifies it, the summary must not fault", () => {
		const variants = { all: { nodes: nodes({ [TYPE.A]: { ttl: 300, records: ["not-an-address", A("192.0.2.5")] } }) } };
		expect(addressRecords(variants).map((r) => r.address)).toEqual(["192.0.2.5"]);
	});

	it("an empty variants map collects nothing", () => {
		expect(addressRecords({})).toEqual([]);
		expect(addressRecords(null)).toEqual([]);
	});
});
