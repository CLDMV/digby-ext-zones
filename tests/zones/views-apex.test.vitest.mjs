/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/views-apex.test.vitest.mjs
 *	@Date: 2026-12-01T02:10:37-08:00 (1796119837)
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
 * @fileoverview ZR-5 (CLDMV/digby#64): a content-bearing zone with any apex NS must have a view-null apex NS rrset.
 * A tagged apex NS may override the view-null one in its view, but is never the only apex NS — the `all` variant is
 * always built and is what every view without its own data sees, so tags alone carrying the apex NS would stop those
 * views serving the zone. Refused at write time through the preview (even though the preview otherwise relaxes the
 * apex NS completeness) and at compile, enabled or disabled.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone } from "../../src/lib/compiler.mjs";
import { validateRrsetWrite } from "../../src/lib/records.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";


const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** A primary example.com. zone value with overrides. */
function zone(over = {}) {
	return { name: "example.com.", kind: "primary", soa: SOA, serialPolicy: "date", defaultTtl: 3600, disabled: false, ...over };
}

/** An rrset value in example.com. */
function rr(name, type, records, over = {}) {
	return { zone: "example.com.", name, type, view: over.view ?? null, ttl: over.ttl ?? null, records, comment: over.comment ?? null, source: over.source ?? "manual" };
}

const NS = (ns) => ({ ns });
const A = (address) => ({ address });

/** The write-path store the record rules run against (one zone row, optional rrset rows). */
function store(zones, rrsets) {
	return {
		zoneOf: (name) => zones.find((z) => z.name === name) ?? null,
		rrsetsOf: (name) => rrsets.filter((r) => r.zone === name)
	};
}

/**
 * Assert `fn` refuses with exactly `code`, and (optionally) carries the context fields.
 * @param {() => unknown} fn
 * @param {string} code
 * @param {{ zone?: string, owner?: string, field?: string }} [ctx]
 */
function expectRefusal(fn, code, ctx = {}) {
	let err;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	expect(err, "expected a refusal, got a value").toBeInstanceOf(ZoneError);
	expect(err.code).toBe(code);
	for (const [k, v] of Object.entries(ctx)) expect(err[k], `context ${k}`).toBe(v);
}

describe("ZR-5: a tagged apex NS is never the only apex NS", () => {
	it("refused at compile — an enabled zone whose apex NS is tagged only", () => {
		expectRefusal(
			() => compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")], { view: "lan" }), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })], null, { now: 0 }),
			ZoneErrorCode.APEX_NS_TAGGED_ONLY,
			{ zone: "example.com." }
		);
	});

	it("refused at compile — a disabled zone too (ZR-5 is not a completeness rule)", () => {
		expectRefusal(
			() => compileZone(zone({ disabled: true }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")], { view: "lan" })], null, { now: 0 }),
			ZoneErrorCode.APEX_NS_TAGGED_ONLY,
			{ zone: "example.com." }
		);
	});

	it("refused at write — the preview enforces it (the r4 review's M8 relaxed only the apex NS COMPLETENESS, never this)", () => {
		const zrow = { id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: SOA, disabled: false };
		expectRefusal(
			() =>
				validateRrsetWrite(
					{ op: "create", fields: { zone: "example.com.", name: "example.com.", type: TYPE.NS, view: "lan", records: ["ns1.example.com."] } },
					null,
					{ module: "someone", caller: null },
					store([zrow], [])
				),
			ZoneErrorCode.APEX_NS_TAGGED_ONLY,
			{ zone: "example.com." }
		);
	});

	it("a tagged apex NS over a view-null one compiles — and overrides in its view", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("example.com.", TYPE.NS, [NS("ns2.example.com.")], { view: "lan" })
			],
			null,
			{ now: 0 }
		);
		expect(snap.variants.all.nodes["example.com."].rrsets[TYPE.NS].records).toEqual([NS("ns1.example.com.")]);
		expect(snap.variants.lan.nodes["example.com."].rrsets[TYPE.NS].records).toEqual([NS("ns2.example.com.")]);
	});

	it("deleting the view-null apex NS while a tagged one exists is refused — the departing group's preview", () => {
		const zrow = { id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: SOA, disabled: false };
		const nullRow = { id: "r1", rowVersion: 3, zone: "example.com.", name: "example.com.", type: TYPE.NS, view: null, ttl: null, records: ["ns1.example.com."], comment: null, source: "manual" };
		const taggedRow = { id: "r2", rowVersion: 1, zone: "example.com.", name: "example.com.", type: TYPE.NS, view: "lan", ttl: null, records: ["ns2.example.com."], comment: null, source: "manual" };
		expectRefusal(
			() => validateRrsetWrite({ op: "delete", id: "r1" }, nullRow, { module: "someone", caller: null }, store([zrow], [nullRow, taggedRow])),
			ZoneErrorCode.APEX_NS_TAGGED_ONLY,
			{ zone: "example.com." }
		);
	});

	it("no apex NS at all is the existing APEX_NS_REQUIRED, untouched", () => {
		expectRefusal(() => compileZone(zone(), [rr("www.example.com.", TYPE.A, [A("192.0.2.5")])], null, { now: 0 }), ZoneErrorCode.APEX_NS_REQUIRED, { zone: "example.com." });
	});
});
