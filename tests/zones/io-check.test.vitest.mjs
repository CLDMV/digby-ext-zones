/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/io-check.test.vitest.mjs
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
 * @fileoverview The check lib (`src/lib/check.mjs`) at the unit, over the REAL wire: the zone value validated once up
 * front (a failure reports that one error and stops), the owner groups compiled — the apex group with the completeness
 * rules (preview: false), every other group in the compiler's preview — the FIRST refusal per group reported (R9), and
 * the four warnings computed only when there are no errors: W1 the dangling in-zone targets (delegation cuts, wildcard
 * coverage and the null target excluded; MX/NS/SRV need A/AAAA, a CNAME needs any data), W2 the alias targets, W3 the
 * bailiwick glue, W4 the active overrides computed from the rrset list. A disabled zone checks as if enabled; forward
 * and stub zones check only that the zone value validates. Pure over values — no host; the composed suite
 * (tests/compose-io.test.vitest.mjs) proves the leaf end to end.
 */

// The REAL wire, captured before anything else evaluates — this suite's stand-in only (see tests/helpers/real-wire.mjs).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { checkZone } from "../../src/lib/check.mjs";
import { TYPE } from "../../src/lib/codec.mjs";

const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ZONE = { name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600 };

/** The private-range fixture (§17.2) — a valid table keeps the range warnings out of the assertions that are not about them. */
const RANGES = ["192.0.2.0/24", "2001:db8:1::/48"];

/** One rrset value in the zone. */
const rr = (name, type, records, over = {}) => ({ zone: "example.com.", name, type, view: null, ttl: 300, records, comment: null, source: "manual", ...over });

/** One warning entry the assertions pick apart. */
const warn = (result, code) => result.warnings.filter((w) => w.code === code);
const err = (result, code) => result.errors.filter((e) => e.code === code);

describe("the zone value is validated once, first", () => {
	it("a malformed zone value reports that one error and stops — no group compile, no warnings", () => {
		const out = checkZone({ ...ZONE, kind: "nope" }, [rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }])]);
		expect(out.ok).toBe(false);
		expect(out.errors).toHaveLength(1);
		expect(out.errors[0]).toMatchObject({ code: "BAD_ZONE" });
		expect(out.warnings).toEqual([]);
	});
});

describe("the owner groups", () => {
	it("the apex group compiles with the completeness rules — a zone with no apex NS is an error", () => {
		const out = checkZone(ZONE, [], { privateRanges: RANGES });
		expect(out.ok).toBe(false);
		expect(err(out, "APEX_NS_REQUIRED")).toHaveLength(1);
		expect(out.warnings).toEqual([]);
	});

	it("every other owner group compiles in preview — the first refusal per group is reported (R9)", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			// two broken groups: a CNAME beside an A at www, and two CNAMEs at alias
			rr("www.example.com.", TYPE.A, [{ address: "192.0.2.10" }]),
			rr("www.example.com.", TYPE.CNAME, [{ target: "api.example.com." }]),
			rr("alias.example.com.", TYPE.CNAME, [{ target: "one.example.com." }, { target: "two.example.com." }])
		], { privateRanges: RANGES });
		expect(out.ok).toBe(false);
		expect(err(out, "CNAME_COEXISTENCE")).toHaveLength(1);
		expect(err(out, "CNAME_MULTIPLE")).toHaveLength(1);
		expect(out.errors.map((e) => e.owner)).toEqual(["www.example.com.", "alias.example.com."]);
		expect(out.warnings).toEqual([]);
	});

	it("a disabled zone checks as if enabled (R9) — the completeness rules apply", () => {
		const out = checkZone({ ...ZONE, disabled: true }, []);
		expect(out.ok).toBe(false);
		expect(err(out, "APEX_NS_REQUIRED")).toHaveLength(1);
	});

	it("a forward zone checks only that the zone value validates (R9) — no rrsets, no warnings, and its visibility derives from where it sends queries", () => {
		const out = checkZone({ ...ZONE, kind: "forward", soa: undefined, forward: { to: ["192.0.2.253"], views: ["*"] } }, [rr("www.example.com.", TYPE.A, [{ address: "192.0.2.1" }])], { privateRanges: RANGES });
		expect(out).toEqual({ zone: "example.com.", ok: true, errors: [], warnings: [], visibility: { setting: "local", effective: "private", reason: "AUTO_ALL_PRIVATE", detail: "all 1 target addresses are private" } });
	});

	it("a forward or stub zone whose view list is [] warns FORWARD_NO_VIEWS — it forwards for nobody (the M6 amendment)", () => {
		const fwd = checkZone({ ...ZONE, kind: "forward", soa: undefined, forward: { to: ["192.0.2.253"], views: [] } }, [], { privateRanges: RANGES });
		expect(fwd.ok).toBe(true);
		expect(fwd.errors).toEqual([]);
		expect(fwd.warnings).toEqual([{ code: "FORWARD_NO_VIEWS", zone: "example.com.", message: 'zone "example.com." carries an empty view list — it forwards for nobody (M6)' }]);
		const stub = checkZone({ ...ZONE, kind: "stub", soa: undefined, secondary: { primaries: ["192.0.2.253"], views: [] } }, [], { privateRanges: RANGES });
		expect(stub.ok).toBe(true);
		expect(stub.warnings).toEqual([{ code: "FORWARD_NO_VIEWS", zone: "example.com.", message: 'zone "example.com." carries an empty view list — it forwards for nobody (M6)' }]);
	});

	it("a forward or stub zone whose view list is ["*"] warns nothing (the M6 amendment)", () => {
		const fwd = checkZone({ ...ZONE, kind: "forward", soa: undefined, forward: { to: ["192.0.2.253"], views: ["*"] } }, [], { privateRanges: RANGES });
		expect(fwd.warnings).toEqual([]);
		const stub = checkZone({ ...ZONE, kind: "stub", soa: undefined, secondary: { primaries: ["192.0.2.253"], views: ["lan"] } }, [], { privateRanges: RANGES });
		expect(stub.warnings).toEqual([]);
	});

	it("a stub zone checks only that the zone value validates — its visibility derives from its primaries", () => {
		const out = checkZone({ ...ZONE, kind: "stub", soa: undefined, secondary: { primaries: ["192.0.2.253"], views: ["*"] } }, [], { privateRanges: RANGES });
		expect(out).toEqual({ zone: "example.com.", ok: true, errors: [], warnings: [], visibility: { setting: "local", effective: "private", reason: "AUTO_ALL_PRIVATE", detail: "all 1 target addresses are private" } });
	});
});

