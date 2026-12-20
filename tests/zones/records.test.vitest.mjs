/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/records.test.vitest.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
import { validateRrsetWrite, validateZoneWrite, zoneValueOf, SOURCE_OWNERS, SELF_MODULE, toAnswer, previewZone, rrsetOwnerOf, rrsetKeyOf } from "../../src/lib/records.mjs";
import { compileZone, foldKey } from "../../src/lib/compiler.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { fakeWire, FakeWireError } from "../helpers/fake-wire.mjs";

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** A stored zone row (its fields plus the framework's own columns). */
const zoneRow = (over = {}) => ({ id: "z1", rowVersion: 3, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, serial: 2026112501, ...over });

/** A stored rrset row — its records the canonical presentation strings the store holds (digby#61). */
const rrsetRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.", name: "gw.example.", type: TYPE.A, view: null, ttl: null, records: ["192.0.2.1"], comment: null, source: "manual", ...over });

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

	it("an rrset create is normalized to its full shape and derives its unique key and owner, folded", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "GW.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
		expect(out.fields).toMatchObject({ zone: "example.", name: "GW.example.", type: TYPE.A, view: null, ttl: null, comment: null, source: "manual" });
		expect(out.fields.key).toBe(`example.|gw.example.|${TYPE.A}|null|manual`);
		// The derived `owner` beside the key (the r3 review's M7.1): the folded (zone, owner) the owner-group reads go by.
		expect(out.fields.owner).toBe("example.|gw.example.");
	});

	it("a partial update writes only the fields it names (plus the derived key and owner, recomputed from the merge)", () => {
		const out = validateRrsetWrite({ op: "update", fields: { records: ["192.0.2.9"] } }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]));
		expect(out.fields).toEqual({ records: ["192.0.2.9"], key: `example.|gw.example.|${TYPE.A}|null|manual`, owner: "example.|gw.example." });
	});

	it("a write's rdata — presentation strings or values — normalizes to the canonical presentation strings the store holds (digby#61)", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.example.", type: TYPE.A, records: ["192.0.2.1", { address: "192.0.2.2" }] } }, null, by(), store([zoneRow()], []));
		// Both forms normalize to STRINGS — the stored form is always strings, never a parsed value. The fake's format
		// of a value is its own rendering; the canonical-equality of the two forms is the real wire's (the design's
		// R4 — tests/zones/rdata.test.vitest.mjs asserts value and text normalize to ONE string there).
		expect(out.fields.records).toEqual(["192.0.2.1", `rdata(${TYPE.A}, ${JSON.stringify({ address: "192.0.2.2" })})`]);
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
		expect(out.fields.key).toBe(`example.|gw.example.|${TYPE.A}|"lan"|manual`);
	});
});

describe("rule: CNAME exclusivity per view (the compile preview, on the merged per-view data)", () => {
	it("RED — a CNAME beside other data in the same view is refused CNAME_COEXISTENCE", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, records: ["other.example."] } }, null, by(), store([zoneRow()], [rrsetRow()])),
			ZoneErrorCode.CNAME_COEXISTENCE
		);
	});

	it("a CNAME tagged null beside a view-tagged A compiles — the tagged record is the more specific match, the override decides (CLDMV/digby#64)", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, view: null, records: ["other.example."] } }, null, by(), store([zoneRow()], [rrsetRow({ view: "lan" })]));
		expect(out.fields.type).toBe(TYPE.CNAME);
	});

	it("per variant: a CNAME in one variant beside an A in another compiles — the exclusivity does not cross variants", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, view: "tailnet", records: ["other.example."] } }, null, by(), store([zoneRow()], [rrsetRow({ view: "lan" })]));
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
		const current = rrsetRow({ id: "r3", name: "old.example.", type: TYPE.A, view: "lan", records: [{ address: "192.0.2.8" }] });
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

	it("an ENABLED PRIMARY carries its soa; a secondary need not — its transfer brings it (the Q4 decision)", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "primary" } }, null, by(), store([], [])), ZoneErrorCode.APEX_SOA_REQUIRED);
		// A secondary with its primaries and no soa yet is accepted at the write — the compile reports
		// NOT_TRANSFERRED and nothing is served until the transfer lands (the preview allows the write).
		const out = validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary", secondary: { primaries: ["192.0.2.1"] } } }, null, by(), store([], []));
		expect(out.fields.kind).toBe("secondary");
	});

	it("RED — a secondary without its required primaries block is refused, enabled or disabled (the Q4 decision)", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary" } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary", disabled: true } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		const out = validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary", secondary: { primaries: ["192.0.2.1"] }, disabled: true } }, null, by(), store([], []));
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
		expect(out.fields.key).toBe(`example.|*.lan.example.|${TYPE.A}|null|manual`);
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

	it("a partial update that does not touch source keeps the stored source — but only the owner's write lands (the r2 review's M3: the bypass by omission is closed)", () => {
		const owner = SOURCE_OWNERS.machines;
		const out = validateRrsetWrite({ op: "update", fields: { comment: "kept" } }, rrsetRow({ source: "machines" }), by(owner), store([zoneRow()], [rrsetRow({ source: "machines" })]));
		expect(out.fields).toEqual({ comment: "kept", key: `example.|gw.example.|${TYPE.A}|null|machines`, owner: "example.|gw.example." });
		// A by-id update that names no source is still the owner's record: this package's own module is not it.
		expectRefusal(
			() => validateRrsetWrite({ op: "update", fields: { comment: "kept" } }, rrsetRow({ source: "machines" }), by(SELF_MODULE), store([zoneRow()], [rrsetRow({ source: "machines" })])),
			ZoneErrorCode.BAD_SOURCE
		);
		// A client write (no module at all) is nobody's.
		expectRefusal(
			() => validateRrsetWrite({ op: "update", fields: { records: ["192.0.2.9"] } }, rrsetRow({ source: "machines" }), { caller: { sub: "p_admin" }, module: null }, store([zoneRow()], [rrsetRow({ source: "machines" })])),
			ZoneErrorCode.BAD_SOURCE
		);
	});

	it("a source flip away from an owned source is refused — manual included (the r2 review's M3: the hijack by flipping is closed)", () => {
		for (const writer of [by(SELF_MODULE), by(SOURCE_OWNERS.machines), { caller: { sub: "p_admin" }, module: null }]) {
			expectRefusal(
				() => validateRrsetWrite({ op: "update", fields: { source: "manual", records: ["192.0.2.9"] } }, rrsetRow({ source: "machines" }), writer, store([zoneRow()], [rrsetRow({ source: "machines" })])),
				ZoneErrorCode.BAD_SOURCE
			);
		}
	});

	it("a delete of an owned rrset carries the owner; everyone else's tombstone is refused (the r2 review's M3: delete was never checked)", () => {
		// The owner may tombstone its own record.
		expect(validateRrsetWrite({ op: "delete" }, rrsetRow({ source: "machines" }), by(SOURCE_OWNERS.machines), store([zoneRow()], [rrsetRow({ source: "machines" })]))).toBeUndefined();
		// A stranger module, this package's own module and a client are all refused.
		expectRefusal(() => validateRrsetWrite({ op: "delete" }, rrsetRow({ source: "machines" }), by(SELF_MODULE), store([zoneRow()], [rrsetRow({ source: "machines" })])), ZoneErrorCode.BAD_SOURCE);
		expectRefusal(() => validateRrsetWrite({ op: "delete" }, rrsetRow({ source: "machines" }), { caller: { sub: "p_admin" }, module: null }, store([zoneRow()], [rrsetRow({ source: "machines" })])), ZoneErrorCode.BAD_SOURCE);
		// A manual rrset's delete stays rule-free (the record is anyone's to remove).
		expect(validateRrsetWrite({ op: "delete" }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]))).toBeUndefined();
	});

	it("a source the model does not know is refused BAD_SOURCE whatever the module", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "box.example.", type: TYPE.A, records: ["192.0.2.1"], source: "bogus" } }, null, by(SELF_MODULE), store([zoneRow()], [])),
			ZoneErrorCode.BAD_SOURCE
		);
	});
});

