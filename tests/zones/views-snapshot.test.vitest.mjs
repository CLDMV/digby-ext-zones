/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/views-snapshot.test.vitest.mjs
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
 * @fileoverview The snapshot shape Z2 pins (CLDMV/digby#64 §10.9): a primary or secondary zone snapshot is
 * `{ zone, kind, disabled, serial, fingerprint, defaultTtl, soa, variants, stripped, privateAddresses, visibility }`
 * — `variants` the per-tag variants after the override, `stripped` the non-LAN copies or null, `privateAddresses`
 * the setting, `visibility` `{ setting, effective, reason, detail }`. Forward and stub zones are shaped as §10.7:
 * `{ zone, kind, disabled, fingerprint, forward: { to } | stub: { primaries }, views, visibility }`. The whole
 * snapshot is deeply frozen.
 */

// The REAL wire, captured into the seam before anything else evaluates — the private matcher compares wire-encoded
// bytes, and the fake answers ASCII text (see tests/helpers/real-wire.mjs; the realness guard refuses a stand-in).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone } from "../../src/lib/compiler.mjs";
import { TYPE } from "../../src/lib/codec.mjs";


/** The private-range fixture (§17.2). */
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
const NS = (target) => ({ target });

/** Assert a value and everything under it is frozen (typed arrays are skipped by convention). */
function assertDeepFrozen(v) {
	if (v === null || typeof v !== "object") return;
	if (v instanceof Uint8Array) return;
	expect(Object.isFrozen(v)).toBe(true);
	for (const k of Object.keys(v)) assertDeepFrozen(v[k]);
}

describe("the §10.9 snapshot shape", () => {
	it("a primary zone's snapshot carries exactly the §10.9 fields", () => {
		const snap = compileZone(
			zone(),
			[rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")]), rr("open.example.com.", TYPE.A, [A("203.0.113.5")], { view: "lan" })],
			null,
			{ now: 0, privateRanges: RANGES }
		);
		expect(Object.keys(snap).sort()).toEqual(["defaultTtl", "disabled", "fingerprint", "kind", "privateAddresses", "serial", "soa", "stripped", "variants", "visibility", "zone"]);
		expect(snap.zone).toBe("example.com.");
		expect(snap.kind).toBe("primary");
		expect(snap.disabled).toBe(false);
		expect(Number.isInteger(snap.serial)).toBe(true);
		expect(snap.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(snap.defaultTtl).toBe(3600);
		expect(snap.soa.records).toEqual([SOA]);
		// A variant is `{ nodes }`; a node is `{ ent, delegation, glue, rrsets }`.
		for (const variant of Object.values(snap.variants)) {
			expect(Object.keys(variant).sort()).toEqual(["nodes"]);
			for (const node of Object.values(variant.nodes)) expect(Object.keys(node).sort()).toEqual(["delegation", "ent", "glue", "rrsets"]);
		}
		// `stripped` mirrors the variants' keys, each entry `{ nodes }`.
		expect(Object.keys(snap.stripped).sort()).toEqual(Object.keys(snap.variants).sort());
		for (const variant of Object.values(snap.stripped)) expect(Object.keys(variant).sort()).toEqual(["nodes"]);
		// `privateAddresses` is the setting; `visibility` the §10.5 report.
		expect(snap.privateAddresses).toBe("local");
		expect(Object.keys(snap.visibility).sort()).toEqual(["detail", "effective", "reason", "setting"]);
		// The snapshot is deeply frozen.
		assertDeepFrozen(snap);
	});

	it("a disabled primary's snapshot carries the same surface with no content", () => {
		const snap = compileZone(zone({ disabled: true }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])], null, { now: 0, privateRanges: RANGES });
		expect(snap.disabled).toBe(true);
		expect(snap.variants).toEqual({});
		expect(snap.stripped).toBeNull();
		expect(snap.soa).toBeNull();
		expect(snap.privateAddresses).toBe("local");
		expect(Object.keys(snap.visibility).sort()).toEqual(["detail", "effective", "reason", "setting"]);
	});

	it("a forward zone's snapshot is exactly the §10.7 entry", () => {
		const snap = compileZone({ name: "example.net.", kind: "forward", forward: { to: ["192.0.2.53"], views: ["lan"] }, disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(Object.keys(snap).sort()).toEqual(["disabled", "fingerprint", "forward", "kind", "views", "visibility", "zone"]);
		expect(snap.forward).toEqual({ to: ["192.0.2.53"] });
		expect(snap.views).toEqual(["lan"]);
		expect(Object.keys(snap.visibility).sort()).toEqual(["detail", "effective", "reason", "setting"]);
	});

	it("a stub zone's snapshot is exactly the §10.7 entry", () => {
		const snap = compileZone({ name: "example.org.", kind: "stub", secondary: { primaries: ["192.0.2.54"], views: ["*"] }, disabled: false }, [], null, { now: 0, privateRanges: RANGES });
		expect(Object.keys(snap).sort()).toEqual(["disabled", "fingerprint", "kind", "stub", "views", "visibility", "zone"]);
		expect(snap.stub).toEqual({ primaries: ["192.0.2.54"] });
		expect(snap.views).toBe("*"); // the M6 amendment: the ["*"] list compiles to the string
	});
});
