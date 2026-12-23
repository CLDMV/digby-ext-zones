/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/ip-family.test.vitest.mjs
 *	@Date: 2026-12-22T00:00:00-08:00 (1797926400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T00:00:00-08:00 (1797926400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#62: zones' own address check (`src/lib/ip.mjs`) agrees with `node:net`'s `isIP` for every
 * string `isForwarderAddress` can hand it. This test may import `node:net`; `src/` may not.
 */

import "../setup-wire.mjs";

import { isIP } from "node:net";
import { describe, expect, it } from "vitest";
import { ipFamily } from "../../src/lib/ip.mjs";
import { isForwarderAddress } from "../../src/lib/compiler.mjs";

const family = (s) => ipFamily(s);

describe("ipFamily agrees with node:net isIP", () => {
	const table = [
		// IPv4
		"1.2.3.4", "0.0.0.0", "255.255.255.255", "10.0.10.1", "10.0.10.53",
		"01.2.3.4", "1.2.3.04", "001.2.3.4", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.256", "1..3.4", ".1.2.3", "1.2.3.", "1.2.3.4 ", " 1.2.3.4", "1. 2.3.4", "1.2.3.-4", "1.2.3.4a", "a.b.c.d", "1.2.3.1000", "0x1.2.3.4", "1,2,3,4",
		// IPv6
		"::", "::1", "1::", "::ffff:10.0.10.1", "::FFFF:10.0.10.1", "::10.0.10.1", "1::10.0.10.1",
		"2001:db8::1", "2001:DB8::AbCd", "2001:db8:0:0:0:0:0:1", "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7::", "::2:3:4:5:6:7:8", "1::3:4:5:6:7:8",
		"1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8::", "::1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7", "1::2::3", ":::", ":::1", "1:::2", ":1", "1:", ":1:2:3:4:5:6:7", "1:2:3:4:5:6:7:",
		"12345::1", "::12345", "g::1", "1::2:g", "::1 ", " ::1", "::1.2.3", "::1.2.3.4.5", "::01.2.3.4", "::1.2.3.256",
		"1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5:6:7:1.2.3.4", "1:2:3:4:5::1.2.3.4", "1.2.3.4::", "1.2.3.4::1", "::1.2.3.4:1", "1:1.2.3.4:1", "1.2.3.4:5",
		"0:0:0:0:0:0:0:0", "0000:0000:0000:0000:0000:0000:0000:0000", "00000::", "::0000", "ffff::", "FFFF::",
		// neither
		"", ":", "::::", "host.example.com", "localhost", "[::1]", "1.2.3.4:53", "1.2.3.4/24", "::/0",
		"1.2.3.4\n", "::1\n", "\t::1", "\n1.2.3.4", "١.٢.٣.٤", "::١", "2001:db8::53:5353"
	];

	it("over the hand-picked table", () => {
		const bad = table.filter((s) => family(s) !== isIP(s)).map((s) => `${JSON.stringify(s)}: ours ${family(s)}, isIP ${isIP(s)}`);
		expect(bad).toEqual([]);
	});

	it("over a seeded generator of mutated literals", () => {
		const seed = 0x2c0ffee;
		let state = seed;
		const rand = () => {
			// mulberry32
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const pick = (list) => list[Math.floor(rand() * list.length)];
		const alphabet = "0123456789abcdefABCDEFgG:::...  -x";
		const seeds = table.filter((s) => s.length > 0);
		const mutate = (s) => {
			let out = s;
			const rounds = 1 + Math.floor(rand() * 3);
			for (let i = 0; i < rounds; i++) {
				const at = Math.floor(rand() * (out.length + 1));
				switch (Math.floor(rand() * 5)) {
					case 0: out = out.slice(0, at) + out.slice(at + 1); break;
					case 1: out = out.slice(0, at) + pick(alphabet) + out.slice(at); break;
					case 2: out = out.slice(0, at) + pick(alphabet) + out.slice(at + 1); break;
					case 3: out = out.slice(0, at) + out.slice(at, at + 1) + out.slice(at); break;
					default: {
						const other = Math.floor(rand() * (out.length + 1));
						out = out.slice(0, at) + out.slice(other, other + 2) + out.slice(at);
					}
				}
			}
			return out;
		};
		const bad = [];
		for (let i = 0; i < 6000; i++) {
			const s = mutate(pick(seeds));
			if (family(s) !== isIP(s)) bad.push(`${JSON.stringify(s)}: ours ${family(s)}, isIP ${isIP(s)}`);
		}
		expect(bad, `seed ${seed}`).toEqual([]);
	});

	it("refuses a zone id, which isForwarderAddress also refuses first", () => {
		expect(family("fe80::1%eth0")).toBe(0);
		expect(isForwarderAddress("fe80::1%eth0")).toBe(false);
	});
});

describe("isForwarderAddress", () => {
	it("takes bare v4 and v6, each with or without a port", () => {
		expect(isForwarderAddress("10.0.10.53")).toBe(true);
		expect(isForwarderAddress("10.0.10.53:5353")).toBe(true);
		expect(isForwarderAddress("2001:db8::53")).toBe(true);
		expect(isForwarderAddress("2001:db8::53:5353")).toBe(true);
		expect(isForwarderAddress("[2001:db8::53]:5353")).toBe(true);
		expect(isForwarderAddress("[2001:db8::53]")).toBe(true);
		expect(isForwarderAddress("::ffff:10.0.10.1")).toBe(true);
	});
	it("refuses a bracketed v4, a bad port, a hostname and a zone id", () => {
		expect(isForwarderAddress("[10.0.10.53]:53")).toBe(false);
		expect(isForwarderAddress("10.0.10.53:0")).toBe(false);
		expect(isForwarderAddress("10.0.10.53:65536")).toBe(false);
		expect(isForwarderAddress("[2001:db8::53]:0")).toBe(false);
		expect(isForwarderAddress("[2001:db8::53]:65536")).toBe(false);
		expect(isForwarderAddress("10.0.10.53:")).toBe(false);
		expect(isForwarderAddress("ns1.example.com")).toBe(false);
		expect(isForwarderAddress("ns1.example.com:53")).toBe(false);
		expect(isForwarderAddress("fe80::1%eth0")).toBe(false);
		expect(isForwarderAddress("[fe80::1%eth0]:53")).toBe(false);
	});
});
