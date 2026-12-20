/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/compiler.test.vitest.mjs
 *	@Date: 2026-11-22T09:47:45-08:00 (1795369665)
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
 * @fileoverview The zone compiler's suite: every rule of docs/snapshot.md, fixture-driven. Zone and rrset values are
 * constructed inline as JS values — parsing master-file text is the reader's job, not this suite's. The `date` serial
 * tests pin the clock through `compileZone`'s `now` option so the suite is deterministic.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { below, compileZone, DEFAULT_TTL, IMPLICIT_VIEW, isForwarderAddress, zoneFingerprint } from "../../src/lib/compiler.mjs";
import { TYPE, isWireError, setWire } from "../../src/lib/codec.mjs";
import { fakeWire } from "../helpers/fake-wire.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

/** 2026-11-22, pinned for every `date` serial test. */
const NOW = new Date(Date.UTC(2026, 10, 22));

const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026112200, refresh: 7200, retry: 900, expire: 1209600, minimum: 86400 };

/**
 * An example.com. zone value with overrides.
 * @param {object} [over]
 * @returns {object}
 */
function exampleZone(over = {}) {
	return { name: "example.com.", kind: "primary", views: ["lan", "tailnet"], soa: SOA, serialPolicy: "date", defaultTtl: 3600, disabled: false, ...over };
}

/**
 * An rrset value in example.com.
 * @param {string} name
 * @param {string} type
 * @param {unknown[]} records
 * @param {{ view?: string|null, ttl?: number|null, source?: string, comment?: string|null, zone?: string }} [over]
 * @returns {object}
 */
function rr(name, type, records, over = {}) {
	return { zone: over.zone ?? "example.com.", name, type, view: over.view ?? null, ttl: over.ttl ?? null, records, comment: over.comment ?? null, source: over.source ?? "manual" };
}

const A = (address) => ({ address });
const NS = (ns) => ({ ns });
const PTR = (ptr) => ({ ptr });
const CNAME = (target) => ({ target });

/**
 * Assert `fn` refuses with exactly `code`, and (optionally) carries the context fields.
 * @param {() => unknown} fn
 * @param {string} code
 * @param {{ zone?: string, owner?: string, view?: string|null, type?: string }} [ctx]
 */
function expectRefusal(fn, code, ctx = {}) {
	let err;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	expect(err, `expected a refusal, got a snapshot`).toBeInstanceOf(ZoneError);
	expect(err.code).toBe(code);
	for (const [k, v] of Object.entries(ctx)) expect(err[k], `context ${k}`).toBe(v);
}

/**
 * Assert a value and everything under it is frozen.
 * @param {unknown} v
 */
function assertDeepFrozen(v) {
	if (v === null || typeof v !== "object") return;
	if (v instanceof Uint8Array) return; // typed arrays cannot freeze elements — by convention read-only
	expect(Object.isFrozen(v)).toBe(true);
	for (const k of Object.keys(v)) assertDeepFrozen(v[k]);
}

describe("apex requirements", () => {
	it("refuses a zone with no soa rdata", () => {
		expectRefusal(() => compileZone(exampleZone({ soa: undefined }), [], null, { now: NOW }), ZoneErrorCode.APEX_SOA_REQUIRED, { zone: "example.com." });
	});

	it("refuses a zone with no NS at its apex", () => {
		expectRefusal(() => compileZone(exampleZone(), [rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])], null, { now: NOW }), ZoneErrorCode.APEX_NS_REQUIRED, { zone: "example.com." });
	});

	it("accepts a zone whose apex NS comes from an rrset and synthesizes the SOA from zone.soa", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])], null, { now: NOW });
		expect(snap.soa.records).toEqual([SOA]);
		expect(snap.soa.ttl).toBe(3600);
		expect(snap.variants.all.nodes["example.com."].rrsets[TYPE.SOA].records).toEqual([SOA]);
	});

	it("ignores SOA-typed rrsets on input (the SOA lives on the zone value)", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("example.com.", TYPE.SOA, [{ mname: "evil.", rname: "e.", serial: 1, refresh: 1, retry: 1, expire: 1, minimum: 1 }])], null, { now: NOW });
		expect(snap.soa.records).toEqual([SOA]);
	});
});

describe("zone value validation", () => {
	it("threads a wire parse failure underneath as cause (the fake's RELATIVE_NAME refusal)", () => {
		let err;
		try {
			compileZone(exampleZone({ name: "example.com" }), [], null, { now: NOW });
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(ZoneError);
		expect(err.code).toBe(ZoneErrorCode.BAD_ZONE);
		expect(isWireError(err.cause)).toBe(true);
	});

	it("refuses an unknown kind", () => {
		expectRefusal(() => compileZone(exampleZone({ kind: "tertiary" }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("refuses an unknown serialPolicy", () => {
		expectRefusal(() => compileZone(exampleZone({ serialPolicy: "moon" }), [], null, { now: NOW }), ZoneErrorCode.BAD_SERIAL_POLICY);
	});

	it("ignores a stored `views` field whatever its shape — the record model drops it, the compiler never reads it (CLDMV/digby#64)", () => {
		const snap = compileZone(exampleZone({ views: ["lan", "lan"] }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])], null, { now: NOW });
		expect(Object.keys(snap.variants)).toEqual([IMPLICIT_VIEW]);
	});

	it("refuses an rrset tagged a name that is not a view name (ZR-1)", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { view: "Lan" })];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_VIEW, { view: "Lan" });
	});

	it("accepts a grammar-valid tag on a zone that lists no views — the tag-must-be-listed rule is gone (CLDMV/digby#64)", () => {
		const snap = compileZone(exampleZone({ views: undefined }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.1")], { view: "lan" })], null, { now: NOW });
		expect(Object.keys(snap.variants).sort()).toEqual(["all", "lan"]);
	});

	it("refuses an rrset outside the zone", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("other.example.", TYPE.A, [A("192.0.2.1")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_OWNER, { owner: "other.example." });
	});

	it("refuses an rrset claiming another zone", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { zone: "other.example." })];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_OWNER);
	});

	it("refuses a malformed zone claim as BAD_OWNER — the wire failure underneath as cause, never raw", () => {
		// The zone-claim check folds rr.zone through the seam; a name that does not parse must surface as the
		// compiler's own BAD_OWNER (errors.mjs: nothing but a ZoneError escapes the public functions), with the
		// codec refusal as cause.
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { zone: "not-absolute" })];
		let err;
		try {
			compileZone(exampleZone(), rs, null, { now: NOW });
		} catch (e) {
			err = e;
		}
		expect(err, "expected a refusal, got a snapshot").toBeInstanceOf(ZoneError);
		expect(err.code).toBe(ZoneErrorCode.BAD_OWNER);
		expect(isWireError(err.cause)).toBe(true);
	});

	it("refuses a bad ttl", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { ttl: -5 })];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_TTL);
	});

	it("refuses an rrset with no records", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_RECORD);
	});

	it("refuses an unknown source", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { source: "dns" })];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_SOURCE);
	});

	it("refuses a mnemonic string where a type number belongs (types are numeric)", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", "A", [A("192.0.2.1")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_RECORD);
	});

	it("refuses a type number out of the 0-65535 range", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", 65536, [A("192.0.2.1")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_RECORD);
	});
});

