/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/records.test.vitest.mjs
 *	@Date: 2026-11-29T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The record model's write rules, at the lib (`src/lib/records.mjs`) — the unit suite, on the fake wire.
 * One red-first proof per validate rule (each was run red against the rules-less plumbing before its rule landed):
 *
 *   1. CNAME exclusivity per view — the compile preview, on the merged per-view data (CNAME beside other data, per
 *      view; the apex; one CNAME record; and the null view covering every view).
 *   2. Apex SOA / NS — the zone value owns the SOA (a primary zone carries it; an SOA-typed rrset is refused); the
 *      apex NS is the completeness rule the WRITE allows through and the compile enforces.
 *   3. The wildcard rules — the compile preview (`*` only as the sole character of the owner's first label).
 *   4. The source write rules — a non-manual source is writable only by its owning module (`by.module`).
 *   5. Manual over sourced — a manual record in the same view overrides a sourced one (an allowance, proven green).
 *   6. The serial is server-written — only this package's compile pass writes it; a zone is not renamed.
 *
 * The rules ride the compiler (`compileZone`), which is why this suite runs on the fake wire like the compiler suite:
 * the real-codec behavior is the wire suites' and the composed suite's, never this stand-in's.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { validateRrsetWrite, validateZoneWrite, zoneValueOf, SOURCE_OWNERS, SELF_MODULE, toAnswer, previewZone } from "../../src/lib/records.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { fakeWire, FakeWireError } from "../helpers/fake-wire.mjs";

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** A stored zone row (its fields plus the framework's own columns). */
const zoneRow = (over = {}) => ({ id: "z1", rowVersion: 3, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, serial: 2026112501, ...over });

/** A stored rrset row. */
const rrsetRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.", name: "gw.example.", type: TYPE.A, view: null, ttl: null, records: [{ address: "10.0.0.1" }], comment: null, source: "manual", ...over });

/** The injected store accessors, folding names the way the validate leaves do. */
const store = (zones, rrsets) => ({
	zoneOf: (name) => zones.find((z) => foldKey(z.name) === foldKey(name)) ?? null,
	rrsetsOf: (zone) => rrsets.filter((r) => foldKey(r.zone) === foldKey(zone))
});

/** A writer with no verified caller and a module of its own (server-initiated work, the common leaf write). */
const by = (module = SELF_MODULE) => ({ caller: null, module });

/** Assert a refusal: a ZoneError with the expected code, nothing else. */
function expectRefusal(fn, code) {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(ZoneError);
		expect(err.code).toBe(code);
		return;
	}
	throw new Error(`expected a ${code} refusal, got none`);
}

describe("the record model's normalization (not rules — the shape a stored record carries)", () => {
	it("a zone create is normalized to its full shape: kind and disabled get their defaults", () => {
		const out = validateZoneWrite({ op: "create", fields: { name: "example.", soa: SOA } }, null, by(), store([zoneRow()], []));
		expect(out.fields).toMatchObject({ name: "example.", kind: "primary", disabled: false });
	});

	it("an rrset create is normalized to its full shape and derives its unique key, folded", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "GW.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
		expect(out.fields).toMatchObject({ zone: "example.", name: "GW.example.", type: TYPE.A, view: null, ttl: null, comment: null, source: "manual" });
		expect(out.fields.key).toBe(`example.|gw.example.|${TYPE.A}|null`);
	});

	it("a partial update writes only the fields it names (plus the derived key, recomputed from the merge)", () => {
		const out = validateRrsetWrite({ op: "update", fields: { records: ["192.0.2.9"] } }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]));
		expect(out.fields).toEqual({ records: ["rdata-parsed(1, 192.0.2.9)"], key: `example.|gw.example.|${TYPE.A}|null` });
	});

	it("rdata presentation strings are parsed by the codec's presentation parser; values are checked by formatting", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.example.", type: TYPE.A, records: ["192.0.2.1", { address: "192.0.2.2" }] } }, null, by(), store([zoneRow()], []));
		expect(out.fields.records).toEqual(["rdata-parsed(1, 192.0.2.1)", { address: "192.0.2.2" }]);
	});

	it("rdata the codec refuses is a BAD_RECORD with the wire failure as cause", () => {
		setWire({ ...fakeWire, rdata: { ...fakeWire.rdata, parse: () => { throw new FakeWireError("BAD_RDATA", "no"); } } });
		try {
			expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.example.", type: TYPE.A, records: ["not an address"] } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_RECORD);
		} finally {
			setWire(fakeWire);
		}
	});

	it("a delete names no fields — the validate returns undefined and the tombstone just lands", () => {
		expect(validateZoneWrite({ op: "delete" }, zoneRow(), by(), store([zoneRow()], []))).toBeUndefined();
		expect(validateRrsetWrite({ op: "delete" }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]))).toBeUndefined();
	});

	it("an unparseable owner is refused BAD_OWNER", () => {
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_OWNER);
	});

	it("the derived key names (zone, name, type, view) so the store's unique constraint holds per view", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, view: "lan", records: ["192.0.2.1"] } }, null, by(), store([zoneRow({ views: ["lan", "tailnet"] })], []));
		expect(out.fields.key).toBe(`example.|gw.example.|${TYPE.A}|lan`);
	});
});

