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
import { validateRrsetWrite, validateZoneWrite, zoneValueOf, SOURCE_OWNERS, SELF_MODULE, toAnswer, previewZone, rrsetOwnerOf, rrsetKeyOf } from "../../src/lib/records.mjs";
import { compileZone, foldKey } from "../../src/lib/compiler.mjs";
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

	it("an rrset create is normalized to its full shape and derives its unique key and owner, folded", () => {
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "GW.example.", type: TYPE.A, records: ["192.0.2.1"] } }, null, by(), store([zoneRow()], []));
		expect(out.fields).toMatchObject({ zone: "example.", name: "GW.example.", type: TYPE.A, view: null, ttl: null, comment: null, source: "manual" });
		expect(out.fields.key).toBe(`example.|gw.example.|${TYPE.A}|null|manual`);
		// The derived `owner` beside the key (the r3 review's M7.1): the folded (zone, owner) the owner-group reads go by.
		expect(out.fields.owner).toBe("example.|gw.example.");
	});

	it("a partial update writes only the fields it names (plus the derived key and owner, recomputed from the merge)", () => {
		const out = validateRrsetWrite({ op: "update", fields: { records: ["192.0.2.9"] } }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]));
		expect(out.fields).toEqual({ records: ["rdata-parsed(1, 192.0.2.9)"], key: `example.|gw.example.|${TYPE.A}|null|manual`, owner: "example.|gw.example." });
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

	it("an ENABLED PRIMARY carries its soa; a secondary need not — its transfer brings it (the Q4 decision)", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "primary" } }, null, by(), store([], [])), ZoneErrorCode.APEX_SOA_REQUIRED);
		// A secondary with its primaries and no soa yet is accepted at the write — the compile reports
		// NOT_TRANSFERRED and nothing is served until the transfer lands (the preview allows the write).
		const out = validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary", secondary: { primaries: ["10.0.0.1"] } } }, null, by(), store([], []));
		expect(out.fields.kind).toBe("secondary");
	});

	it("RED — a secondary without its required primaries block is refused, enabled or disabled (the Q4 decision)", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary" } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary", disabled: true } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		const out = validateZoneWrite({ op: "create", fields: { name: "example.", kind: "secondary", secondary: { primaries: ["10.0.0.1"] }, disabled: true } }, null, by(), store([], []));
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

describe("rule: a type change re-checks the rdata against the NEW type (the r2 review's S2)", () => {
	it("RED — an A rrset cannot become a CNAME carrying its A rdata: the stored records ride the write and the codec refuses them as the new type", () => {
		// The fake wire's formatter accepts anything, so this proof swaps in one that answers as the real codec does —
		// an A value formatted as a CNAME is a refusal (the real codec's verdict is the wire suites').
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

	it("an A rrset whose stored rdata parses as the new type carries the same records through", () => {
		const out = validateRrsetWrite({ op: "update", fields: { type: TYPE.A } }, rrsetRow(), by(), store([zoneRow()], [rrsetRow()]));
		expect(out.fields.records).toEqual([{ address: "10.0.0.1" }]);
	});
});

describe("rule: the zone value's structured shapes (the r2 review's S3 — the codec never checked them)", () => {
	it("RED — any soa object is NOT accepted on the zone: soa {} is refused", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", soa: {} } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("a well-formed forward block, secondary block and dnssec are accepted on a primary; a forward zone carries no soa (the Q4 decision)", () => {
		const out = validateZoneWrite(
			{ op: "create", fields: { name: "x.example.", kind: "primary", soa: SOA, forward: { to: ["10.0.0.1"] }, secondary: { primaries: ["10.0.0.2"] }, dnssec: true } },
			null,
			by(),
			store([], [])
		);
		expect(out.fields.forward).toEqual({ to: ["10.0.0.1"] });
		// A forward zone's value carries no soa — the compile's kind rules refuse one (BAD_ZONE, field soa).
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "f.example.", kind: "forward", forward: { to: ["10.0.0.1"] }, soa: SOA } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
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
	it("RED — a disabled zone with kind 'bogus' and views 'x' is refused", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "d.example.", kind: "bogus", views: "x", disabled: true } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});

	it("RED — rrsets in a disabled zone skip nothing: a CNAME beside an A, an owner outside the zone, a bad wildcard, an unknown view and a bad ttl are all refused", () => {
		const z = zoneRow({ disabled: true });
		const s = store([z], [rrsetRow()]);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, records: ["o.example."] } }, null, by(), s), ZoneErrorCode.CNAME_COEXISTENCE);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "evil.other.", type: TYPE.A, records: [{ address: "1.1.1.1" }] } }, null, by(), s), ZoneErrorCode.BAD_OWNER);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "a.*.example.", type: TYPE.A, records: [{ address: "1.1.1.1" }] } }, null, by(), s), ZoneErrorCode.BAD_WILDCARD);
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "v.example.", type: TYPE.A, view: "nope", records: [{ address: "1.1.1.1" }] } }, null, by(), s), ZoneErrorCode.BAD_VIEW);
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

