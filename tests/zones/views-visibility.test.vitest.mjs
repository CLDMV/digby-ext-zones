/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/views-visibility.test.vitest.mjs
 *	@Date: 2026-12-01T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-01T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Zone visibility (CLDMV/digby#64 §10.5): `visibility.effective` derived on every compile — the
 * locked settings (`LOCKED_PRIVATE` / `LOCKED_ALL`), or `auto`: `AUTO_PROTECTION_OFF` (privateAddresses is
 * "everyone"), `AUTO_NO_ADDRESSES` (no address records), `AUTO_HAS_PUBLIC` (a public address, detail naming the
 * first one's owner and type), `AUTO_ALL_PRIVATE` (every address private, detail the count). Visibility runs on the
 * variants after the override; targets are never followed. Forward and stub zones derive `auto` from where they
 * send queries — `forward.to` / `secondary.primaries` — with `host:port` and `[v6]:port` split before the match.
 * A secondary derives from its transferred content, like a primary.
 */

// The REAL wire, captured into the seam before anything else evaluates — the private matcher compares wire-encoded
// bytes, and the fake answers ASCII text (see tests/helpers/real-wire.mjs; the realness guard refuses a stand-in).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone } from "../../src/lib/compiler.mjs";
import { TYPE } from "../../src/lib/codec.mjs";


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
const CNAME = (target) => ({ target });
const NS = (target) => ({ target });

/** Compile with the fixture table. */
function compile(rrsets, over = {}) {
	return compileZone(zone(over), rrsets, null, { now: 0, privateRanges: RANGES });
}

/** The visibility report of a compile. */
function vis(rrsets, over = {}) {
	return compile(rrsets, over).visibility;
}

describe("visibility: the auto reasons (§10.5)", () => {
	it("AUTO_ALL_PRIVATE — every address record is private; the detail carries the count", () => {
		const out = vis([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("www.example.com.", TYPE.A, [A("192.0.2.5")]),
			rr("v6.example.com.", TYPE.AAAA, [AAAA("2001:db8:1::5")])
		]);
		expect(out).toEqual({ setting: "local", effective: "private", reason: "AUTO_ALL_PRIVATE", detail: "all 2 address records are private" });
	});

	it("AUTO_HAS_PUBLIC — a public address makes the zone visible; the detail names the first one's owner and type", () => {
		const out = vis([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("www.example.com.", TYPE.A, [A("192.0.2.5")]),
			rr("open.example.com.", TYPE.A, [A("203.0.113.9")])
		]);
		expect(out.effective).toBe("all");
		expect(out.reason).toBe("AUTO_HAS_PUBLIC");
		expect(out.detail).toContain("open.example.com.");
		expect(out.detail).toContain("A");
	});

	it("AUTO_NO_ADDRESSES — a zone of names only is visible: there is nothing to protect", () => {
		const out = vis([rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.CNAME, [CNAME("app.example.com.")])]);
		expect(out).toEqual({ setting: "local", effective: "all", reason: "AUTO_NO_ADDRESSES", detail: null });
	});

	it("AUTO_PROTECTION_OFF — privateAddresses \"everyone\" is visible whatever the addresses are", () => {
		const out = vis([rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")])], { privateAddresses: "everyone" });
		expect(out).toEqual({ setting: "everyone", effective: "all", reason: "AUTO_PROTECTION_OFF", detail: null });
	});

	it("LOCKED_PRIVATE and LOCKED_ALL — the locked settings win, whatever the content is", () => {
		const rrsets = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("203.0.113.5")])];
		expect(vis(rrsets, { visibility: "private" })).toEqual({ setting: "local", effective: "private", reason: "LOCKED_PRIVATE", detail: null });
		expect(vis([rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")])], { visibility: "all" })).toEqual({ setting: "local", effective: "all", reason: "LOCKED_ALL", detail: null });
	});
});

describe("visibility: where the addresses come from", () => {
	it("visibility runs on the variants after the override — an address only a tagged variant serves still counts", () => {
		const out = vis([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })
		]);
		expect(out.reason).toBe("AUTO_ALL_PRIVATE");
	});

	it("targets are not followed — a CNAME to a public name does not make the zone visible", () => {
		const out = vis([rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.CNAME, [CNAME("open.example.org.")])]);
		expect(out.reason).toBe("AUTO_NO_ADDRESSES");
	});

	it("the addresses in SVCB/HTTPS hints count", () => {
		const out = vis([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("svcb.example.com.", 64, [{ priority: 1, target: "svc.example.com.", params: [{ key: 4, value: ["192.0.2.5"] }] }])
		]);
		expect(out.reason).toBe("AUTO_ALL_PRIVATE");
		const pub = vis([
			rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
			rr("svcb.example.com.", 64, [{ priority: 1, target: "svc.example.com.", params: [{ key: 4, value: ["203.0.113.5"] }] }])
		]);
		expect(pub.reason).toBe("AUTO_HAS_PUBLIC");
	});

	it("a flip in each direction: adding the first public address flips private → all, deleting it flips back", () => {
		const base = [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")])];
		expect(vis(base).effective).toBe("private");
		expect(vis([...base, rr("open.example.com.", TYPE.A, [A("203.0.113.9")])]).effective).toBe("all");
		expect(vis(base).effective).toBe("private");
	});
});

describe("visibility: forward and stub zones derive from where they send queries", () => {
	it("a forward zone to a private target is private — the port is split before the match", () => {
		const snap = compileZone({ name: "example.net.", kind: "forward", forward: { to: ["192.0.2.53:5353"] }, disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(snap.visibility).toEqual({ setting: "local", effective: "private", reason: "AUTO_ALL_PRIVATE", detail: "all 1 target addresses are private" });
	});

	it("a forward zone to a public target is visible — detail names the address", () => {
		const snap = compileZone({ name: "example.net.", kind: "forward", forward: { to: ["203.0.113.53:5353"] }, disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(snap.visibility.effective).toBe("all");
		expect(snap.visibility.reason).toBe("AUTO_HAS_PUBLIC");
		expect(snap.visibility.detail).toContain("203.0.113.53:5353");
	});

	it("a bracketed IPv6 target with a port splits before the match", () => {
		const snap = compileZone({ name: "example.net.", kind: "forward", forward: { to: ["[2001:db8:ffff::53]:53"] }, disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(snap.visibility.effective).toBe("all");
		expect(snap.visibility.reason).toBe("AUTO_HAS_PUBLIC");
		// The same host inside the fixture table would be private.
		const priv = compileZone({ name: "example.net.", kind: "forward", forward: { to: ["[2001:db8:1::53]:53"] }, disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(priv.visibility.effective).toBe("private");
	});

	it("a stub zone derives from its primaries", () => {
		const snap = compileZone({ name: "example.org.", kind: "stub", secondary: { primaries: ["192.0.2.54"] }, disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(snap.visibility.effective).toBe("private");
	});

	it("a secondary zone derives from its transferred content, like a primary", () => {
		const snap = compileZone(
			{ name: "example.com.", kind: "secondary", soa: SOA, secondary: { primaries: ["203.0.113.1"] }, disabled: false },
			[rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")])],
			null,
			{ now: 0, privateRanges: RANGES }
		);
		expect(snap.visibility.reason).toBe("AUTO_ALL_PRIVATE");
	});

	it("the locked settings lock a forward zone too", () => {
		const snap = compileZone({ name: "example.net.", kind: "forward", forward: { to: ["203.0.113.53"] }, visibility: "private", disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(snap.visibility).toEqual({ setting: "local", effective: "private", reason: "LOCKED_PRIVATE", detail: null });
	});
});