describe("rule: CNAME exclusivity per view (the compile preview, on the merged per-view data)", () => {
	it("RED — a CNAME beside other data in the same view is refused CNAME_COEXISTENCE", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, records: ["other.example."] } }, null, by(), store([zoneRow()], [rrsetRow()])),
			ZoneErrorCode.CNAME_COEXISTENCE
		);
	});

	it("RED — the null view covers every view: a CNAME tagged null beside a view-tagged A is refused", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, view: null, records: ["other.example."] } }, null, by(), store([zoneRow({ views: ["lan", "tailnet"] })], [rrsetRow({ view: "lan" })])),
			ZoneErrorCode.CNAME_COEXISTENCE
		);
	});

	it("per view: a CNAME in one view beside an A in another compiles — the exclusivity does not cross views", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, view: "tailnet", records: ["other.example."] } }, null, by(), store([zoneRow({ views: ["lan", "tailnet"] })], [rrsetRow({ view: "lan" })]));
		expect(out.fields.type).toBe(TYPE.CNAME);
	});

	it("RED — a CNAME at the zone apex is refused CNAME_AT_APEX", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "example.", type: TYPE.CNAME, records: ["other.example."] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.CNAME_AT_APEX
		);
	});

	it("RED — a CNAME carrying two records is refused CNAME_MULTIPLE", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "alias.example.", type: TYPE.CNAME, records: ["a.example.", "b.example."] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.CNAME_MULTIPLE
		);
	});

	it("an update is previewed against the merged record: renaming an A onto a name that carries a CNAME is refused", () => {
		const cname = rrsetRow({ id: "r2", name: "gw.example.", type: TYPE.CNAME, view: "lan", records: ["other.example."] });
		const current = rrsetRow({ id: "r3", name: "old.example.", type: TYPE.A, view: "lan", records: [{ address: "10.0.0.8" }] });
		expectRefusal(
			() => validateRrsetWrite({ op: "update", fields: { name: "gw.example." } }, current, by(), store([zoneRow({ views: ["lan"] })], [cname, current])),
			ZoneErrorCode.CNAME_COEXISTENCE
		);
	});
});

describe("rule: apex SOA (the zone value owns it) and apex NS (the compile's completeness rule)", () => {
	it("RED — a primary zone created without soa is refused APEX_SOA_REQUIRED", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "primary" } }, null, by(), store([], [])), ZoneErrorCode.APEX_SOA_REQUIRED);
	});

	it("an enabled zone of ANY kind carries its soa (the compiler's contract) — a secondary too", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary" } }, null, by(), store([], [])), ZoneErrorCode.APEX_SOA_REQUIRED);
	});

	it("a pre-transfer secondary is created disabled — half-built until its first transfer brings the soa", () => {
		const out = validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary", disabled: true } }, null, by(), store([], []));
		expect(out.fields.disabled).toBe(true);
	});

	it("RED — an rrset of type SOA is refused SOA_ON_RRSET: the zone value owns the SOA", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "example.", type: TYPE.SOA, records: [SOA] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.SOA_ON_RRSET
		);
	});

	it("the apex NS is a write allowance: a zone built record by record is accepted before its NS lands", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
		expect(out.fields.type).toBe(TYPE.A);
		expect(previewZone(zoneValueOf(zoneRow()), [])).toBeUndefined();
	});
});

describe("rule: the wildcard rules (the compile preview)", () => {
	it("RED — a `*` that is not the sole character of the owner's first label is refused BAD_WILDCARD", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "ab*d.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.BAD_WILDCARD
		);
	});

	it("a normal wildcard compiles — `*.lan.example.` is a wildcard one label below its owner", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "*.lan.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
		expect(out.fields.key).toBe(`example.|*.lan.example.|${TYPE.A}|null`);
	});
});