describe("rule: manual over sourced — the override is two records (the r2 review's M2: the key carries the source)", () => {
	it("a manual A where a sourced A stands is accepted; the compiler drops the sourced entry at compile time", () => {
		const sourced = rrsetRow({ id: "r2", source: "machines" });
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: ["192.0.2.7"] } }, null, by(), store([zoneRow()], [sourced]));
		expect(out.fields.source).toBe("manual");
	});

	it("a manual override and the sourced row it overrides derive DIFFERENT keys — the store can hold both", () => {
		const sourced = rrsetRow({ id: "r2", source: "machines" });
		const manual = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: ["192.0.2.9"] } }, null, by(), store([zoneRow()], [sourced]));
		const owner = validateRrsetWrite({ op: "update", fields: { comment: "x" } }, sourced, by(SOURCE_OWNERS.machines), store([zoneRow()], [sourced]));
		expect(manual.fields.key).not.toBe(owner.fields.key);
		expect(manual.fields.key).toBe(`example.|gw.example.|${TYPE.A}|null|manual`);
		expect(owner.fields.key).toBe(`example.|gw.example.|${TYPE.A}|null|machines`);
		// The `owner` key is the same for both — it names (zone, owner) alone; the SOURCE is what the key adds (the r3 review's M7.1).
		expect(manual.fields.owner).toBe(owner.fields.owner);
	});
});

describe("rule: the derived keys fold the zone (the r2 review's S1 — case is one name)", () => {
	it("two rrsets whose zones differ only by case derive ONE key", () => {
		const a = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
		const b = validateRrsetWrite({ op: "create", fields: { zone: "EXAMPLE.", name: "gw.example.", type: TYPE.A, records: ["192.0.2.2"] } }, null, by(), store([zoneRow()], [rrsetRow()]));
		expect(a.fields.key).toBe(b.fields.key);
		// The stored zone reference is the codec's folded form (the r2 review's S5 — the store reads an rrset's zone by it).
		expect(b.fields.zone).toBe("example.");
	});

	it("a zone's derived key is its folded name, so `EXAMPLE.` and `example.` are one zone record", () => {
		const out = validateZoneWrite({ op: "create", fields: { name: "EXAMPLE.", soa: SOA } }, null, by(), store([zoneRow()], []));
		expect(out.fields.key).toBe("example.");
		const twin = validateZoneWrite({ op: "create", fields: { name: "example.", soa: SOA } }, null, by(), store([zoneRow()], []));
		expect(twin.fields.key).toBe(out.fields.key);
	});
});

describe("rule: a type change re-checks the stored rdata against the NEW type (the r2 review's S2 + M1, digby#61)", () => {
	it("RED — an A rrset cannot become a CNAME carrying its A rdata: the stored strings are parsed with the CURRENT type, then formatted as the new type", () => {
		// The fake wire's formatter accepts anything, so this proof swaps in one that answers as the real codec does —
		// a parsed A value formatted as a CNAME is a refusal (the real codec's verdict is the wire suites',
		// tests/zones/rdata.test.vitest.mjs drives A→TXT and MX→TXT on the real wire, unit AND composed).
		setWire({ ...fakeWire, rdata: { ...fakeWire.rdata, format: (type, value) => (type === TYPE.A && value?.address ? "formatted" : (() => { throw new FakeWireError("BAD_RDATA", "not an A value"); })()) } });
		try {
			expectRefusal(
				() => validateRrsetWrite({ op: "update", fields: { type: TYPE.CNAME } }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()])),
				ZoneErrorCode.BAD_RECORD
			);
		} finally {
			setWire(fakeWire);
		}
	});

	it("RED — the rule keys on the TYPE CHANGING, not on the records being absent: records element-wise the stored ones ride the re-check (the shape record.set's merge sends, the r2 review's M1)", () => {
		// record.set merges the stored row into the write, so fields.records IS the stored records — the leaf-merge
		// shape the r1 rule (keyed on records === undefined) missed. The same refusal fires with the stored records
		// riding the write.
		const out = { ...rrsetRow() };
		setWire({ ...fakeWire, rdata: { ...fakeWire.rdata, format: (type, value) => (type === TYPE.A && value?.address ? "formatted" : (() => { throw new FakeWireError("BAD_RDATA", "not an A value"); })()) } });
		try {
			expectRefusal(
				() => validateRrsetWrite({ op: "update", fields: { type: TYPE.CNAME, records: out.records } }, out, by(), store([zoneRow()], [out])),
				ZoneErrorCode.BAD_RECORD
			);
		} finally {
			setWire(fakeWire);
		}
	});

	it("an update that names the SAME type and no records writes no records field — the stored ones stand untouched", () => {
		const out = validateRrsetWrite({ op: "update", fields: { type: TYPE.A } }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]));
		expect(out.fields.records).toBeUndefined();
		expect(out.fields.key).toBe(`example.|gw.example.|${TYPE.A}|null|manual`);
	});
});