describe("wildcards", () => {
	it("accepts a leftmost wildcard and stores it under its literal name", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("*.labs.example.com.", TYPE.A, [A("192.0.2.100")])];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		expect(snap.variants.all.nodes["*.labs.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.100")]);
	});

	it("refuses a `*` in a non-first label", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("foo.*.example.com.", TYPE.A, [A("192.0.2.1")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_WILDCARD, { owner: "foo.*.example.com." });
	});

	it("refuses a `*` inside a label", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("ab*d.example.com.", TYPE.A, [A("192.0.2.1")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_WILDCARD);
	});

	it("refuses a second `*` anywhere", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("*.*.example.com.", TYPE.A, [A("192.0.2.1")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.BAD_WILDCARD);
	});
});

describe("CNAME rules", () => {
	it("refuses a CNAME at the apex", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("example.com.", TYPE.CNAME, [CNAME("gw.example.com.")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.CNAME_AT_APEX);
	});

	it("refuses a CNAME beside other data in the same view", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.CNAME, [CNAME("gw.example.com.")], { view: "lan" }),
			rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan" })
		];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.CNAME_COEXISTENCE, { view: "lan" });
	});

	it("accepts a CNAME in one variant and other data in another", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.CNAME, [CNAME("gw.example.com.")], { view: "lan" }),
			rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "tailnet" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		expect(snap.variants.lan.nodes["app.example.com."].rrsets[TYPE.CNAME].records).toEqual([CNAME("gw.example.com.")]);
		expect(snap.variants.tailnet.nodes["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.2")]);
	});

	it("refuses two CNAME records for one name in one variant (two rrsets with the same tag)", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.CNAME, [CNAME("gw.example.com.")], { view: "lan" }),
			rr("app.example.com.", TYPE.CNAME, [CNAME("app2.example.com.")], { view: "lan" })
		];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.CNAME_MULTIPLE);
	});

	it("a tagged CNAME and an untagged CNAME at one name compile — the tagged one is the more specific match (CLDMV/digby#64)", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.CNAME, [CNAME("gw.example.com.")], { view: null }),
			rr("app.example.com.", TYPE.CNAME, [CNAME("app2.example.com.")], { view: "lan" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		expect(snap.variants.lan.nodes["app.example.com."].rrsets[TYPE.CNAME].records).toEqual([CNAME("app2.example.com.")]);
		expect(snap.variants.all.nodes["app.example.com."].rrsets[TYPE.CNAME].records).toEqual([CNAME("gw.example.com.")]);
	});

	it("refuses one CNAME rrset carrying two records", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("app.example.com.", TYPE.CNAME, [CNAME("gw.example.com."), CNAME("app2.example.com.")])];
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.CNAME_MULTIPLE);
	});

	it("refuses a manual CNAME beside a sourced A: the override is name+type, so cross-type shadowing surfaces as a refusal", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan", source: "machines" }),
			rr("app.example.com.", TYPE.CNAME, [CNAME("gw.example.com.")], { view: "lan" })
		];
		// The manual CNAME and the sourced A are different name+type groups — neither overrides the other, and
		// CNAME coexistence then refuses the view. The sourced A must be removed through record.set/remove first.
		expectRefusal(() => compileZone(exampleZone(), rs, null, { now: NOW }), ZoneErrorCode.CNAME_COEXISTENCE, { view: "lan" });
	});

	it("manual CNAME drops a sourced CNAME for the same name+type in the same view", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.CNAME, [CNAME("old-target.example.com.")], { view: "lan", source: "machines" }),
			rr("app.example.com.", TYPE.CNAME, [CNAME("gw.example.com.")], { view: "lan" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		const node = snap.variants.lan.nodes["app.example.com."];
		expect(Object.keys(node.rrsets)).toEqual([String(TYPE.CNAME)]);
		expect(node.rrsets[TYPE.CNAME].records).toEqual([CNAME("gw.example.com.")]);
		expect(node.rrsets[TYPE.CNAME].source).toBe("manual");
	});
});

describe("empty non-terminals", () => {
	it("marks a name with no records of its own but with descendants as an ENT", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("deep.labs.example.com.", TYPE.A, [A("192.0.2.101")])];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		const labs = snap.variants.all.nodes["labs.example.com."];
		expect(labs.ent).toBe(true);
		expect(labs.rrsets).toEqual({});
		expect(labs.delegation).toBe(false);
	});

	it("does not mark the apex as an ENT", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])], null, { now: NOW });
		expect(snap.variants.all.nodes["example.com."].ent).toBe(false);
	});

	it("does not add ENTs at or below a zone cut", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("sub.example.com.", TYPE.NS, [NS("ns1.sub.example.com.")]),
			rr("x.sub.example.com.", TYPE.A, [A("192.0.2.54")])
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		const x = snap.variants.all.nodes["x.sub.example.com."];
		expect(x.ent).toBe(false);
		expect(x.glue).toBe(true); // below the cut: glue-only territory, not an ENT
	});
});