describe("W1 — DANGLING_TARGET", () => {
	const clean = (rrsets) => checkZone(ZONE, [rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]), rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]), ...rrsets]);

	it("a CNAME to an in-zone name with no data warns", () => {
		const out = clean([rr("www.example.com.", TYPE.CNAME, [{ target: "nowhere.example.com." }])]);
		expect(out.ok).toBe(true);
		expect(warn(out, "DANGLING_TARGET")).toHaveLength(1);
		expect(warn(out, "DANGLING_TARGET")[0]).toMatchObject({ owner: "www.example.com.", type: TYPE.CNAME, view: "all" });
	});

	it("a CNAME target that carries any data does not warn — even without an address", () => {
		const out = clean([
			rr("www.example.com.", TYPE.CNAME, [{ target: "text.example.com." }]),
			rr("text.example.com.", 16, [{ strings: [new TextEncoder().encode("just text")] }])
		]);
		expect(warn(out, "DANGLING_TARGET")).toEqual([]);
	});

	it("an MX/NS/SRV target needs A/AAAA — other data is not enough", () => {
		const out = clean([
			rr("example.com.", 15, [{ preference: 10, exchange: "text.example.com." }]),
			rr("text.example.com.", 16, [{ strings: [new TextEncoder().encode("just text")] }])
		]);
		expect(warn(out, "DANGLING_TARGET")).toHaveLength(1);
		expect(warn(out, "DANGLING_TARGET")[0]).toMatchObject({ owner: "example.com.", type: 15, view: "all" });
	});

	it("a wildcard covering the target absorbs the warning (RFC 4592's source of synthesis)", () => {
		const out = clean([
			rr("*.example.com.", TYPE.A, [{ address: "192.0.2.2" }]),
			rr("www.example.com.", TYPE.CNAME, [{ target: "anything.example.com." }]),
			// one label deeper is NOT covered — the wildcard *.example.com. is not at a.b.example.com.'s closest encloser
			rr("deep.example.com.", TYPE.CNAME, [{ target: "a.b.example.com." }])
		]);
		expect(warn(out, "DANGLING_TARGET")).toHaveLength(1);
		expect(warn(out, "DANGLING_TARGET")[0]).toMatchObject({ owner: "deep.example.com." });
	});

	it("a target at or below a delegation cut is skipped — the child zone owns the name space", () => {
		const out = clean([
			rr("sub.example.com.", TYPE.NS, [{ target: "ns1.sub.example.com." }]),
			// the delegation's target has no address and sits below the cut: no W1 (W3's bailiwick rule owns it)
			rr("www.example.com.", TYPE.CNAME, [{ target: "deep.sub.example.com." }])
		]);
		expect(warn(out, "DANGLING_TARGET")).toEqual([]);
	});

	it("the null target \".\" is ignored", () => {
		const out = clean([rr("www.example.com.", TYPE.CNAME, [{ target: "." }])]);
		expect(warn(out, "DANGLING_TARGET")).toEqual([]);
	});

	it("an out-of-zone target is not the check's business", () => {
		const out = clean([rr("www.example.com.", TYPE.CNAME, [{ target: "elsewhere.example.net." }])]);
		expect(warn(out, "DANGLING_TARGET")).toEqual([]);
	});
});