describe("rule: the zone value's structured shapes (the r2 review's S3 — the codec never checked them)", () => {
	it("RED — any soa object is NOT accepted on the zone: soa {} is refused", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", soa: {} } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("a primary carries only its own blocks: a forward or secondary block on one is refused (the r4 review's nit)", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", kind: "primary", soa: SOA, forward: { to: ["192.0.2.1"] } } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", kind: "primary", soa: SOA, secondary: { primaries: ["192.0.2.2"] } } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		// dnssec rides a primary's and a secondary's value (the r4 follow-up: a forward or stub zone carries NONE —
		// the ref shape waits for digby-ext-dnssec); a forward zone's value carries no soa — the compile's kind rules
		// refuse one (BAD_ZONE, field soa).
		const out = validateZoneWrite({ op: "create", fields: { name: "x.example.", kind: "primary", soa: SOA, dnssec: true } }, null, by(), store([], []));
		expect(out.fields.dnssec).toBe(true);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"], views: ["*"] }, soa: SOA } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"], views: ["*"] }, dnssec: true } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "s.example.", kind: "stub", secondary: { primaries: ["192.0.2.1"], views: ["*"] }, dnssec: true } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		// The refusal names the field the rule is about.
		const caught = (() => {
			try {
				validateZoneWrite({ op: "create", fields: { name: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"], views: ["*"] }, dnssec: true } }, null, by(), store([], []));
			} catch (err) {
				return toAnswer(err);
			}
		})();
		expect(caught.field).toBe("dnssec");
	});

	it("a kind change to forward drops dnssec in the same write (the r4 follow-up): the field set to null", () => {
		const z = zoneRow({ soa: null, dnssec: true });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.1"] }, soa: null } }, z, by(), store([z], [])),
			ZoneErrorCode.BAD_ZONE
		);
		const out = validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.1"] }, soa: null, dnssec: null } }, z, by(), store([z], []));
		expect(out.fields.kind).toBe("forward");
		expect(out.fields.dnssec).toBeNull();
	});

	it("a kind change drops the old block in the same write (the r4 review's nit): primary to forward keeps no secondary block", () => {
		const z = zoneRow({ soa: null, forward: undefined, secondary: { primaries: ["192.0.2.9"] } });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.1"] }, soa: null, secondary: { primaries: ["192.0.2.9"] } } }, z, by(), store([z], [])),
			ZoneErrorCode.BAD_ZONE
		);
		// The drop rides the write: the merged value carries no leftover block.
		const out = validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.1"] }, soa: null, secondary: null } }, z, by(), store([z], []));
		expect(out.fields.kind).toBe("forward");
	});

	it("ZR-2a (the M6 amendment): a create of a forward or stub zone with no list is normalized to [\"*\"]", () => {
		const out = validateZoneWrite({ op: "create", fields: { name: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"] } } }, null, by(), store([], []));
		expect(out.fields.forward).toEqual({ to: ["192.0.2.1"], views: ["*"] });
		const stub = validateZoneWrite({ op: "create", fields: { name: "s.example.", kind: "stub", secondary: { primaries: ["192.0.2.1"] } } }, null, by(), store([], []));
		expect(stub.fields.secondary).toEqual({ primaries: ["192.0.2.1"], views: ["*"] });
		// An explicit list rides as written — `[]` (forward for nobody) included.
		const empty = validateZoneWrite({ op: "create", fields: { name: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"], views: [] } } }, null, by(), store([], []));
		expect(empty.fields.forward).toEqual({ to: ["192.0.2.1"], views: [] });
	});

	it("ZR-2a: a kind change to forward or stub gets [\"*\"] when the write names no list", () => {
		const z = zoneRow({ soa: null, dnssec: null });
		const out = validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.1"] }, soa: null, dnssec: null } }, z, by(), store([z], []));
		expect(out.fields.forward).toEqual({ to: ["192.0.2.1"], views: ["*"] });
	});

	it("ZR-2a: an update cannot remove the list — a forward block written without it is refused BAD_VIEW", () => {
		const z = zoneRow({ soa: null, kind: "forward", forward: { to: ["192.0.2.1"], views: ["lan"] } });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { forward: { to: ["192.0.2.2"] } } }, z, by(), store([z], [])),
			ZoneErrorCode.BAD_VIEW
		);
		// The list rides when the write does not name the block at all.
		const out = validateZoneWrite({ op: "update", fields: { disabled: true } }, z, by(), store([z], []));
		expect(out.fields.disabled).toBe(true);
	});

	it("ZR-2a: a stored row that predates the rule (no list to lose) normalizes like a kind change", () => {
		const z = zoneRow({ soa: null, kind: "forward", forward: { to: ["192.0.2.1"] } });
		const out = validateZoneWrite({ op: "update", fields: { forward: { to: ["192.0.2.2"] } } }, z, by(), store([z], []));
		expect(out.fields.forward).toEqual({ to: ["192.0.2.2"], views: ["*"] });
	});

	it("ZR-2: a plain secondary carrying secondary.views is refused BAD_VIEW on the write path too", () => {
		const z = zoneRow({ soa: SOA, kind: "secondary", secondary: { primaries: ["192.0.2.1"], views: ["*"] } });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { secondary: { primaries: ["192.0.2.2"], views: ["*"] } } }, z, by(), store([z], [])),
			ZoneErrorCode.BAD_VIEW
		);
	});

	it("a forward zone's forward block, a secondary's primaries and dnssec's shape are ruled whatever disabled says", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "d.example.", kind: "forward", disabled: true, forward: { to: [] } } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "d.example.", kind: "secondary", disabled: true, secondary: {} } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "d.example.", disabled: true, dnssec: "yes" } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("the answer names the field the shape rule is about", () => {
		const caught = (() => {
			try {
				validateZoneWrite({ op: "create", fields: { name: "x.example.", kind: "bogus" } }, null, by(), store([], []));
			} catch (err) {
				return toAnswer(err);
			}
		})();
		expect(caught.code).toBe("BAD_ZONE");
		expect(caught.field).toBe("kind");
	});
});

describe("rule: a disabled zone skips only the completeness rules (the r2 review's M4)", () => {
	it("RED — a disabled zone with kind 'bogus' is refused", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "d.example.", kind: "bogus", disabled: true } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("RED — rrsets in a disabled zone skip nothing: a CNAME beside an A, an owner outside the zone, a bad wildcard, an unknown view and a bad ttl are all refused", () => {
		const z = zoneRow({ disabled: true });
		const s = store([z], [rrsetRow()]);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, records: ["o.example."] } }, null, by(), s), ZoneErrorCode.CNAME_COEXISTENCE);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "evil.other.", type: TYPE.A, records: [{ address: "1.1.1.1" }] } }, null, by(), s), ZoneErrorCode.BAD_OWNER);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.*.example.", type: TYPE.A, records: [{ address: "1.1.1.1" }] } }, null, by(), s), ZoneErrorCode.BAD_WILDCARD);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "v.example.", type: TYPE.A, view: "Lan", records: [{ address: "192.0.2.1" }] } }, null, by(), s), ZoneErrorCode.BAD_VIEW);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "v.example.", type: TYPE.A, ttl: -5, records: [{ address: "1.1.1.1" }] } }, null, by(), s), ZoneErrorCode.BAD_TTL);
	});

	it("the completeness rules stay relaxed: a disabled zone builds without its soa, and an rrset write to a disabled zone without an apex NS is allowed", () => {
		const z = zoneRow({ disabled: true, soa: undefined });
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "1.1.1.1" }] } }, null, by(), store([z], []));
		expect(out.fields.zone).toBe("example.");
	});
});