describe("delegation and glue", () => {
	const rs = [
		rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
		rr("sub.example.com.", TYPE.NS, [NS("ns1.sub.example.com.")], { ttl: 86400 }),
		rr("ns1.sub.example.com.", TYPE.A, [A("192.0.2.53")], { ttl: 86400 })
	];

	it("marks a non-apex name with NS as a zone cut and keeps its NS served", () => {
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		const sub = snap.variants.all.nodes["sub.example.com."];
		expect(sub.delegation).toBe(true);
		expect(sub.rrsets[TYPE.NS].records).toEqual([NS("ns1.sub.example.com.")]);
	});

	it("includes the delegation's address records marked as glue", () => {
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		const ns1 = snap.variants.all.nodes["ns1.sub.example.com."];
		expect(ns1.glue).toBe(true); // below the cut: node-level glue
		expect(ns1.rrsets[TYPE.A].records).toEqual([A("192.0.2.53")]);
		expect(ns1.rrsets[TYPE.A].glue).toBeUndefined(); // rrset-level glue is only on A/AAAA AT the cut name
	});

	it("marks A and AAAA glue at the cut name itself", () => {
		const withAddresses = [
			...rs,
			rr("sub.example.com.", TYPE.A, [A("192.0.2.250")]),
			rr("sub.example.com.", TYPE.AAAA, [{ address: "2001:db8::250" }])
		];
		const snap = compileZone(exampleZone(), withAddresses, null, { now: NOW });
		const sub = snap.variants.all.nodes["sub.example.com."];
		expect(sub.rrsets[TYPE.A].glue).toBe(true);
		expect(sub.rrsets[TYPE.AAAA].glue).toBe(true);
		expect(sub.rrsets[TYPE.NS].glue).toBeUndefined(); // only addresses are glue
	});

	it("compiles glue per variant like any other data", () => {
		const lanOnly = [...rs.slice(0, 2), rr("ns1.sub.example.com.", TYPE.A, [A("192.0.2.53")], { view: "lan" })];
		const snap = compileZone(exampleZone(), lanOnly, null, { now: NOW });
		expect(snap.variants.lan.nodes["ns1.sub.example.com."].glue).toBe(true); // node-level glue below the cut
		expect(snap.variants.all.nodes["ns1.sub.example.com."]).toBeUndefined();
	});
});

describe("per-view compilation and overrides", () => {
	it("propagates view-null rrsets into every variant", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan" }), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])], null, { now: NOW });
		for (const view of Object.keys(snap.variants)) {
			expect(snap.variants[view].nodes["gw.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.1")]);
		}
	});

	it("keeps a view-scoped rrset out of the all variant — the server serves `variants[V] ?? variants.all`", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan" })], null, { now: NOW });
		expect(snap.variants.lan.nodes["app.example.com."]).toBeDefined();
		expect(snap.variants.all.nodes["app.example.com."]).toBeUndefined();
	});

	it("manual drops the sourced rrset with the same tag, and nothing leaks into the all variant", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.A, [A("192.0.2.9")], { view: "lan", source: "machines" }),
			rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan", source: "manual" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		expect(snap.variants.lan.nodes["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.2")]);
		expect(snap.variants.lan.nodes["app.example.com."].rrsets[TYPE.A].source).toBe("manual");
		expect(snap.variants.all.nodes["app.example.com."]).toBeUndefined();
	});

	it("a manual record tagged view A DOES override the sourced record tagged null in that view — the override (CLDMV/digby#64)", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.A, [A("192.0.2.9")], { view: null, source: "machines" }),
			rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan", source: "manual" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		expect(snap.variants.lan.nodes["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.2")]);
		expect(snap.variants.all.nodes["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.9")]);
	});

	it("a manual record tagged null overrides the sourced record tagged null in every variant", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.A, [A("192.0.2.9")], { view: null, source: "machines" }),
			rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: null, source: "manual" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		for (const view of Object.keys(snap.variants)) {
			expect(snap.variants[view].nodes["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.2")]);
		}
	});

	it("a manual record tagged view A does NOT override a sourced record tagged view B — different variants", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("app.example.com.", TYPE.A, [A("192.0.2.9")], { view: "tailnet", source: "machines" }),
			rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan", source: "manual" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		expect(snap.variants.lan.nodes["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.2")]);
		expect(snap.variants.tailnet.nodes["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.9")]);
	});

	it("merges surviving same-name+type rrsets within one tag: records concatenate, first explicit ttl wins, first comment wins", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("pool.example.com.", TYPE.A, [A("192.0.2.10")], { view: "lan", ttl: 120, comment: "from machines", source: "machines" }),
			rr("pool.example.com.", TYPE.A, [A("192.0.2.11")], { view: "lan", comment: "lan box", source: "acme" })
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		const pool = snap.variants.lan.nodes["pool.example.com."].rrsets[TYPE.A];
		expect(pool.records).toEqual([A("192.0.2.10"), A("192.0.2.11")]);
		expect(pool.ttl).toBe(120);
		expect(pool.comment).toBe("from machines");
		expect(pool.source).toBe("machines"); // no manual entry survived — the first entry's source
	});

	it("uses the zone defaultTtl for rrsets with a null ttl", () => {
		const snap = compileZone(exampleZone({ defaultTtl: 900 }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { ttl: null })], null, { now: NOW });
		expect(snap.variants.all.nodes["gw.example.com."].rrsets[TYPE.A].ttl).toBe(900);
		expect(DEFAULT_TTL).toBe(3600); // the fallback when the zone has no defaultTtl either
	});

	it("folds owner-name case: one node per case-insensitive name", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("App.Example.com.", TYPE.A, [A("192.0.2.2")]),
			rr("app.example.com.", TYPE.A, [A("192.0.2.9")])
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		const node = snap.variants.all.nodes["app.example.com."];
		expect(node.rrsets[TYPE.A].records).toEqual([A("192.0.2.2"), A("192.0.2.9")]);
		expect(Object.keys(snap.variants.all.nodes).filter((k) => k.startsWith("app."))).toEqual(["app.example.com."]);
	});

	it("compiles a zone with no tagged rrsets into the single all variant", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])], null, { now: NOW });
		expect(Object.keys(snap.variants)).toEqual([IMPLICIT_VIEW]);
		expect(snap.variants[IMPLICIT_VIEW].nodes["gw.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.1")]);
	});
});