describe("the owner-local preview (the r3 review's M7.2 — the differential)", () => {
	const views = ["lan", "tail"];
	const zone = zoneRow({ views });
	/** The corpus rows: the apex NS, an A in each form, a machines-sourced A, a CNAME, a wildcard, a sub-delegation. */
	const rows = () => [
		{ ...rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "10.9.9.1" }] }), owner: "example.|example." },
		{ ...rrsetRow({ id: "a1", name: "gw.example.", type: TYPE.A, view: "lan", records: [{ address: "10.0.0.1" }] }), owner: "example.|gw.example." },
		{ ...rrsetRow({ id: "a2", name: "gw.example.", type: TYPE.A, view: null, records: [{ address: "10.0.0.2" }], source: "machines" }), owner: "example.|gw.example." },
		{ ...rrsetRow({ id: "c1", name: "alias.example.", type: TYPE.CNAME, records: ["other.example."] }), owner: "example.|alias.example." },
		{ ...rrsetRow({ id: "w1", name: "*.lan.example.", type: TYPE.A, records: [{ address: "10.0.0.3" }] }), owner: "example.|*.lan.example." },
		{ ...rrsetRow({ id: "d1", name: "sub.example.", type: TYPE.NS, records: [{ address: "10.0.0.4" }] }), owner: "example.|sub.example." }
	];
	/** The write merged into the full-zone row list — what the FULL-ZONE preview compiles. */
	const fullZoneWith = (fields, currentId, op) => {
		const list = rows().filter((r) => !(currentId && r.id === currentId));
		if (op !== "delete" && fields) {
			const current = currentId ? rows().find((r) => r.id === currentId) : null;
			const merged = { ...(current ?? { zone: "example.", view: null, ttl: null, comment: null, source: "manual" }), ...fields };
			list.push({ ...merged, view: merged.view ?? null, source: merged.source ?? "manual", records: merged.records ?? [{ address: "10.0.0.8" }] });
		}
		return list;
	};
	/** Owner-local refuse/accept vs full-zone refuse/accept, per corpus write. */
	const differential = (label, mutation, currentId = null, writer) => {
		const deps = { zoneOf: () => zone, rrsetsOf: () => rows() };
		// The FULL-zone preview's verdict: compile the whole zone with the write applied.
		let expected = null;
		try {
			previewZone(zoneValueOf(zone), fullZoneWith(mutation?.fields, currentId, mutation?.op));
		} catch (err) {
			expected = err.code;
		}
		// The lib's verdict: validateRrsetWrite, whose preview is owner-local.
		let actual = null;
		try {
			validateRrsetWrite(mutation, currentId ? rows().find((r) => r.id === currentId) : null, writer ?? by(), deps);
		} catch (err) {
			actual = err.code;
		}
		expect(actual, label).toBe(expected);
	};

	it("every corpus write's owner-local refuse/accept equals the full-zone preview's", () => {
		const corpus = [
			["create an A at a fresh owner", { op: "create", fields: { zone: "example.", name: "new.example.", type: TYPE.A, records: [{ address: "192.0.2.1" }] } }],
			["create a CNAME beside the A at gw (refused, per view on the merged data)", { op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, records: ["o.example."] } }],
			["create a CNAME at gw tagged the other view (accepted — the lan A is not its group)", { op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.CNAME, view: "tail", records: ["o.example."] } }],
			["create a CNAME at the apex (refused CNAME_AT_APEX — the apex SOA stand-in's node)", { op: "create", fields: { zone: "example.", name: "example.", type: TYPE.CNAME, records: ["o.example."] } }],
			["create an owner outside the zone (refused BAD_OWNER)", { op: "create", fields: { zone: "example.", name: "gw.other.", type: TYPE.A, records: [{ address: "10.0.0.5" }] } }],
			["create a bad wildcard (refused BAD_WILDCARD)", { op: "create", fields: { zone: "example.", name: "a.*.example.", type: TYPE.A, records: [{ address: "10.0.0.6" }] } }],
			["create tagged an unknown view (refused BAD_VIEW)", { op: "create", fields: { zone: "example.", name: "v.example.", type: TYPE.A, view: "nope", records: [{ address: "10.0.0.7" }] } }],
			["create with a negative ttl (refused BAD_TTL)", { op: "create", fields: { zone: "example.", name: "t.example.", type: TYPE.A, ttl: -3, records: [{ address: "10.0.0.8" }] } }],
			["create a normal wildcard one label below its owner (accepted)", { op: "create", fields: { zone: "example.", name: "*.deep.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }],
			["update the machines row by id onto a name that carries a CNAME (refused CNAME_COEXISTENCE)", { op: "update", fields: { name: "alias.example." } }, "a2", by(SOURCE_OWNERS.machines)],
			["update the CNAME by id to carry two records (refused CNAME_MULTIPLE)", { op: "update", fields: { records: ["x.example.", "y.example."] } }, "c1"],
			["update the apex NS by id (accepted — the group still compiles)", { op: "update", fields: { records: [{ address: "10.9.9.9" }] } }, "ns"],
			["delete the wildcard row (accepted)", { op: "delete" }, "w1"],
			["delete the delegation NS (accepted — completeness is the pass's, not a write's)", { op: "delete" }, "d1"],
			["delete the apex NS (accepted at the write — the pass refuses the zone until an NS lands again)", { op: "delete" }, "ns"]
		];
		for (const [label, mutation, currentId, writer] of corpus) differential(label, mutation, currentId, writer);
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
	it("RED — dropping a view stored rrsets are tagged with is refused on a DISABLED zone too (R1a)", () => {
		const z = zoneRow({ views: ["lan", "tail"], disabled: true });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { views: ["lan"] } }, z, by(), store([z], [rrsetRow({ view: "tail" }), rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "10.9.9.1" }] })])),
			ZoneErrorCode.BAD_VIEW
		);
	});

	it("the same drop on the ENABLED zone is refused (R1b — the states differ in nothing)", () => {
		const z = zoneRow({ views: ["lan", "tail"] });
		expectRefusal(
			() => validateZoneWrite({ op: "update", fields: { views: ["lan"] } }, z, by(), store([z], [rrsetRow({ view: "tail" }), rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "10.9.9.1" }] })])),
			ZoneErrorCode.BAD_VIEW
		);
	});
});