describe("rule: the serial and the content fingerprint are server-written, and a zone is not renamed", () => {
	it("RED — a zone write naming serial from another module is refused SERIAL_SERVER_WRITTEN", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { serial: 42 } }, zoneRow(), by("@cldmv/digby-ext-machines"), store([zoneRow()], [])), ZoneErrorCode.SERIAL_SERVER_WRITTEN);
	});

	it("RED — this package's compile pass writes the serial (the rule admits its own module)", () => {
		const out = validateZoneWrite({ op: "update", fields: { serial: 42 } }, zoneRow(), by(SELF_MODULE), store([zoneRow()], []));
		expect(out.fields).toEqual({ serial: 42 });
	});

	it("RED — the content fingerprint is server-written the same way (the r2 review's M5: it travels with the serial)", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { fingerprint: "abc" } }, zoneRow(), by("@cldmv/digby-ext-machines"), store([zoneRow()], [])), ZoneErrorCode.SERIAL_SERVER_WRITTEN);
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { fingerprint: "abc" } }, zoneRow(), { caller: { sub: "p_admin" }, module: SELF_MODULE }, store([zoneRow()], [])), ZoneErrorCode.SERIAL_SERVER_WRITTEN);
		const out = validateZoneWrite({ op: "update", fields: { serial: 42, fingerprint: "abc" } }, zoneRow(), by(SELF_MODULE), store([zoneRow()], []));
		expect(out.fields).toEqual({ serial: 42, fingerprint: "abc" });
	});

	it("RED — a stored serial outside the record rules' type is refused (the r2 review's P4b: 'lol' is not a serial)", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { serial: "lol" } }, zoneRow(), by(SELF_MODULE), store([zoneRow()], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { serial: -1 } }, zoneRow(), by(SELF_MODULE), store([zoneRow()], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { serial: 0x100000000 } }, zoneRow(), by(SELF_MODULE), store([zoneRow()], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("RED — a client write never names the serial, even through this package's module", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { serial: 42 } }, zoneRow(), { caller: { sub: "p_admin" }, module: SELF_MODULE }, store([zoneRow()], [])), ZoneErrorCode.SERIAL_SERVER_WRITTEN);
	});

	it("RED — renaming a zone is refused BAD_ZONE: its rrsets belong to it by name", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { name: "other." } }, zoneRow(), by(), store([zoneRow()], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("a zone update is previewed against its rrsets: a kind change to forward with rrsets stored is refused KIND_HAS_NO_DATA", () => {
		const rr = rrsetRow();
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.53"] }, soa: null } }, zoneRow(), by(), store([zoneRow()], [rr])),
			ZoneErrorCode.KIND_HAS_NO_DATA
		);
	});
});

describe("the rrset's DNS shapes ride the compile preview", () => {
	it("RED — an rrset for a zone that is not stored is refused BAD_OWNER (the zone must exist)", () => {
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "other.", name: "a.other.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_OWNER);
	});

	it("RED — a tag that is not a view name is refused BAD_VIEW (ZR-1: the grammar views' names.mjs defines)", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, view: "Lan", records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])),
			ZoneErrorCode.BAD_VIEW
		);
	});

	it("RED — the tag `all` is refused BAD_VIEW (the all-variants key is not a tag)", () => {
		expectRefusal(
			() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, view: "all", records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])),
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

	it("a wire failure underneath a refusal stays on the ZoneError — a client answer never carries the raw cause (the r2 review's nit)", () => {
		const err = new ZoneError(ZoneErrorCode.BAD_RECORD, "no", { zone: "example.", owner: "a.example.", cause: new FakeWireError("BAD_RDATA", "no") });
		const out = toAnswer(err);
		expect(out.answer).toBe(true);
		expect(out.cause).toBeUndefined();
	});

	it("APEX_NS_REQUIRED's answer names the apex owner, not the soa (the r2 review's nit)", () => {
		const out = toAnswer(new ZoneError(ZoneErrorCode.APEX_NS_REQUIRED, "no"));
		expect(out.field).toBe("name");
	});

	it("a refusal that carries its own field overrides the code's default (a bad kind is not about the name)", () => {
		const out = toAnswer(new ZoneError(ZoneErrorCode.BAD_ZONE, "no", { zone: "x.example.", field: "views" }));
		expect(out.field).toBe("views");
	});

	it("anything else is returned unchanged", () => {
		const err = new Error("boom");
		expect(toAnswer(err)).toBe(err);
	});
});

describe("the record model's guard branches (the shapes a caller error arrives in)", () => {
	it("a zone create without a name is refused BAD_ZONE", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { kind: "primary", soa: SOA } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("a server-written fingerprint that is not a string is refused BAD_ZONE (the r2 review's M5 rule)", () => {
		expectRefusal(() => validateZoneWrite({ op: "update", fields: { fingerprint: 5 } }, zoneRow(), by(SELF_MODULE), store([zoneRow()], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("an rrset create names its zone, its owner and its records", () => {
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { name: "a.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_OWNER);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_OWNER);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.example.", type: TYPE.A } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_RECORD);
	});

	it("a zone reference that does not parse is refused BAD_OWNER at the fold (the r2 review's S5 folded reference)", () => {
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example", name: "a.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_OWNER);
	});

	it("an owner that does not parse is refused BAD_OWNER by the derived key (no preview behind it)", () => {
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), { zoneOf: () => zoneRow() }), ZoneErrorCode.BAD_OWNER);
	});

	it("a records value that is not a non-empty array is refused BAD_RECORD", () => {
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.example.", type: TYPE.A, records: "x" } }, null, by(), store([zoneRow()], [])), ZoneErrorCode.BAD_RECORD);
	});

	it("a ZoneError from the wire's parser or formatter is rethrown unchanged, not wrapped", () => {
		const zoneErr = new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "no surface");
		setWire({ ...fakeWire, rdata: { ...fakeWire.rdata, parse: () => { throw zoneErr; }, format: () => { throw zoneErr; } } });
		try {
			let caught;
			try {
				validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
			} catch (e) {
				caught = e;
			}
			expect(caught).toBe(zoneErr);
			let caughtFormat;
			try {
				validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.example.", type: TYPE.A, records: [{ address: "192.0.2.1" }] } }, null, by(), store([zoneRow()], []));
			} catch (e) {
				caughtFormat = e;
			}
			expect(caughtFormat).toBe(zoneErr);
		} finally {
			setWire(fakeWire);
		}
	});
});