describe("W2 — TARGET_IS_ALIAS", () => {
	it("an MX to a CNAME owner warns, and W1 stays out of the way (the alias is the diagnosis)", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]),
			rr("alias.example.com.", TYPE.CNAME, [{ target: "www.example.com." }]),
			rr("www.example.com.", TYPE.A, [{ address: "192.0.2.10" }]),
			rr("example.com.", 15, [{ preference: 10, exchange: "alias.example.com." }])
		]);
		expect(out.ok).toBe(true);
		expect(warn(out, "TARGET_IS_ALIAS")).toHaveLength(1);
		expect(warn(out, "TARGET_IS_ALIAS")[0]).toMatchObject({ owner: "example.com.", type: 15, view: "all" });
		expect(warn(out, "DANGLING_TARGET")).toEqual([]);
	});

	it("a CNAME to a CNAME owner is a chain, not an alias warning", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]),
			rr("one.example.com.", TYPE.CNAME, [{ target: "two.example.com." }]),
			rr("two.example.com.", TYPE.CNAME, [{ target: "www.example.com." }]),
			rr("www.example.com.", TYPE.A, [{ address: "192.0.2.10" }])
		]);
		expect(warn(out, "TARGET_IS_ALIAS")).toEqual([]);
		expect(warn(out, "DANGLING_TARGET")).toEqual([]);
	});
});

describe("W3 — MISSING_GLUE", () => {
	it("an NS target inside the delegation's own bailiwick with no A/AAAA warns, named at the cut", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]),
			rr("sub.example.com.", TYPE.NS, [{ target: "ns1.sub.example.com." }, { target: "ns2.sub.example.com." }])
		]);
		expect(warn(out, "MISSING_GLUE")).toHaveLength(2);
		expect(warn(out, "MISSING_GLUE")[0]).toMatchObject({ owner: "sub.example.com.", type: TYPE.NS, view: "all" });
	});

	it("glue at the cut's target satisfies W3", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]),
			rr("sub.example.com.", TYPE.NS, [{ target: "ns1.sub.example.com." }]),
			rr("ns1.sub.example.com.", TYPE.A, [{ address: "192.0.2.60" }])
		]);
		expect(warn(out, "MISSING_GLUE")).toEqual([]);
	});

	it("an apex NS target without an address is W1, not W3 (R9)", () => {
		const out = checkZone(ZONE, [rr("example.com.", TYPE.NS, [{ target: "ns2.example.com." }])]);
		expect(warn(out, "MISSING_GLUE")).toEqual([]);
		expect(warn(out, "DANGLING_TARGET")).toHaveLength(1);
		expect(warn(out, "DANGLING_TARGET")[0]).toMatchObject({ owner: "example.com.", type: TYPE.NS });
	});

	it("an NS target outside the delegation's bailiwick is not W3 — it is W1's if it has no address", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]),
			// sub's NS names a host elsewhere in the zone — outside sub's own bailiwick
			rr("sub.example.com.", TYPE.NS, [{ target: "mail.example.com." }]),
			rr("mail.example.com.", TYPE.A, [{ address: "192.0.2.25" }])
		]);
		expect(warn(out, "MISSING_GLUE")).toEqual([]);
		expect(warn(out, "DANGLING_TARGET")).toEqual([]);
	});
});

