/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/views-strip.test.vitest.mjs
 *	@Date: 2026-12-01T02:19:06-08:00 (1796120346)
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
 * @fileoverview `privateAddresses: "local"` and the stripped copies (CLDMV/digby#64 §10.4): when the zone holds at
 * least one private address, the compiler also builds `stripped[V]` for every variant — private A/AAAA rrsets
 * removed (only the private records inside a mixed rrset), SVCB/HTTPS hints REWRITTEN not dropped, an owner left
 * with no data dropped (it answers NXDOMAIN unless it has children, then it is an empty non-terminal), delegation,
 * glue and empty-non-terminal derivation run again on the stripped content. No private address → `stripped` is
 * null. `"everyone"` strips nothing. The serial and fingerprint cover `variants` only (§10.10). The private-range
 * fixture is the documentation ranges §17.2 names, passed as the compile's `privateRanges` option.
 */

// The REAL wire, captured into the seam before anything else evaluates — the private matcher compares wire-encoded
// bytes, and the fake answers ASCII text (see tests/helpers/real-wire.mjs; the realness guard refuses a stand-in).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone } from "../../src/lib/compiler.mjs";
import { TYPE, encodeRdataBytes } from "../../src/lib/codec.mjs";


/** The private-range fixture (§17.2): documentation ranges, one IPv4 and one IPv6. */
const RANGES = ["192.0.2.0/24", "2001:db8:1::/48"];

const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** A primary example.com. zone value with overrides. */
function zone(over = {}) {
	return { name: "example.com.", kind: "primary", soa: SOA, serialPolicy: "date", defaultTtl: 3600, disabled: false, ...over };
}

/** An rrset value in example.com. */
function rr(name, type, records, over = {}) {
	return { zone: "example.com.", name, type, view: over.view ?? null, ttl: over.ttl ?? null, records, comment: over.comment ?? null, source: over.source ?? "manual" };
}

const A = (address) => ({ address });
const AAAA = (address) => ({ address });
const NS = (target) => ({ target });
const SVCB = (priority, target, params) => ({ priority, target, params });

/** The records served at one name+type in one variant (or its stripped copy), or null. */
function served(map, variant, name, type) {
	return map?.[variant]?.nodes?.[name]?.rrsets?.[type]?.records ?? null;
}

/** Compile with the fixture table. */
function compile(rrsets, over = {}) {
	return compileZone(zone(over), rrsets, null, { now: 0, privateRanges: over.privateRanges ?? RANGES });
}

describe("privateAddresses and the stripped copies (§10.4)", () => {
	it("private A and AAAA rrsets are removed in the stripped copy; the variants keep them", () => {
		const snap = compile([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("www.example.com.", TYPE.A, [A("192.0.2.5")]),
			rr("v6.example.com.", TYPE.AAAA, [AAAA("2001:db8:1::5")])
		]);
		expect(served(snap.variants, "all", "www.example.com.", TYPE.A)).toEqual([A("192.0.2.5")]);
		expect(served(snap.stripped, "all", "www.example.com.", TYPE.A)).toBeNull();
		expect(served(snap.stripped, "all", "v6.example.com.", TYPE.AAAA)).toBeNull();
		expect(Object.keys(snap.stripped).sort()).toEqual(Object.keys(snap.variants).sort());
	});

	it("only the private records inside a mixed rrset are removed", () => {
		const snap = compile([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("www.example.com.", TYPE.A, [A("203.0.113.5"), A("192.0.2.5"), A("198.51.100.7")])
		]);
		expect(served(snap.variants, "all", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5"), A("192.0.2.5"), A("198.51.100.7")]);
		expect(served(snap.stripped, "all", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5"), A("198.51.100.7")]);
	});

	it("an owner left with no data is dropped — it answers NXDOMAIN unless it has children", () => {
		const snap = compile([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("www.example.com.", TYPE.A, [A("192.0.2.5")]),
			rr("parent.example.com.", TYPE.A, [A("192.0.2.6")]),
			rr("child.parent.example.com.", TYPE.A, [A("203.0.113.9")])
		]);
		expect(snap.stripped.all.nodes["www.example.com."]).toBeUndefined();
		// parent has children with data: it stays as an empty non-terminal.
		expect(snap.stripped.all.nodes["parent.example.com."]).toMatchObject({ ent: true, rrsets: {} });
	});

	it("SVCB and HTTPS hints are rewritten, not dropped — a private hint is removed, an emptied hint param goes, the record stays", () => {
		const snap = compile([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("svcb.example.com.", 64, [SVCB(1, "svc.example.com.", [{ key: 3, value: 53 }, { key: 4, value: ["192.0.2.5", "203.0.113.5"] }, { key: 6, value: ["2001:db8:1::5"] }])]),
			rr("https.example.com.", 65, [SVCB(1, "svc.example.com.", [{ key: 4, value: ["192.0.2.5"] }])])
		]);
		const svcb = served(snap.stripped, "all", "svcb.example.com.", 64);
		expect(svcb).toEqual([SVCB(1, "svc.example.com.", [{ key: 3, value: 53 }, { key: 4, value: ["203.0.113.5"] }])]);
		// Every hint gone: the record itself stays, the emptied params list with it.
		expect(served(snap.stripped, "all", "https.example.com.", 65)).toEqual([SVCB(1, "svc.example.com.", [])]);
		// The variants keep the records whole.
		expect(served(snap.variants, "all", "svcb.example.com.", 64)).toEqual([SVCB(1, "svc.example.com.", [{ key: 3, value: 53 }, { key: 4, value: ["192.0.2.5", "203.0.113.5"] }, { key: 6, value: ["2001:db8:1::5"] }])]);
	});

	it("delegation and glue derivation run again on the stripped content — private glue goes, the cut stays", () => {
		const snap = compile([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("sub.example.com.", TYPE.NS, [NS("ns1.sub.example.com.")]),
			rr("ns1.sub.example.com.", TYPE.A, [A("192.0.2.53")])
		]);
		expect(snap.variants.all.nodes["sub.example.com."]).toMatchObject({ delegation: true });
		expect(snap.variants.all.nodes["ns1.sub.example.com."].glue).toBe(true); // node-level glue below the cut
		// The private glue is gone in the stripped copy and its node with it; the delegation stands, and the
		// re-derived glue marks the survivors below the cut.
		expect(snap.stripped.all.nodes["ns1.sub.example.com."]).toBeUndefined();
		expect(snap.stripped.all.nodes["sub.example.com."]).toMatchObject({ delegation: true });
	});

	it("a hint emptied by the strip is dropped from `mandatory` too — the record the server encodes stays valid (MF5)", () => {
		const https = (params) => ({ priority: 1, target: "svc.example.com.", params });
		const snap = compile([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			// mandatory names ONLY ipv4hint: emptied by the strip, so mandatory goes with it.
			rr("svc.example.com.", 65, [https([{ key: 0, value: [4] }, { key: 4, value: ["192.0.2.5"] }])]),
			// mandatory names ipv4hint AND port: the port survives, so the key list keeps it.
			rr("alpn.example.com.", 65, [https([{ key: 0, value: [3, 4] }, { key: 3, value: 53 }, { key: 4, value: ["192.0.2.5"] }])])
		]);
		const stripped = snap.stripped.all.nodes["svc.example.com."].rrsets[65].records[0];
		expect(stripped.params).toEqual([]); // the emptied hint AND the mandatory that named it are both gone
		expect(() => encodeRdataBytes(65, stripped)).not.toThrow();
		const kept = snap.stripped.all.nodes["alpn.example.com."].rrsets[65].records[0];
		expect(kept.params).toEqual([{ key: 0, value: [3] }, { key: 3, value: 53 }]);
		expect(() => encodeRdataBytes(65, kept)).not.toThrow();
	});

	it("a tagged private address counts — the zone strips, and each tagged variant gets its stripped copy", () => {
		const snap = compile([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })
		]);
		expect(served(snap.stripped, "lan", "www.example.com.", TYPE.A)).toBeNull();
		// The all variant holds no address at all, but the zone strips: every variant gets a copy.
		expect(Object.keys(snap.stripped).sort()).toEqual(["all", "lan"]);
	});

	it("no private address → stripped is null", () => {
		const snap = compile([rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("203.0.113.5")])]);
		expect(snap.stripped).toBeNull();
	});

	it("privateAddresses \"everyone\" strips nothing", () => {
		const snap = compile([rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")])], { privateAddresses: "everyone" });
		expect(snap.stripped).toBeNull();
	});

	it("an empty private table strips nothing — no address can match it", () => {
		const snap = compile([rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")])], { privateRanges: [] });
		expect(snap.stripped).toBeNull();
	});

	it("the serial and fingerprint cover variants only — a privateRanges change strips differently without a bump (§10.10)", () => {
		const rrsets = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")])];
		const first = compile(rrsets, { privateRanges: ["192.0.2.0/24"] });
		const second = compileZone(zone(), rrsets, { serial: first.serial, fingerprint: first.fingerprint }, { now: 0, privateRanges: ["203.0.113.0/24"] });
		expect(second.serial).toBe(first.serial);
		expect(second.fingerprint).toBe(first.fingerprint);
		// But the stripped copy differs: under the new table the address is no longer private, so nothing strips.
		expect(second.stripped).toBeNull();
	});
});