describe("the derived `owner` field (the r3 review's M7.1)", () => {
	it("folds both names: a case-twin write derives the same owner (and key) as its folded spelling", () => {
		const a = validateRrsetWrite({ op: "create", fields: { zone: "EXAMPLE.", name: "GW.EXAMPLE.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
		expect(a.fields.owner).toBe("example.|gw.example.");
		expect(a.fields.zone).toBe("example.");
		expect(rrsetOwnerOf({ zone: "Example.", name: "Gw.Example." })).toBe("example.|gw.example.");
	});

	it("the validate leaf's owner read matches the write's derived owner — the keys the reads and writes agree on", () => {
		const write = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, view: "lan", records: ["192.0.2.1"] } }, null, by(), store([zoneRow({ views: ["lan"] })], []));
		const found = rrsetKeyOf({ zone: "EXAMPLE.", name: "gw.example.", type: TYPE.A, view: "lan" });
		expect(found).toBe(write.fields.key);
	});

	it("an owner name that does not parse is refused BAD_OWNER by the derivation (the leaf reads nothing)", () => {
		expect(() => rrsetOwnerOf({ zone: "example.", name: "gw" })).toThrow();
		expectRefusal(() => rrsetKeyOf({ zone: "example", name: "gw.example.", type: TYPE.A }), ZoneErrorCode.BAD_OWNER);
	});
});