describe("rule: the source write rules — a non-manual source is writable only by its owning module", () => {
	it("RED — a write naming source machines from a module that does not own it is refused BAD_SOURCE", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "box.example.", type: TYPE.A, records: ["192.0.2.1"], source: "machines" } }, null, by("@cldmv/digby-ext-zones"), store([zoneRow()], [])),
			ZoneErrorCode.BAD_SOURCE
		);
	});

	it("RED — the owning module may write its source (machines, transfer, acme); a client write never can", () => {
		for (const [source, owner] of Object.entries(SOURCE_OWNERS)) {
			const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "box.example.", type: TYPE.A, records: ["192.0.2.1"], source } }, null, by(owner), store([zoneRow()], []));
			expect(out.fields.source).toBe(source);
			// A client write reaches the rules with no module at all (the framework's records.client path): nobody's.
			expectRefusal(
				() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "box.example.", type: TYPE.A, records: ["192.0.2.1"], source } }, null, { caller: { sub: "p_admin" }, module: null }, store([zoneRow()], [])),
				ZoneErrorCode.BAD_SOURCE
			);
		}
	});

	it("a partial update that does not touch source keeps the stored source without the rule firing", () => {
		const out = validateRrsetWrite({ op: "update", fields: { comment: "kept" } }, rrsetRow({ source: "machines" }), by(), store([zoneRow()], [rrsetRow({ source: "machines" })]));
		expect(out.fields).toEqual({ comment: "kept", key: `example.|gw.example.|${TYPE.A}|null` });
	});

	it("a source the model does not know is refused BAD_SOURCE whatever the module", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "box.example.", type: TYPE.A, records: ["192.0.2.1"], source: "bogus" } }, null, by(SELF_MODULE), store([zoneRow()], [])),
			ZoneErrorCode.BAD_SOURCE
		);
	});
});

describe("rule: manual over sourced — a manual record in the same view overrides a sourced one (an allowance)", () => {
	it("a manual A where a sourced A stands is accepted; the compiler drops the sourced entry at compile time", () => {
		const sourced = rrsetRow({ id: "r2", source: "machines" });
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: ["192.0.2.7"] } }, null, by(), store([zoneRow()], [sourced]));
		expect(out.fields.source).toBe("manual");
	});
});

describe("rule: the serial is server-written, and a zone is not renamed", () => {
	it("RED — a zone write naming serial from another module is refused SERIAL_SERVER_WRITTEN", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { serial: 42 } }, zoneRow(), by("@cldmv/digby-ext-machines"), store([zoneRow()], [])), ZoneErrorCode.SERIAL_SERVER_WRITTEN);
	});

	it("RED — this package's compile pass writes the serial (the rule admits its own module)", () => {
		const out = validateZoneWrite({ op: "update", fields: { serial: 42 } }, zoneRow(), by(SELF_MODULE), store([zoneRow()], []));
		expect(out.fields).toEqual({ serial: 42 });
	});

	it("RED — a client write never names the serial, even through this package's module", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { serial: 42 } }, zoneRow(), { caller: { sub: "p_admin" }, module: SELF_MODULE }, store([zoneRow()], [])), ZoneErrorCode.SERIAL_SERVER_WRITTEN);
	});

	it("RED — renaming a zone is refused BAD_ZONE: its rrsets belong to it by name", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { name: "other." } }, zoneRow(), by(), store([zoneRow()], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("a zone update is previewed against its rrsets: dropping a view an rrset is tagged with is refused", () => {
		const rr = rrsetRow({ view: "tailnet" });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { views: ["lan"] } }, zoneRow({ views: ["lan", "tailnet"] }), by(), store([zoneRow({ views: ["lan", "tailnet"] })], [rr])),
			ZoneErrorCode.BAD_VIEW
		);
	});
});

describe("the rrset's DNS shapes ride the compile preview", () => {
	it("RED — an rrset for a zone that is not stored is refused BAD_OWNER (the zone must exist)", () => {
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "other.", name: "a.other.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_OWNER);
	});

	it("RED — a view the zone does not list is refused BAD_VIEW", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, view: "nope", records: ["192.0.2.1"] } }, null, by(), store([zoneRow({ views: ["lan", "tailnet"] })], [])),
			ZoneErrorCode.BAD_VIEW
		);
	});

	it("RED — a view tag on a viewless zone is refused BAD_VIEW", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, view: "lan", records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.BAD_VIEW
		);
	});

	it("RED — a negative ttl is refused BAD_TTL", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, ttl: -1, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.BAD_TTL
		);
	});

	it("RED — an owner outside the zone is refused BAD_OWNER", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.other.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.BAD_OWNER
		);
	});
});

describe("the answer conversion (the validate leaves' contract)", () => {
	it("a ZoneError becomes an ANSWER with the code and the field the rule is about", () => {
		const err = toAnswer(new ZoneError(ZoneErrorCode.BAD_SOURCE, "no", { zone: "example.", owner: "a.example." }));
		expect(err.answer).toBe(true);
		expect(err.code).toBe(ZoneErrorCode.BAD_SOURCE);
		expect(err.field).toBe("source");
	});

	it("WIRE_NOT_READY stays a code fault (this package's own wiring bug, never a caller's no)", () => {
		const err = new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "no surface");
		expect(toAnswer(err)).toBe(err);
	});

	it("anything else is returned unchanged", () => {
		const err = new Error("boom");
		expect(toAnswer(err)).toBe(err);
	});
});