describe("a removed zone's orphans: the sweep and the re-create (the r3 review's S-new-3)", () => {
	it("RED — a create of a zone whose folded key still carries live rrsets is refused ZONE_HAS_ORPHANS", () => {
		const orphan = rrsetRow({ name: "stale.example.", records: [{ address: "10.9.9.9" }] });
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "example.", soa: SOA } }, null, by(), store([], [orphan, rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "10.9.9.1" }] })])), ZoneErrorCode.ZONE_HAS_ORPHANS);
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
		const a = compileZone(zoneValueOf(zoneRow()), [rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "10.9.9.1" }] })], null).fingerprint;
		const b = compileZone(zoneValueOf(zoneRow({ soa: { ...SOA, serial: 6 } })), [rrsetRow({ id: "ns", name: "example.", type: TYPE.NS, records: [{ address: "10.9.9.1" }] })], null).fingerprint;
		expect(b).toBe(a);
	});

	it("the soa's timers are 32-bit unsigned (the r2 review's nit)", () => {
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", soa: { ...SOA, refresh: 0x100000000 } } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
		expectRefusal(() => validateZoneWrite({ op: "create", fields: { name: "x.example.", soa: { ...SOA, minimum: -1 } } }, null, by(), store([], [])), ZoneErrorCode.BAD_ZONE);
	});
});

describe("the kind rules at the write (the Q4 decision)", () => {
	it("RED — an rrset into a forward or stub zone is refused KIND_HAS_NO_DATA, the answer naming `kind`", () => {
		const fz = zoneRow({ id: "zf", name: "f.example.", key: "f.example.", kind: "forward", forward: { to: ["10.0.0.1"] }, soa: undefined });
		const sz = zoneRow({ id: "zs", name: "s.example.", key: "s.example.", kind: "stub", secondary: { primaries: ["10.0.0.1"] }, soa: undefined });
		const caught = (() => {
			try {
				validateRrsetWrite({ op: "create", fields: { zone: "f.example.", name: "gw.f.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, by(), store([fz, sz], []));
			} catch (err) {
				return toAnswer(err);
			}
		})();
		expect(caught.code).toBe("KIND_HAS_NO_DATA");
		expect(caught.field).toBe("kind");
		expectRefusal(() => validateRrsetWrite({ op: "create", fields: { zone: "s.example.", name: "gw.s.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, by(), store([fz, sz], [])), ZoneErrorCode.KIND_HAS_NO_DATA);
	});

	it("an rrset write into a not-yet-transferred secondary is allowed — NOT_TRANSFERRED is a write allowance, the compile's gate", () => {
		const sz = zoneRow({ id: "zs", name: "example.", kind: "secondary", secondary: { primaries: ["10.0.0.1"] }, soa: undefined });
		const out = validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, by(SOURCE_OWNERS.transfer), store([sz], []));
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
		kindDiff({ ...zoneRow({ id: "zf", name: "f.example.", key: "f.example.", kind: "forward", forward: { to: ["10.0.0.1"] }, soa: undefined }) }, "forward", { op: "create", fields: { zone: "f.example.", name: "gw.f.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } });
		kindDiff({ ...zoneRow({ id: "zs", name: "s.example.", key: "s.example.", kind: "stub", secondary: { primaries: ["10.0.0.1"] }, soa: undefined }) }, "stub", { op: "create", fields: { zone: "s.example.", name: "gw.s.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } });
		kindDiff({ ...zoneRow({ id: "zs2", name: "example.", kind: "secondary", secondary: { primaries: ["10.0.0.1"] }, soa: undefined }) }, "not-transferred secondary", { op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } });
	});
});