describe("the owner-local preview equals the full-zone preview over the production read (the r4 review's M8)", () => {
	/** A corpus row: the folded `owner` field the production read goes by (the validate leaf stores it beside `key`). */
	let n = 0;
	const R = (name, type, records, over = {}) => {
		const base = { id: over.id ?? `d${++n}`, rowVersion: 1, zone: "example.", name, type, view: null, ttl: null, records, comment: null, source: "manual", ...over };
		return { ...base, owner: rrsetOwnerOf({ zone: base.zone, name: base.name }) };
	};
	const NSROW = (over = {}) => R("example.", TYPE.NS, [{ target: "ns1.example." }], { id: "ns", ...over });
	const twoView = zoneRow({ views: ["a", "b"] });
	const secondary = zoneRow({ kind: "secondary", secondary: { primaries: ["192.0.2.53"] }, soa: undefined });
	const transferred = zoneRow({ kind: "secondary", secondary: { primaries: ["192.0.2.53"] }, soa: SOA });
	const forwardZone = zoneRow({ id: "zf", name: "f.example.", key: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"], views: ["*"] }, soa: undefined });
	const stubZone = zoneRow({ id: "zs", name: "s.example.", key: "s.example.", kind: "stub", secondary: { primaries: ["192.0.2.1"], views: ["*"] }, soa: undefined });

	/**
	 * One differential verdict: the lib's refuse/accept over the PRODUCTION read (the r4 review's M8) against the
	 * FULL-zone preview's (the whole zone with the write applied — what the served compile judges). The production
	 * read is exactly what the validate leaf hands the rules: the write's owner's rows (`find("rrset", { owner })`),
	 * and — a rename — the departing owner's rows as the second keyed read. NEVER the whole zone: the r3 differential
	 * passed the whole zone in and so hid the multi-view short-circuit the reviewer's CE1/E2/E3 cases exposed.
	 */
	const differential = (zone, rows, mutation, current = null, writer) => {
		const zoneName = mutation?.fields?.zone ?? current?.zone ?? zone.name;
		const ownerName = mutation?.fields?.name ?? current?.name;
		let ownerKey = null;
		try {
			ownerKey = rrsetOwnerOf({ zone: zoneName, name: ownerName });
		} catch {
			ownerKey = null; // an unparseable name: the leaf reads nothing, the derived-key refusal speaks
		}
		let priorKey = null;
		if (current && mutation?.op !== "delete") {
			try {
				const key = rrsetOwnerOf({ zone: current.zone, name: current.name });
				if (key !== ownerKey) priorKey = key;
			} catch {
				priorKey = null; // an unreadable record: no departing read
			}
		}
		const deps = {
			zoneOf: (z) => (foldKey(z) === foldKey(zone.name) ? zone : null),
			rrsetsOf: () => rows.filter((r) => r.owner === ownerKey),
			...(priorKey !== null ? { priorRowsOf: () => rows.filter((r) => r.owner === priorKey) } : {})
		};
		// The FULL-zone preview's verdict: the whole zone with the write applied (the row replaced, or removed on a delete).
		const list = rows.filter((r) => !(current && r.id === current.id));
		if (mutation?.op !== "delete" && mutation?.fields) {
			const merged = { ...(current ?? { zone: zone.name, view: null, ttl: null, comment: null, source: "manual" }), ...mutation.fields };
			list.push({ ...merged, view: merged.view ?? null, source: merged.source ?? "manual", ...(merged.records !== undefined ? {} : { records: [{ address: "192.0.2.8" }] }) });
		}
		let expected = null;
		try {
			previewZone(zoneValueOf(zone), list);
		} catch (err) {
			expected = err.code;
		}
		let actual = null;
		try {
			validateRrsetWrite(mutation, current, writer ?? by(), deps);
		} catch (err) {
			actual = err.code;
		}
		return { expected, actual };
	};

	it("every corpus write's owner-local refuse/accept equals the full-zone preview's, over the production read", () => {
		// [label, build() → { zone, rows, mutation, current?, writer?, expected }] — `expected` pins the DESIGNED
		// verdict, so a silent both-accept (or both-refuse) cannot pass the equivalence. The differential covers the
		// compiler's refusals (the source write rules are not the compiler's — they have their own rules above).
		const cases = [
			["CE1 — a CNAME beside an A in view b of a two-view zone is refused", () => ({ zone: twoView, rows: [NSROW(), R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }], { view: "b" })], mutation: { op: "create", fields: { zone: "example.", name: "foo.example.", type: TYPE.CNAME, view: "b", records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["CE1b — the same CNAME in a single-view zone is refused (the control)", () => ({ zone: zoneRow(), rows: [NSROW(), R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }])], mutation: { op: "create", fields: { zone: "example.", name: "foo.example.", type: TYPE.CNAME, records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["E2 — view-tagged apex NS rows beside a view-null one: the coexistence is still refused in the tagged variant (ZR-5 needs the view-null apex NS)", () => ({ zone: zoneRow(), rows: [NSROW(), NSROW({ view: "b" }), NSROW({ id: "nsa", view: "a" }), R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }], { view: "b" })], mutation: { op: "create", fields: { zone: "example.", name: "foo.example.", type: TYPE.CNAME, view: "b", records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["E3 — a zone with no apex NS yet: the later view's coexistence is refused", () => ({ zone: twoView, rows: [R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }], { view: "b" })], mutation: { op: "create", fields: { zone: "example.", name: "foo.example.", type: TYPE.CNAME, view: "b", records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["E3 — the apex CNAME in the NS-less zone is refused CNAME_AT_APEX", () => ({ zone: twoView, rows: [R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }], { view: "b" })], mutation: { op: "create", fields: { zone: "example.", name: "example.", type: TYPE.CNAME, view: "b", records: ["o.example."] } }, expected: "CNAME_AT_APEX" })],
			["E3 — the apex NS write into the NS-less zone is accepted (the completeness rule stays the compile's)", () => ({ zone: twoView, rows: [R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }], { view: "b" })], mutation: { op: "create", fields: { zone: "example.", name: "example.", type: TYPE.NS, records: [{ target: "ns1.example." }] } }, expected: null })],
			["E4 — a not-yet-transferred secondary runs the per-view content rules: A+CNAME is refused", () => ({ zone: secondary, rows: [NSROW(), R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }])], mutation: { op: "create", fields: { zone: "example.", name: "foo.example.", type: TYPE.CNAME, records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["a transferred secondary judges content like a primary", () => ({ zone: transferred, rows: [NSROW(), R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }])], mutation: { op: "create", fields: { zone: "example.", name: "foo.example.", type: TYPE.CNAME, records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["E5 — renaming the manual override away exposes the machines CNAME's two records", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.CNAME, [{ target: "o.example." }], { id: "man" }), R("gw.example.", TYPE.CNAME, [{ target: "a.example." }, { target: "b.example." }], { id: "mach", source: "machines" })], mutation: { op: "update", fields: { name: "moved.example." } }, current: "man", expected: "CNAME_MULTIPLE" })],
			["E5's twin — the same rename with a healthy departing group is accepted", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.CNAME, [{ target: "o.example." }], { id: "man" }), R("gw.example.", TYPE.CNAME, [{ target: "a.example." }], { id: "mach", source: "machines" })], mutation: { op: "update", fields: { name: "moved.example." } }, current: "man", expected: null })],
			["E6 — deleting the manual override is refused the same way", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.CNAME, [{ target: "o.example." }], { id: "man" }), R("gw.example.", TYPE.CNAME, [{ target: "a.example." }, { target: "b.example." }], { id: "mach", source: "machines" })], mutation: { op: "delete" }, current: "man", expected: "CNAME_MULTIPLE" })],
			["a rename out of an owner with nothing behind it is accepted", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.A, [{ address: "192.0.2.1" }], { id: "a1" })], mutation: { op: "update", fields: { name: "moved.example." } }, current: "a1", expected: null })],
			["a delete of a sourced row that nothing hid is accepted", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.A, [{ address: "192.0.2.1" }], { id: "m1", source: "machines" })], mutation: { op: "delete" }, current: "m1", writer: by(SOURCE_OWNERS.machines), expected: null })],
			["the override (CLDMV/digby#64): a CNAME tagged a beside a null-view A compiles — the tagged variant carries the CNAME, the untagged A is overridden there", () => ({ zone: twoView, rows: [NSROW(), R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }])], mutation: { op: "create", fields: { zone: "example.", name: "foo.example.", type: TYPE.CNAME, view: "a", records: ["o.example."] } }, expected: null })],
			["case folding: the CNAME at GW.EXAMPLE. meets the A at gw.example.", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.A, [{ address: "192.0.2.1" }])], mutation: { op: "create", fields: { zone: "EXAMPLE.", name: "GW.Example.", type: TYPE.CNAME, records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["wildcards: the CNAME at *.W.example. meets the A at *.w.example.", () => ({ zone: zoneRow(), rows: [NSROW(), R("*.w.example.", TYPE.A, [{ address: "192.0.2.2" }])], mutation: { op: "create", fields: { zone: "example.", name: "*.W.example.", type: TYPE.CNAME, records: ["o.example."] } }, expected: "CNAME_COEXISTENCE" })],
			["the override (CLDMV/digby#64): a type change that puts a tagged CNAME over a null-view A compiles — the tagged variant carries the CNAME alone", () => ({ zone: twoView, rows: [NSROW(), R("gw.example.", TYPE.A, [{ address: "192.0.2.1" }], { id: "a1", view: "a" }), R("gw.example.", TYPE.A, [{ address: "192.0.2.2" }], { id: "a2", source: "machines" })], mutation: { op: "update", fields: { type: TYPE.CNAME, records: ["o.example."] } }, current: "a1", expected: null })],
			["the twin — updating the sourced row the override drops is accepted (the override is per name+type)", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.A, [{ address: "192.0.2.1" }], { id: "a1" }), R("gw.example.", TYPE.A, [{ address: "192.0.2.2" }], { id: "a2", source: "machines" })], mutation: { op: "update", fields: { records: [{ address: "192.0.2.3" }] } }, current: "a2", writer: by(SOURCE_OWNERS.machines), expected: null })],
			["create an A at a fresh owner is accepted", () => ({ zone: zoneRow(), rows: [NSROW()], mutation: { op: "create", fields: { zone: "example.", name: "new.example.", type: TYPE.A, records: [{ address: "192.0.2.1" }] } }, expected: null })],
			["an owner outside the zone is refused BAD_OWNER", () => ({ zone: zoneRow(), rows: [NSROW()], mutation: { op: "create", fields: { zone: "example.", name: "gw.other.", type: TYPE.A, records: [{ address: "192.0.2.5" }] } }, expected: "BAD_OWNER" })],
			["a bad wildcard is refused BAD_WILDCARD", () => ({ zone: zoneRow(), rows: [NSROW()], mutation: { op: "create", fields: { zone: "example.", name: "a.*.example.", type: TYPE.A, records: [{ address: "192.0.2.6" }] } }, expected: "BAD_WILDCARD" })],
			["a tag that is not a view name is refused BAD_VIEW (ZR-1 — the grammar views' names.mjs defines; an unknown-but-valid tag compiles, CLDMV/digby#64)", () => ({ zone: twoView, rows: [NSROW()], mutation: { op: "create", fields: { zone: "example.", name: "v.example.", type: TYPE.A, view: "Nope", records: [{ address: "192.0.2.7" }] } }, expected: "BAD_VIEW" })],
			["a negative ttl is refused BAD_TTL", () => ({ zone: zoneRow(), rows: [NSROW()], mutation: { op: "create", fields: { zone: "example.", name: "t.example.", type: TYPE.A, ttl: -3, records: [{ address: "192.0.2.8" }] } }, expected: "BAD_TTL" })],
			["a normal wildcard one label below its owner is accepted", () => ({ zone: zoneRow(), rows: [NSROW()], mutation: { op: "create", fields: { zone: "example.", name: "*.deep.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } }, expected: null })],
			["an rrset into a forward zone is refused KIND_HAS_NO_DATA", () => ({ zone: forwardZone, rows: [], mutation: { op: "create", fields: { zone: "f.example.", name: "gw.f.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } }, expected: "KIND_HAS_NO_DATA" })],
			["an rrset into a stub zone is refused KIND_HAS_NO_DATA", () => ({ zone: stubZone, rows: [], mutation: { op: "create", fields: { zone: "s.example.", name: "gw.s.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } }, expected: "KIND_HAS_NO_DATA" })],
			["delete the apex NS is accepted at the write (the pass refuses the zone until an NS lands again)", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.A, [{ address: "192.0.2.1" }], { id: "a1" })], mutation: { op: "delete" }, current: "ns", expected: null })],
			["update the apex NS by id is accepted", () => ({ zone: zoneRow(), rows: [NSROW()], mutation: { op: "update", fields: { records: [{ target: "ns2.example." }] } }, current: "ns", expected: null })],
			["rename the apex NS away is accepted at the write (completeness stays the compile's)", () => ({ zone: zoneRow(), rows: [NSROW(), R("gw.example.", TYPE.A, [{ address: "192.0.2.1" }], { id: "a1" })], mutation: { op: "update", fields: { name: "ns1.example." } }, current: "ns", expected: null })],
			["delete the delegation NS is accepted (completeness is the pass's, not a write's)", () => ({ zone: zoneRow(), rows: [NSROW(), R("sub.example.", TYPE.NS, [{ target: "ns.sub.example." }], { id: "d1" })], mutation: { op: "delete" }, current: "d1", expected: null })]
		];
		for (const [label, build] of cases) {
			const { zone, rows, mutation, current, writer, expected } = build();
			const verdict = differential(zone, rows, mutation, current !== undefined && typeof current === "string" ? rows.find((r) => r.id === current) ?? null : current ?? null, writer);
			expect(verdict.actual, `${label}: owner-local vs full-zone`).toBe(verdict.expected);
			expect(verdict.expected, `${label}: the designed refusal`).toBe(expected);
		}
	});

	it("E4's tail — the transfer's soa write into a zone that carries A+CNAME is refused CNAME_COEXISTENCE (the zone write's full preview)", () => {
		const z = secondary;
		const rows = [NSROW(), R("foo.example.", TYPE.A, [{ address: "192.0.2.1" }]), R("foo.example.", TYPE.CNAME, [{ target: "o.example." }])];
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { soa: SOA } }, z, { caller: null, module: SOURCE_OWNERS.transfer }, { zoneOf: () => z, rrsetsOf: () => rows }),
			ZoneErrorCode.CNAME_COEXISTENCE
		);
	});
});

describe("an rrset's zone cannot change (the r4 review's M10)", () => {
	it("RED — an update naming another zone is refused ZONE_IMMUTABLE, the answer naming the zone field", () => {
		const other = zoneRow({ id: "z2", name: "other.", key: "other." });
		const caught = (() => {
			try {
				validateRrsetWrite({ op: "update", fields: { zone: "other." } }, rrsetRow(), by(), store([zoneRow(), other], [rrsetRow()]));
			} catch (err) {
				return toAnswer(err);
			}
			return null;
		})();
		expect(caught?.code).toBe("ZONE_IMMUTABLE");
		expect(caught?.field).toBe("zone");
	});

	it("a same-zone spelling twin is accepted — the fold decides, not the string", () => {
		const out = validateRrsetWrite({ op: "update", fields: { zone: "EXAMPLE." } }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]));
		expect(out.fields.zone).toBe("example.");
	});
});

describe("the departing owner group is previewed too (the r4 review's M9)", () => {
	it("RED — a rename that removes a manual override exposes a refusal in the group it leaves, over the production read", () => {
		const mach = rrsetRow({ id: "mach", name: "gw.example.", type: TYPE.CNAME, records: [{ target: "a.example." }, { target: "b.example." }], source: "machines" });
		const man = rrsetRow({ id: "man", name: "gw.example.", type: TYPE.CNAME, records: [{ target: "o.example." }] });
		const rows = [mach, man];
		// The production read: the arriving owner's rows (the new name — none), and the departing owner's rows as the
		// second keyed read (the group the row is leaving, the row gone from it).
		const deps = {
			zoneOf: () => zoneRow(),
			rrsetsOf: () => [],
			priorRowsOf: () => rows
		};
		expectRefusal(() => validateRrsetWrite({ op: "update", fields: { name: "moved.example." } }, man, by(), deps), ZoneErrorCode.CNAME_MULTIPLE);
	});

	it("RED — a delete that removes a manual override is refused: the write's own owner read IS the departing group", () => {
		const mach = rrsetRow({ id: "mach", name: "gw.example.", type: TYPE.CNAME, records: [{ target: "a.example." }, { target: "b.example." }], source: "machines" });
		const man = rrsetRow({ id: "man", name: "gw.example.", type: TYPE.CNAME, records: [{ target: "o.example." }] });
		const deps = { zoneOf: () => zoneRow(), rrsetsOf: () => [mach, man] };
		expectRefusal(() => validateRrsetWrite({ op: "delete" }, man, by(), deps), ZoneErrorCode.CNAME_MULTIPLE);
	});

	it("RED — the unit store's fallback: a rename out of a manual override is refused WITHOUT priorRowsOf (the r4 follow-up)", () => {
		// No priorRowsOf — the unit store hands the whole zone's rows over rrsetsOf; the departing preview filters them
		// to the prior owner key, so a rename out of a manual override is refused without the leaf's second keyed read.
		const mach = rrsetRow({ id: "mach", name: "gw.example.", type: TYPE.CNAME, records: [{ target: "a.example." }, { target: "b.example." }], source: "machines" });
		const man = rrsetRow({ id: "man", name: "gw.example.", type: TYPE.CNAME, records: [{ target: "o.example." }] });
		const deps = { zoneOf: () => zoneRow(), rrsetsOf: () => [mach, man] };
		expectRefusal(() => validateRrsetWrite({ op: "update", fields: { name: "moved.example." } }, man, by(), deps), ZoneErrorCode.CNAME_MULTIPLE);
	});
});

describe("the pass's serial/fingerprint write skips the preview (the r3 review's M7.4)", () => {
	it("a serial/fingerprint-only write runs no preview — the pass's write is O(1), not an O(zone) compile", () => {
		const out = validateZoneWrite({ op: "update", fields: { serial: 2026112502, fingerprint: "x" } }, zoneRow(), by(), {
			rrsetsOf: () => {
				throw new Error("the preview must not run for the pass's own write");
			}
		});
		expect(out.fields).toEqual({ serial: 2026112502, fingerprint: "x" });
	});
});

describe("a zone write is previewed whatever `disabled` says (the r3 review's S-new-2)", () => {
	it("RED — a kind change to forward with rrsets stored is refused on a DISABLED zone too (R1a)", () => {
		const z = zoneRow({ disabled: true });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.53"] }, soa: null } }, z, by(), store([z], [rrsetRow(), rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "198.51.100.1" }] })])),
			ZoneErrorCode.KIND_HAS_NO_DATA
		);
	});

	it("the same change on the ENABLED zone is refused (R1b — the states differ in nothing)", () => {
		const z = zoneRow();
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { kind: "forward", forward: { to: ["192.0.2.53"] }, soa: null } }, z, by(), store([z], [rrsetRow(), rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "198.51.100.1" }] })])),
			ZoneErrorCode.KIND_HAS_NO_DATA
		);
	});
});