describe("serial", () => {
	const base = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])];

	it("date policy: first compile is YYYYMMDD01 for the pinned day", () => {
		const snap = compileZone(exampleZone(), base, null, { now: NOW });
		expect(snap.serial).toBe(2026112201);
	});

	it("date policy: same day as the previous serial bumps NN", () => {
		const first = compileZone(exampleZone(), base, null, { now: NOW });
		const again = compileZone(exampleZone(), [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], first, { now: NOW });
		expect(again.serial).toBe(2026112202);
	});

	it("date policy: a previous serial from another day starts today at 01", () => {
		const previous = { serial: 2026112107, variants: {} };
		const snap = compileZone(exampleZone(), base, previous, { now: NOW });
		expect(snap.serial).toBe(2026112201);
	});

	it("date policy: NN saturating at 99 rolls to tomorrow at 01", () => {
		const previous = { serial: 2026112299, variants: {} };
		const snap = compileZone(exampleZone(), [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], previous, { now: NOW });
		expect(snap.serial).toBe(2026112301);
	});

	it("date policy: monotonic guard — a candidate at or below the previous serial becomes previous + 1", () => {
		const previous = { serial: 2027010101, variants: {} }; // a serial from the future relative to the pinned clock
		const snap = compileZone(exampleZone(), [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], previous, { now: NOW });
		expect(snap.serial).toBe(2027010102);
	});

	it("increment policy: previous + 1, and 1 with no previous", () => {
		const zone = exampleZone({ serialPolicy: "increment" });
		expect(compileZone(zone, base, null, { now: NOW }).serial).toBe(1);
		const first = compileZone(zone, base, null, { now: NOW });
		expect(compileZone(zone, [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], first, { now: NOW }).serial).toBe(2);
	});

	it("the serial is a 32-bit space (RFC 1982): increment at 2^32-1 wraps to 0, not 2^32", () => {
		const zone = exampleZone({ serialPolicy: "increment" });
		const atTop = { serial: 4294967295, variants: {} };
		const snap = compileZone(zone, [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], atTop, { now: NOW });
		expect(snap.serial).toBe(0);
	});

	it("increment one below the top does not wrap yet", () => {
		const zone = exampleZone({ serialPolicy: "increment" });
		const snap = compileZone(zone, [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], { serial: 4294967294, variants: {} }, { now: NOW });
		expect(snap.serial).toBe(4294967295);
	});

	it("unchanged content at the top of the space keeps the serial — no wrap without a bump", () => {
		const zone = exampleZone({ serialPolicy: "increment" });
		const first = compileZone(zone, base, null, { now: NOW });
		// Same views as the previous snapshot, serial parked at the top of the space: unchanged content keeps it.
		const atTop = { ...first, serial: 4294967295 };
		const snap = compileZone(zone, base, atTop, { now: NOW });
		expect(snap.serial).toBe(4294967295);
	});

	it("date policy: the monotonic guard's bump past 2^32-1 wraps to 0 too", () => {
		// An increment-era serial larger than today's date form: the guard bumps prev + 1, which wraps.
		const snap = compileZone(exampleZone(), [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], { serial: 4294967295, variants: {} }, { now: NOW });
		expect(snap.serial).toBe(0);
	});

	it("a serial is never emitted past 2^32-1", () => {
		const zone = exampleZone({ serialPolicy: "increment" });
		for (const previous of [0, 1, 4294967294, 4294967295]) {
			const snap = compileZone(zone, [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], { serial: previous, variants: {} }, { now: NOW });
			expect(snap.serial).toBeGreaterThanOrEqual(0);
			expect(snap.serial).toBeLessThanOrEqual(4294967295);
		}
	});

	it("no bump when the content is unchanged", () => {
		const first = compileZone(exampleZone(), base, null, { now: NOW });
		const again = compileZone(exampleZone(), [...base], first, { now: NOW });
		expect(again.serial).toBe(first.serial);
	});

	it("bumps when a record's ttl changes", () => {
		const first = compileZone(exampleZone(), base, null, { now: NOW });
		const changed = [base[0], rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { ttl: 60 })];
		expect(compileZone(exampleZone(), changed, first, { now: NOW }).serial).toBe(first.serial + 1);
	});

	it("bumps when a record's rdata changes", () => {
		const first = compileZone(exampleZone(), base, null, { now: NOW });
		const changed = [base[0], rr("gw.example.com.", TYPE.A, [A("192.0.2.254")])];
		expect(compileZone(exampleZone(), changed, first, { now: NOW }).serial).toBe(first.serial + 1);
	});

	it("bumps when a record is added or removed, or a variant's membership changes", () => {
		const first = compileZone(exampleZone(), base, null, { now: NOW });
		const removed = [base[0]];
		expect(compileZone(exampleZone(), removed, first, { now: NOW }).serial).toBe(first.serial + 1);
	});

	it("no bump on a comment-only change", () => {
		const first = compileZone(exampleZone(), base, null, { now: NOW });
		const commented = [base[0], rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { comment: "the gateway" })];
		const again = compileZone(exampleZone(), commented, first, { now: NOW });
		expect(again.serial).toBe(first.serial);
		expect(again.variants.all.nodes["gw.example.com."].rrsets[TYPE.A].comment).toBe("the gateway");
	});

	it("serial is per zone, so a change in ANY variant bumps it once", () => {
		const first = compileZone(exampleZone(), base, null, { now: NOW });
		const tailnetChange = [...base, rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "tailnet" })];
		expect(compileZone(exampleZone(), tailnetChange, first, { now: NOW }).serial).toBe(first.serial + 1);
	});
});

describe("disabled zones", () => {
	it("compile to a snapshot marked disabled with no content, serial standing still", () => {
		const previous = { serial: 2026112207, variants: {} };
		const snap = compileZone(exampleZone({ disabled: true }), [rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])], previous, { now: NOW });
		expect(snap.disabled).toBe(true);
		expect(snap.variants).toEqual({});
		expect(snap.soa).toBeNull();
		expect(snap.serial).toBe(2026112207);
	});

	it("first compile of a disabled zone uses the policy base", () => {
		const snap = compileZone(exampleZone({ disabled: true, serialPolicy: "increment" }), [], null, { now: NOW });
		expect(snap.serial).toBe(1);
	});
});

describe("freezing", () => {
	it("deep-freezes the snapshot", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])], null, { now: NOW });
		assertDeepFrozen(snap);
	});

	it("mutating the snapshot throws (the suite runs strict)", () => {
		const snap = compileZone(exampleZone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])], null, { now: NOW });
		expect(() => { snap.serial = 1; }).toThrow(TypeError);
		expect(() => { snap.variants.all.nodes["example.com."].rrsets[TYPE.NS].records.push(NS("evil.")); }).toThrow(TypeError);
	});
});