describe("W4 — OVERRIDE_ACTIVE, computed from the rrset list (R9)", () => {
	it("a manual rrset beside a sourced one warns, though the compiled view serves only the manual one", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]),
			rr("dyn.example.com.", TYPE.A, [{ address: "192.0.2.50" }], { source: "machines" }),
			rr("dyn.example.com.", TYPE.A, [{ address: "192.0.2.51" }])
		], { privateRanges: RANGES });
		expect(out.ok).toBe(true);
		expect(warn(out, "OVERRIDE_ACTIVE")).toHaveLength(1);
		expect(warn(out, "OVERRIDE_ACTIVE")[0]).toMatchObject({ owner: "dyn.example.com.", type: TYPE.A, view: null });
		expect(out.warnings[0].message).toMatch(/machines/);
	});

	it("an override scoped to one view names that view — the manual entry carries the tag it overrides with", () => {
		const zone = { ...ZONE };
		const out = checkZone(zone, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("ns1.example.com.", TYPE.A, [{ address: "192.0.2.1" }]),
			rr("dyn.example.com.", TYPE.A, [{ address: "192.0.2.50" }], { source: "machines", view: "office" }),
			rr("dyn.example.com.", TYPE.A, [{ address: "192.0.2.51" }], { view: "office" })
		]);
		expect(warn(out, "OVERRIDE_ACTIVE")).toHaveLength(1);
		expect(warn(out, "OVERRIDE_ACTIVE")[0]).toMatchObject({ owner: "dyn.example.com.", type: TYPE.A, view: "office" });
	});
});

describe("the warnings wait for the errors (R9)", () => {
	it("a zone with a group refusal reports no warnings even where one would apply", () => {
		const out = checkZone(ZONE, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			rr("www.example.com.", TYPE.A, [{ address: "192.0.2.10" }]),
			rr("www.example.com.", TYPE.CNAME, [{ target: "nowhere.example.com." }])
		], { privateRanges: RANGES });
		expect(out.ok).toBe(false);
		expect(err(out, "CNAME_COEXISTENCE")).toHaveLength(1);
		expect(out.warnings).toEqual([]);
	});
});

describe("the entries name where the refusal came from", () => {
	it("an entry carries the code, the owner, the type, the view and the message", () => {
		const out = checkZone({ ...ZONE }, [
			rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]),
			// Both records in the office variant: the override only separates tags, and a CNAME beside an A in ONE variant is still the refusal.
			rr("www.example.com.", TYPE.A, [{ address: "192.0.2.10" }], { view: "office" }),
			rr("www.example.com.", TYPE.CNAME, [{ target: "api.example.com." }], { view: "office" })
		]);
		expect(out.ok).toBe(false);
		expect(out.errors[0]).toMatchObject({ code: "CNAME_COEXISTENCE", owner: "www.example.com.", type: TYPE.CNAME, view: "office" });
		expect(typeof out.errors[0].message).toBe("string");
	});
});

describe("stored-string rows (digby#61 — the store holds canonical presentation strings, the parse happens here)", () => {
	/** One STORED row: its records the canonical presentation strings the store holds. */
	const srr = (name, type, records, over = {}) => ({ zone: "example.com.", name, type, view: null, ttl: 300, records, comment: null, source: "manual", ...over });

	it("check on stored-string rows still yields W1 and W2", () => {
		const out = checkZone(ZONE, [
			srr("example.com.", TYPE.NS, ["ns1.example.com."]),
			srr("ns1.example.com.", TYPE.A, ["192.0.2.1"]),
			srr("dangling.example.com.", TYPE.CNAME, ["nowhere.example.com."]),
			srr("alias.example.com.", TYPE.CNAME, ["www.example.com."]),
			srr("www.example.com.", TYPE.A, ["192.0.2.10"]),
			srr("example.com.", 15, ["10 alias.example.com."])
		]);
		expect(out.ok).toBe(true);
		expect(warn(out, "DANGLING_TARGET")).toHaveLength(1);
		expect(warn(out, "DANGLING_TARGET")[0]).toMatchObject({ owner: "dangling.example.com.", type: TYPE.CNAME, view: "all" });
		expect(warn(out, "TARGET_IS_ALIAS")).toHaveLength(1);
		expect(warn(out, "TARGET_IS_ALIAS")[0]).toMatchObject({ owner: "example.com.", type: 15, view: "all" });
	});

	it("a stored record that does not parse is COLLECTED as that group's error — reported, never thrown", () => {
		const out = checkZone(ZONE, [
			srr("example.com.", TYPE.NS, ["ns1.example.com."]),
			srr("ns1.example.com.", TYPE.A, ["192.0.2.1"]),
			srr("gw.example.com.", TYPE.A, ["not an address"])
		]);
		expect(out.ok).toBe(false);
		expect(out.errors).toHaveLength(1);
		expect(out.errors[0]).toMatchObject({ code: "BAD_RECORD", owner: "gw.example.com." });
	});
});