describe("a removed zone's orphans: the sweep and the re-create (the r3 review's S-new-3)", () => {
	it("RED — a create of a zone whose folded key still carries live rrsets is refused ZONE_HAS_ORPHANS", () => {
		const orphan = rrsetRow({ name: "stale.example.", records: [{ address: "10.9.9.9" }] });
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", soa: SOA } }, null, by(), store([], [orphan, rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "198.51.100.1" }] })])), ZoneErrorCode.ZONE_HAS_ORPHANS);
	});

	it("the answer names the `name` field", () => {
		const caught = (() => {
			try {
				validateZoneWrite({ op: "create", fields: { name: "example.", soa: SOA } }, null, by(), store([], [rrsetRow()]));
			} catch (err) {
				return toAnswer(err);
			}
		})();
		expect(caught.code).toBe("ZONE_HAS_ORPHANS");
		expect(caught.field).toBe("name");
	});

	it("once the sweep has tombstoned them, the re-create is accepted", () => {
		const out = validateZoneWrite({ op: "create", fields: { name: "example.", soa: SOA } }, null, by(), store([], []));
		expect(out.fields.key).toBe("example.");
	});

	it("RED — the pass's orphan tombstone is admitted for an owned rrset whose zone is gone; every other writer of the same shape is refused", () => {
		const owned = rrsetRow({ source: "machines" });
		// The zone is gone (deps.zoneOf answers null): this package's own uncalled server work may tombstone it.
		expect(validateRrsetWrite({ op: "delete" }, owned, by(), { zoneOf: () => null })).toBeUndefined();
		// This module WITH a caller, a stranger module, and a client are all refused — the zone's absence lifts nothing.
		expectRefusal(() => validateRrsetWrite({ op: "delete" }, owned, { caller: { sub: "u" }, module: SELF_MODULE }, { zoneOf: () => null }), ZoneErrorCode.BAD_SOURCE);
		expectRefusal(() => validateRrsetWrite({ op: "delete" }, owned, by("@cldmv/digby-ext-transfer"), { zoneOf: () => null }), ZoneErrorCode.BAD_SOURCE);
		expectRefusal(() => validateRrsetWrite({ op: "delete" }, owned, { caller: { sub: "p_admin" }, module: null }, { zoneOf: () => null }), ZoneErrorCode.BAD_SOURCE);
		// And the same uncalled server write against an rrset whose zone still stands is refused as before (the r2 review's M3).
		expectRefusal(() => validateRrsetWrite({ op: "delete" }, owned, by(), store([zoneRow()], [owned])), ZoneErrorCode.BAD_SOURCE);
	});
});