describe("fixture: example.com.", () => {
	const zone = exampleZone();
	const rrsets = [
		rr("example.com.", TYPE.NS, [NS("ns1.example.com."), NS("ns2.example.com.")], { ttl: 86400 }),
		rr("gw.example.com.", TYPE.A, [A("192.0.2.1")]),
		rr("app.example.com.", TYPE.A, [A("192.0.2.2")], { view: "lan", ttl: 300, source: "manual", comment: "app box" }),
		rr("app.example.com.", TYPE.A, [A("192.0.2.9")], { source: "machines" }),
		rr("sub.example.com.", TYPE.NS, [NS("ns1.sub.example.com.")], { ttl: 86400 }),
		rr("ns1.sub.example.com.", TYPE.A, [A("192.0.2.53")], { ttl: 86400 }),
		rr("*.labs.example.com.", TYPE.A, [A("192.0.2.100")]),
		rr("deep.labs.example.com.", TYPE.A, [A("192.0.2.101")])
	];

	const snap = compileZone(zone, rrsets, null, { now: NOW });

	it("carries the zone metadata", () => {
		expect(snap.zone).toBe("example.com.");
		expect(snap.kind).toBe("primary");
		expect(snap.disabled).toBe(false);
		expect(snap.serial).toBe(2026112201);
		expect(snap.defaultTtl).toBe(3600);
		expect(Object.keys(snap.variants)).toEqual(["all", "lan"]); // the all variant first, then the tags sorted
	});

	it("serves the apex SOA and NS in every variant", () => {
		for (const view of Object.keys(snap.variants)) {
			const apex = snap.variants[view].nodes["example.com."];
			expect(apex.rrsets[TYPE.SOA].records).toEqual([SOA]);
			expect(apex.rrsets[TYPE.NS].records).toEqual([NS("ns1.example.com."), NS("ns2.example.com.")]);
		}
	});

	it("compiles the lan variant with the override (the lan-tagged manual A replaces the untagged machines A), the delegation, glue, wildcard and ENT", () => {
		const lan = snap.variants.lan.nodes;
		expect(lan["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.2")]);
		expect(lan["app.example.com."].rrsets[TYPE.A].source).toBe("manual");
		expect(lan["sub.example.com."].delegation).toBe(true);
		expect(lan["ns1.sub.example.com."].glue).toBe(true); // node-level glue below the cut
		expect(lan["*.labs.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.100")]);
		expect(lan["labs.example.com."].ent).toBe(true);
		expect(lan["gw.example.com."].rrsets[TYPE.A].ttl).toBe(3600);
	});

	it("compiles the all variant with the untagged data — what a view with no tags here (tailnet) serves", () => {
		const all = snap.variants.all.nodes;
		expect(all["app.example.com."].rrsets[TYPE.A].records).toEqual([A("192.0.2.9")]);
		expect(all["app.example.com."].rrsets[TYPE.A].source).toBe("machines");
		expect(all["sub.example.com."].delegation).toBe(true);
		expect(all["labs.example.com."].ent).toBe(true);
	});
});

describe("below — the zone-cut suffix test", () => {
	it("matches label boundaries, not a raw string suffix", () => {
		expect(below("x.b.example.", "b.example.")).toBe(true);
		expect(below("b.example.", "b.example.")).toBe(false); // the cut itself is not below it
		expect(below("x.a.example.", "b.example.")).toBe(false);
	});

	it("an escaped dot inside a label is label content — `a\\.b.example.` is NOT below the cut `b.example.`", () => {
		// The label "a.b" ends where the cut's first label would begin, so a plain string suffix test calls the
		// name "below" the cut and would wrongly mark the node glue (export.md's `router\.point` case).
		expect(below("a\\.b.example.", "b.example.")).toBe(false);
		expect(below("y.a\\.b.example.", "b.example.")).toBe(false);
		expect(below("a\\.b.example.", "a\\.b.example.")).toBe(false); // the cut itself is not below it
		expect(below("y.a\\.b.example.", "a\\.b.example.")).toBe(true);
		expect(below("z.y.a\\.b.example.", "a\\.b.example.")).toBe(true);
	});
});

describe("fixture: reverse zones", () => {
	const soa0 = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026112200, refresh: 7200, retry: 900, expire: 1209600, minimum: 86400 };

	it("compiles 2.0.192.in-addr.arpa with PTR records into the implicit view", () => {
		const zone = { name: "2.0.192.in-addr.arpa.", kind: "primary", soa: soa0, serialPolicy: "date", defaultTtl: 3600, disabled: false };
		const rrsets = [
			rr("2.0.192.in-addr.arpa.", TYPE.NS, [NS("ns1.example.com.")], { zone: "2.0.192.in-addr.arpa." }),
			rr("1.2.0.192.in-addr.arpa.", TYPE.PTR, [PTR("gw.example.com.")], { zone: "2.0.192.in-addr.arpa." }),
			rr("2.2.0.192.in-addr.arpa.", TYPE.PTR, [PTR("app.example.com.")], { zone: "2.0.192.in-addr.arpa." })
		];
		const snap = compileZone(zone, rrsets, null, { now: NOW });
		expect(snap.zone).toBe("2.0.192.in-addr.arpa.");
		expect(snap.serial).toBe(2026112201);
		const nodes = snap.variants[IMPLICIT_VIEW].nodes;
		expect(nodes["1.2.0.192.in-addr.arpa."].rrsets[TYPE.PTR].records).toEqual([PTR("gw.example.com.")]);
		expect(nodes["2.2.0.192.in-addr.arpa."].rrsets[TYPE.PTR].records).toEqual([PTR("app.example.com.")]);
		expect(nodes["2.0.192.in-addr.arpa."].rrsets[TYPE.SOA].records).toEqual([soa0]);
	});

	it("compiles 100.51.198.in-addr.arpa independently with its own contents", () => {
		const zone = { name: "100.51.198.in-addr.arpa.", kind: "primary", soa: soa0, serialPolicy: "date", defaultTtl: 3600, disabled: false };
		const rrsets = [
			rr("100.51.198.in-addr.arpa.", TYPE.NS, [NS("ns1.example.com.")], { zone: "100.51.198.in-addr.arpa." }),
			rr("2.100.51.198.in-addr.arpa.", TYPE.PTR, [PTR("upstairs.example.com.")], { zone: "100.51.198.in-addr.arpa." })
		];
		const snap = compileZone(zone, rrsets, null, { now: NOW });
		const nodes = snap.variants[IMPLICIT_VIEW].nodes;
		expect(nodes["2.100.51.198.in-addr.arpa."].rrsets[TYPE.PTR].records).toEqual([PTR("upstairs.example.com.")]);
		expect(nodes["100.51.198.in-addr.arpa."].rrsets[TYPE.SOA].records).toEqual([soa0]);
		expect(nodes["1.2.0.192.in-addr.arpa."]).toBeUndefined(); // belongs to the other reverse zone
	});

	it("an out-of-zone PTR is refused", () => {
		const zone = { name: "100.51.198.in-addr.arpa.", kind: "primary", soa: soa0, serialPolicy: "date", defaultTtl: 3600, disabled: false };
		const rrsets = [rr("100.51.198.in-addr.arpa.", TYPE.NS, [NS("ns1.example.com.")], { zone: "100.51.198.in-addr.arpa." }), rr("2.2.0.192.in-addr.arpa.", TYPE.PTR, [PTR("x.example.com.")])];
		expectRefusal(() => compileZone(zone, rrsets, null, { now: NOW }), ZoneErrorCode.BAD_OWNER);
	});
});