describe("the soa's own serial (the r2 review's R6a/R6b nit)", () => {
	it("a create whose soa omits the serial is accepted — the server fills it in", () => {
		const { serial, ...noSerial } = SOA;
		const out = validateZoneWrite({ op: "create", fields: { name: "x.example.", soa: noSerial } }, null, by(), store([], []));
		expect(out.fields.soa).toEqual(noSerial);
	});

	it("RED — editing only soa.serial does not move the fingerprint (the served serial is the server's, not the rdata's)", () => {
		const a = compileZone(zoneValueOf(zoneRow()), [rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "198.51.100.1" }] })], null).fingerprint;
		const b = compileZone(zoneValueOf(zoneRow({ soa: { ...SOA, serial: 6 } })), [rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "198.51.100.1" }] })], null).fingerprint;
		expect(b).toBe(a);
	});

	it("the soa's timers are 32-bit unsigned (the r2 review's nit)", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", soa: { ...SOA, refresh: 0x100000000 } } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", soa: { ...SOA, minimum: -1 } } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});
});

describe("the kind rules at the write (the Q4 decision)", () => {
	it("RED — an rrset into a forward or stub zone is refused KIND_HAS_NO_DATA, the answer naming `kind`", () => {
		const fz = zoneRow({ id: "zf", name: "f.example.", key: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"], views: ["*"] }, soa: undefined });
		const sz = zoneRow({ id: "zs", name: "s.example.", key: "s.example.", kind: "stub", secondary: { primaries: ["192.0.2.1"], views: ["*"] }, soa: undefined });
		const caught = (() => {
			try {
				validateRrsetWrite({ op: "create", fields: { zone: "f.example.", name: "gw.f.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } }, null, by(), store([fz, sz], []));
			} catch (err) {
				return toAnswer(err);
			}
		})();
		expect(caught.code).toBe("KIND_HAS_NO_DATA");
		expect(caught.field).toBe("kind");
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "s.example.", name: "gw.s.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } }, null, by(), store([fz, sz], [])), ZoneErrorCode.KIND_HAS_NO_DATA);
	});

	it("an rrset write into a not-yet-transferred secondary is allowed — NOT_TRANSFERRED is a write allowance, the compile's gate", () => {
		const sz = zoneRow({ id: "zs", name: "example.", kind: "secondary", secondary: { primaries: ["192.0.2.1"] }, soa: undefined });
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } }, null, by(SOURCE_OWNERS.transfer), store([sz], []));
		expect(out.fields.zone).toBe("example.");
	});

	it("the owner-local differential covers the kind rules: the kind refusal is the same on both sides", () => {
		const kindDiff = (kindZone, label, mutation) => {
			const deps = { zoneOf: () => kindZone, rrsetsOf: () => [] };
			// The full-zone preview's side: the zone compiled WITH the write applied (the write's own row).
			const write = { zone: mutation.fields.zone, name: mutation.fields.name, type: mutation.fields.type, view: null, ttl: null, records: mutation.fields.records, comment: null, source: "manual" };
			let expected = null;
			try {
				previewZone(zoneValueOf(kindZone), [write]);
			} catch (err) {
				expected = err.code;
			}
			let actual = null;
			try {
				validateRrsetWrite(mutation, null, by(), deps);
			} catch (err) {
				actual = err.code;
			}
			expect(actual, label).toBe(expected);
		};
		kindDiff({ ...zoneRow({ id: "zf", name: "f.example.", key: "f.example.", kind: "forward", forward: { to: ["192.0.2.1"], views: ["*"] }, soa: undefined }) }, "forward", { op: "create", fields: { zone: "f.example.", name: "gw.f.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } });
		kindDiff({ ...zoneRow({ id: "zs", name: "s.example.", key: "s.example.", kind: "stub", secondary: { primaries: ["192.0.2.1"], views: ["*"] }, soa: undefined }) }, "stub", { op: "create", fields: { zone: "s.example.", name: "gw.s.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } });
		kindDiff({ ...zoneRow({ id: "zs2", name: "example.", kind: "secondary", secondary: { primaries: ["192.0.2.1"] }, soa: undefined }) }, "not-transferred secondary", { op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "192.0.2.9" }] } });
	});
});