describe("zone value validation — the structured shapes (the r2 review's S3/M4)", () => {
	it("refuses a zone that is not an object, and one with no name", () => {
		expectRefusal(() => compileZone(null, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone({ kind: "primary", soa: SOA }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("ignores a stored `views` field of any shape (CLDMV/digby#64)", () => {
		const ns = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])];
		expect(compileZone(exampleZone({ views: "x" }), ns, null, { now: NOW }).variants[IMPLICIT_VIEW]).toBeDefined();
		expect(compileZone(exampleZone({ views: [5] }), ns, null, { now: NOW }).variants[IMPLICIT_VIEW]).toBeDefined();
	});

	it("refuses a defaultTtl that is not a non-negative integer", () => {
		expectRefusal(() => compileZone(exampleZone({ defaultTtl: -5 }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("refuses an soa that is not an object, and one whose timers are not non-negative integers", () => {
		expectRefusal(() => compileZone(exampleZone({ soa: 5 }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ soa: { ...SOA, serial: "x" } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ soa: { ...SOA, refresh: -1 } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("refuses an soa whose names do not parse as absolute names", () => {
		expectRefusal(() => compileZone(exampleZone({ soa: { ...SOA, mname: "ns1" } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ soa: { ...SOA, rname: "" } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("refuses a forward block that is not an object, an empty to, and forwarders that are not strings", () => {
		expectRefusal(() => compileZone(exampleZone({ forward: 5 }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ forward: {} }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ forward: { to: [5] } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("refuses a secondary block that is not an object, empty primaries, and primaries that are not strings", () => {
		expectRefusal(() => compileZone(exampleZone({ secondary: 5 }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ secondary: {} }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ secondary: { primaries: [5] } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("refuses dnssec that is not a boolean", () => {
		expectRefusal(() => compileZone(exampleZone({ dnssec: "yes" }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("RED — a forward or stub zone carries no dnssec (the r4 follow-up): BAD_ZONE on the field; a primary and a secondary do", () => {
		expectRefusal(() => compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] }, dnssec: true }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone({ name: "s.example.", kind: "stub", secondary: { primaries: FORWARD_TO, views: ["*"] }, dnssec: true }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		// The refusal names the `dnssec` field, and null drops it — the same drop a kind change wants.
		const caught = (() => {
			try {
				compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] }, dnssec: true }, [], null, { now: NOW });
			} catch (err) {
				return err;
			}
		})();
		expect(caught.field).toBe("dnssec");
		expect(compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] }, dnssec: null }, [], null, { now: NOW }).kind).toBe("forward");
		// A primary and a secondary carry it as before.
		expect(compileZone(exampleZone({ dnssec: true }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])], null, { now: NOW }).kind).toBe("primary");
		const sec = compileZone({ name: "example.", kind: "secondary", secondary: { primaries: FORWARD_TO }, soa: SOA, defaultTtl: 3600, dnssec: true }, [NS_RR()], null, { now: NOW });
		expect(sec.kind).toBe("secondary");
	});

	it("refuses an rrset that is not an object, and one with no name", () => {
		expectRefusal(() => compileZone(exampleZone(), [null], null, { now: NOW }), ZoneErrorCode.BAD_RECORD);
		expectRefusal(() => compileZone(exampleZone(), [{ zone: "example.com.", type: TYPE.A, records: [A("192.0.2.2")] }], null, { now: NOW }), ZoneErrorCode.BAD_OWNER);
	});

	it("threads a ZoneError from the seam unchanged (the wiring refusal is not a parse failure — the zone's name and an owner's)", () => {
		const wiring = () => new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "no surface");
		// The zone's own name.
		setWire({ ...fakeWire, domain: { ...fakeWire.domain, parse: () => { throw wiring(); } } });
		try {
			let err;
			try {
				compileZone(exampleZone(), [], null, { now: NOW });
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(ZoneError);
			expect(err.code).toBe(ZoneErrorCode.WIRE_NOT_READY);
		} finally {
			setWire(fakeWire);
		}
		// An owner's name, after the zone value validated clean.
		setWire({
			...fakeWire,
			domain: {
				...fakeWire.domain,
				parse: (name) => {
					if (name === "bad.example.com.") throw wiring();
					return fakeWire.domain.parse(name);
				}
			}
		});
		try {
			let err;
			try {
				compileZone(exampleZone(), [rr("bad.example.com.", TYPE.A, [A("192.0.2.1")])], null, { now: NOW });
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(ZoneError);
			expect(err.code).toBe(ZoneErrorCode.WIRE_NOT_READY);
		} finally {
			setWire(fakeWire);
		}
	});
});

describe("the content fingerprint (the r2 review's M5)", () => {
	it("a sha-256 digest over every view's fingerprint in view order — stable for equal content (the r3 review's M6)", () => {
		const rs = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])];
		const a = compileZone(exampleZone(), rs, null, { now: NOW });
		const b = compileZone(exampleZone(), rs, null, { now: NOW });
		// The digest is 64 lowercase hex characters whatever the zone holds — the whole text no longer rides the record.
		expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(a.fingerprint).toBe(b.fingerprint);
		// A content change moves it; a comment-only change does not.
		const commented = compileZone(exampleZone(), [...rs.slice(0, 1), rr("gw.example.com.", TYPE.A, [A("192.0.2.1")], { comment: "the gateway" })], null, { now: NOW });
		expect(commented.fingerprint).toBe(a.fingerprint);
		const changed = compileZone(exampleZone(), [...rs, rr("app.example.com.", TYPE.A, [A("192.0.2.2")])], null, { now: NOW });
		expect(changed.fingerprint).not.toBe(a.fingerprint);
	});

	it("the canonical form's distinctions survive the digest: null, boolean and unknown rdata values stay distinct", () => {
		const fpOf = (records) => zoneFingerprint({ all: { nodes: { "a.example.": { ent: false, delegation: false, glue: false, rrsets: { 1: { ttl: 300, records } } } } } });
		// Equal canonical forms, one digest; distinct forms, distinct digests.
		expect(fpOf([{ a: null, b: true, c: undefined }])).toBe(fpOf([{ a: null, b: true, c: undefined }]));
		expect(fpOf([{ a: null }])).not.toBe(fpOf([{ a: "n" }])); // canon(null) is "n", a string is quoted
		expect(fpOf([{ b: true }])).not.toBe(fpOf([{ b: 1 }])); // canon(true) is "b1", a number is "i1"
		expect(fpOf([{ c: undefined }])).not.toBe(fpOf([{ c: null }])); // canon(undefined) is "?undefined"
	});
});

describe("the root zone and the cut walk", () => {
	it("below the root cut is everything but the root", () => {
		expect(below("a.", ".")).toBe(true);
		expect(below(".", ".")).toBe(false);
	});

	it("the root zone compiles and walks empty non-terminals up to but excluding the apex", () => {
		const zone = { name: ".", kind: "primary", soa: SOA, defaultTtl: 3600 };
		const rs = [
			{ zone: ".", name: ".", type: TYPE.NS, view: null, ttl: null, records: [NS("ns1.")], comment: null, source: "manual" },
			{ zone: ".", name: "a.b.", type: TYPE.A, view: null, ttl: null, records: [A("192.0.2.1")], comment: null, source: "manual" }
		];
		const snap = compileZone(zone, rs, null, { now: NOW });
		// a.b.'s parent is b. (the leftmost label drops); the walk stops before the root apex.
		expect(snap.variants[IMPLICIT_VIEW].nodes["b."].ent).toBe(true);
		expect(snap.variants[IMPLICIT_VIEW].nodes["a.b."].ent).toBe(false);
	});

	it("does not add ENTs for parents that are missing but below a cut", () => {
		const rs = [
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("sub.example.com.", TYPE.NS, [NS("ns1.sub.example.com.")]),
			rr("y.x.sub.example.com.", TYPE.A, [A("192.0.2.55")])
		];
		const snap = compileZone(exampleZone(), rs, null, { now: NOW });
		expect(snap.variants.all.nodes["x.sub.example.com."]).toBeUndefined(); // below the cut: never an ENT
		expect(snap.variants.all.nodes["y.x.sub.example.com."].glue).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Rules by kind (the Q4 decision, PLAN §6.4)
// ---------------------------------------------------------------------------

const FORWARD_TO = ["192.0.2.1"];
const TS_TO = ["198.51.100.53"];
const NS_RR = () => rr("example.", TYPE.NS, [NS("ns1.example.")], { zone: "example." });

describe("rules by kind: forward (the Q4 decision)", () => {
	it("the slice-1 zones compile to forwarding snapshots, served as kind forward — no serial, no soa", () => {
		for (const [name, to] of [["lan.example.", FORWARD_TO], ["ts.example.", TS_TO]]) {
			const snap = compileZone({ name, kind: "forward", forward: { to, views: ["*"] } }, [], null, { now: NOW });
			expect(snap.kind).toBe("forward");
			expect(snap.forward).toEqual({ to });
			expect(snap.views).toBe("*"); // the M6 amendment: the ["*"] list compiles to the string
			expect(snap.serial).toBeUndefined();
			expect(snap.soa).toBeUndefined();
			expect(snap.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		}
	});

	it("an enabled forward zone with no SOA compiles (the r1 review's P5a shape is the primary's)", () => {
		const snap = compileZone({ name: "lan.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] } }, [], null, { now: NOW });
		expect(snap.forward.to).toEqual(FORWARD_TO);
	});

	it("a soa on a forward zone's value is refused, and any rrset in it is refused KIND_HAS_NO_DATA", () => {
		expectRefusal(() => compileZone({ name: "lan.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] }, soa: SOA }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone({ name: "lan.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] } }, [rr("gw.lan.example.", TYPE.A, [A("192.0.2.2")])], null, { now: NOW }), ZoneErrorCode.KIND_HAS_NO_DATA, { zone: "lan.example." });
	});

	it("a hostname forwarder is refused; a port-bearing IPv6 forwarder is accepted", () => {
		expectRefusal(() => compileZone({ name: "lan.example.", kind: "forward", forward: { to: ["dns.home.arpa."], views: ["*"] } }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		const snap = compileZone({ name: "lan.example.", kind: "forward", forward: { to: ["[::1]:5353"], views: ["*"] } }, [], null, { now: NOW });
		expect(snap.forward.to).toEqual(["[::1]:5353"]);
		expect(isForwarderAddress("1.2.3.4:5353")).toBe(true);
		expect(isForwarderAddress("[::1]:5353")).toBe(true);
		expect(isForwarderAddress("100.100.100.100")).toBe(true);
		expect(isForwarderAddress("::1")).toBe(true);
		expect(isForwarderAddress("dns.home.arpa.")).toBe(false);
		expect(isForwarderAddress("1.2.3.4:0")).toBe(false);
		expect(isForwarderAddress("1.2.3.4:70000")).toBe(false);
	});

	it("RED — a bracketed IPv4 and an IPv6 zone id are not forwarder addresses (the r4 review's nit)", () => {
		expect(isForwarderAddress("[1.2.3.4]:53")).toBe(false);
		expect(isForwarderAddress("fe80::1%eth0")).toBe(false);
		expect(isForwarderAddress("[fe80::1%eth0]:53")).toBe(false);
		expectRefusal(() => compileZone({ name: "lan.example.", kind: "forward", forward: { to: ["[1.2.3.4]:53"], views: ["*"] } }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone({ name: "lan.example.", kind: "forward", forward: { to: ["fe80::1%eth0"], views: ["*"] } }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});

	it("RED — a zone carries only the blocks its kind uses (the r4 review's nit)", () => {
		expectRefusal(() => compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] }, secondary: { primaries: FORWARD_TO } }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ forward: { to: FORWARD_TO } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone(exampleZone({ secondary: { primaries: FORWARD_TO } }), [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		// The refusal names the field the leftover block is.
		const caught = (() => {
			try {
				compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] }, secondary: { primaries: FORWARD_TO } }, [], null, { now: NOW });
			} catch (err) {
				return err;
			}
		})();
		expect(caught.field).toBe("secondary");
	});

	it("RED — ZR-2: a filter entry that is not a view name is refused, the empty filter means every view, and the check runs disabled too", () => {
		expectRefusal(() => compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["all"] } }, [], null, { now: NOW }), ZoneErrorCode.BAD_VIEW);
		const ok = compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: [] } }, [], null, { now: NOW });
		expect(ok.views).toEqual([]); // the M6 amendment: [] stays [] — the zone forwards for nobody
		expectRefusal(() => compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["Wan"] }, disabled: true }, [], null, { now: NOW }), ZoneErrorCode.BAD_VIEW);
	});

	it("the snapshot carries the `forward.views` filter as given — no subset rule, no zone.views (CLDMV/digby#64)", () => {
		const snap = compileZone({ name: "f.example.", kind: "forward", views: ["lan", "wan"], forward: { to: FORWARD_TO, views: ["wan"] } }, [], null, { now: NOW });
		expect(snap.views).toEqual(["wan"]);
		expect(snap.forward).toEqual({ to: FORWARD_TO });
	});

	it("a forwarder change moves the snapshot and the fingerprint; the serial stays absent", () => {
		const before = compileZone({ name: "lan.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] } }, [], null, { now: NOW });
		const after = compileZone({ name: "lan.example.", kind: "forward", forward: { to: ["192.0.2.2"], views: ["*"] } }, [], null, { now: NOW });
		expect(after.fingerprint).not.toBe(before.fingerprint);
		expect(after.forward.to).toEqual(["192.0.2.2"]);
		expect(after.serial).toBeUndefined();
	});
});

describe("rules by kind: stub and secondary (the Q4 decision)", () => {
	it("a stub zone compiles to its stub snapshot, refuses an soa and any rrset, and needs its primaries", () => {
		expectRefusal(() => compileZone({ name: "stub.example.", kind: "stub", secondary: { primaries: FORWARD_TO, views: ["*"] }, soa: SOA }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone({ name: "stub.example.", kind: "stub", secondary: { primaries: FORWARD_TO, views: ["*"] } }, [rr("gw.example.", TYPE.A, [A("192.0.2.2")])], null, { now: NOW }), ZoneErrorCode.KIND_HAS_NO_DATA);
		expectRefusal(() => compileZone({ name: "stub.example.", kind: "stub" }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		const snap = compileZone({ name: "stub.example.", kind: "stub", secondary: { primaries: FORWARD_TO, views: ["*"] } }, [], null, { now: NOW });
		expect(snap.stub).toEqual({ primaries: FORWARD_TO });
		expect(snap.views).toBe("*"); // the M6 amendment: the ["*"] list compiles to the string
		expect(snap.serial).toBeUndefined();
	});

	it("an enabled secondary with no soa yet reports NOT_TRANSFERRED; with an soa and apex NS it compiles authoritatively", () => {
		expectRefusal(() => compileZone({ name: "example.", kind: "secondary", secondary: { primaries: FORWARD_TO } }, [], null, { now: NOW }), ZoneErrorCode.NOT_TRANSFERRED, { zone: "example." });
		const snap = compileZone({ name: "example.", kind: "secondary", secondary: { primaries: FORWARD_TO }, soa: SOA, defaultTtl: 3600 }, [NS_RR()], null, { now: NOW });
		expect(snap.kind).toBe("secondary");
		expect(snap.serial).toBe(2026112201);
		expect(snap.variants.all.nodes["example."].rrsets[TYPE.NS].records).toEqual([NS("ns1.example.")]);
	});

	it("a disabled secondary compiles to its empty snapshot — the transfer gate is an enabled rule", () => {
		const snap = compileZone({ name: "example.", kind: "secondary", secondary: { primaries: FORWARD_TO }, disabled: true }, [], null, { now: NOW });
		expect(snap.disabled).toBe(true);
		expect(snap.variants).toEqual({});
	});

	it("RED — a DISABLED forward or stub zone's snapshot carries NO serial (the r4 review's should-fix 1 — K3)", () => {
		const f = compileZone({ name: "f.example.", kind: "forward", forward: { to: FORWARD_TO, views: ["*"] }, disabled: true }, [], null, { now: NOW });
		expect(f.disabled).toBe(true);
		expect(f.serial).toBeUndefined();
		expect(Object.keys(f).sort()).toEqual(["disabled", "fingerprint", "forward", "kind", "views", "visibility", "zone"]);
		const s = compileZone({ name: "s.example.", kind: "stub", secondary: { primaries: FORWARD_TO, views: ["*"] }, disabled: true }, [], null, { now: NOW });
		expect(s.serial).toBeUndefined();
		expect(Object.keys(s).sort()).toEqual(["disabled", "fingerprint", "kind", "stub", "views", "visibility", "zone"]);
	});

	it("a primary is unchanged: it still needs its soa and its apex NS", () => {
		expectRefusal(() => compileZone(exampleZone({ soa: undefined }), [], null, { now: NOW }), ZoneErrorCode.APEX_SOA_REQUIRED);
		expectRefusal(() => compileZone(exampleZone(), [rr("gw.example.com.", TYPE.A, [A("192.0.2.1")])], null, { now: NOW }), ZoneErrorCode.APEX_NS_REQUIRED);
	});

	it("the required blocks are checked for every zone, enabled or disabled (the r2 round's shape-only deviation ends)", () => {
		expectRefusal(() => compileZone({ name: "f.example.", kind: "forward", disabled: true }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => compileZone({ name: "s.example.", kind: "secondary", disabled: true }, [], null, { now: NOW }), ZoneErrorCode.BAD_ZONE);
	});
});
