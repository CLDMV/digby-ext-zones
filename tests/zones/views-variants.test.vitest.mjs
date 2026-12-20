/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/views-variants.test.vitest.mjs
 *	@Date: 2026-12-01T02:08:36-08:00 (1796119716)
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
 * @fileoverview The record-level views model (CLDMV/digby#64): every zone exists in every view. The snapshot's
 * `variants` carries the `all` variant — built from the view-null rrsets — plus one variant per distinct tag, each
 * built with the override (the most specific match wins, §10.3); the server serves `variants[V] ?? variants.all`.
 * The tag grammar (ZR-1) and the `forward.views` grammar (ZR-2) ride here, and the gone rules — tag-must-be-listed,
 * the subset rule, `VIEW_REQUIRED` — are pinned absent. Fixtures are documentation ranges only (§17.2).
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone, IMPLICIT_VIEW } from "../../src/lib/compiler.mjs";
import { validateZoneWrite, zoneValueOf } from "../../src/lib/records.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";


const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** A primary example.com. zone value with overrides — no `views[]`, the field is gone. */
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
const NS = (ns) => ({ ns });

/** The server's variant rule, as a helper the snapshot docs name: `variants[V] ?? variants.all`. */
function variantOf(snapshot, view) {
	return snapshot.variants?.[view] ?? snapshot.variants?.[IMPLICIT_VIEW] ?? null;
}

/** Records served at one name+type in one variant, or null when the node carries none. */
function served(snapshot, view, name, type) {
	return variantOf(snapshot, view)?.nodes?.[name]?.rrsets?.[type]?.records ?? null;
}

/**
 * Assert `fn` refuses with exactly `code`, and (optionally) carries the context fields.
 * @param {() => unknown} fn
 * @param {string} code
 * @param {{ zone?: string, owner?: string, view?: string|null, field?: string }} [ctx]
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

describe("the variants model (CLDMV/digby#64 §10.1)", () => {
	it("the snapshot's key is `variants`: the all variant from the view-null rrsets, plus one per distinct tag", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("203.0.113.5")]),
				rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" }),
				rr("www.example.com.", TYPE.A, [A("198.51.100.5")], { view: "tailnet" })
			],
			null,
			{ now: 0 }
		);
		expect(Object.keys(snap.variants).sort()).toEqual(["all", "lan", "tailnet"]);
		// The all variant carries the view-null rrsets only; each tag its own.
		expect(served(snap, "all", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("192.0.2.5")]);
		expect(served(snap, "tailnet", "www.example.com.", TYPE.A)).toEqual([A("198.51.100.5")]);
		expect(snap.variants.all.nodes["example.com."].rrsets[TYPE.SOA]).toBeTruthy();
	});

	it("`variants[V] ?? variants.all` — a view whose tag no rrset carries serves the all variant", () => {
		const snap = compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("203.0.113.5")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })], null, { now: 0 });
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("192.0.2.5")]);
		expect(served(snap, "tailnet", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
		expect(variantOf(snap, "nosuch")).toBe(variantOf(snap, "all"));
	});

	it("a stored row that still carries `views` is ignored — the compiler never reads it", () => {
		const snap = compileZone(zone({ views: ["lan", "tailnet"] }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("203.0.113.5")], { view: "lan" })], null, { now: 0 });
		expect(Object.keys(snap.variants).sort()).toEqual(["all", "lan"]);
		// The record model's normalization drops it on the row's next write.
		const out = validateZoneWrite({ op: "update", fields: { views: ["lan"] } }, { id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", views: ["lan"], soa: SOA, disabled: false }, { module: "someone", caller: null }, {});
		expect(out.fields.views).toBeUndefined();
		// The zone VALUE the compiler is handed never carries it either.
		expect(zoneValueOf({ name: "example.com.", kind: "primary", views: ["lan"] }).views).toBeUndefined();
	});

	it("a zone with no tagged rrsets compiles exactly one variant (all)", () => {
		const snap = compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")])], null, { now: 0 });
		expect(Object.keys(snap.variants)).toEqual([IMPLICIT_VIEW]);
	});

	it("a preview builds the same variants (for discard)", () => {
		const preview = compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })], null, { preview: true, now: 0 });
		expect(Object.keys(preview.variants).sort()).toEqual(["all", "lan"]);
	});
});

describe("ZR-1: an rrset tag matches the view-name grammar and is never `all`", () => {
	it("a grammar-valid tag on a zone that lists no views compiles — the tag-must-be-listed rule is gone", () => {
		const snap = compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })], null, { now: 0 });
		expect(Object.keys(snap.variants).sort()).toEqual(["all", "lan"]);
	});

	it("refuses a tag that is not a view name, with the code and field", () => {
		for (const bad of ["Lan", "1lan", "lan-", "-lan", "a".repeat(33), "la n", "lan_x"]) {
			expectRefusal(() => compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: bad })], null, { now: 0 }), ZoneErrorCode.BAD_VIEW, { zone: "example.com." });
		}
	});

	it("refuses the tag `all` — the all-variants key is not a tag", () => {
		expectRefusal(() => compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "all" })], null, { now: 0 }), ZoneErrorCode.BAD_VIEW, { zone: "example.com." });
	});

	it("the grammar's edges: 1 and 32 characters accepted, uppercase and digit-first refused", () => {
		const snap = compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "a" }), rr("mail.example.com.", TYPE.A, [A("192.0.2.6")], { view: "a".repeat(32) })], null, { now: 0 });
		expect(Object.keys(snap.variants).sort()).toEqual(["a", "a".repeat(32), "all"]);
	});

	it("the tag rule runs whatever `disabled` says (M4)", () => {
		expectRefusal(() => compileZone(zone({ disabled: true }), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "all" })], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});
});

describe("ZR-2: `forward.views` entries match the grammar, never `all`, appear once — no subset rule", () => {
	const forward = (over = {}) => ({ name: "example.net.", kind: "forward", forward: { to: ["192.0.2.53"] }, disabled: false, ...over });

	it("a forward zone with a `forward.views` filter and NO zone.views compiles — the subset rule is gone", () => {
		const snap = compileZone(forward({ forward: { to: ["192.0.2.53"], views: ["lan"] } }), [], null, { now: 0 });
		expect(snap.views).toEqual(["lan"]);
		expect(snap.forward).toEqual({ to: ["192.0.2.53"] });
	});

	it("refuses a filter entry that is not a view name, or is `all`, with the field `forward.views`", () => {
		expectRefusal(() => compileZone(forward({ forward: { to: ["192.0.2.53"], views: ["Lan"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW, { field: "forward.views" });
		expectRefusal(() => compileZone(forward({ forward: { to: ["192.0.2.53"], views: ["all"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW, { field: "forward.views" });
	});

	it("refuses a duplicate filter entry", () => {
		expectRefusal(() => compileZone(forward({ forward: { to: ["192.0.2.53"], views: ["lan", "lan"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW, { field: "forward.views" });
	});

	it("the \"*\" list means every recursion-on view and the empty one means nobody (the M6 amendment)", () => {
		expect(compileZone(forward({ forward: { to: ["192.0.2.53"], views: ["*"] } }), [], null, { now: 0 }).views).toBe("*");
		expect(compileZone(forward({ forward: { to: ["192.0.2.53"], views: [] } }), [], null, { now: 0 }).views).toEqual([]);
	});

	it("the rule runs whatever `disabled` says", () => {
		expectRefusal(() => compileZone(forward({ disabled: true, forward: { to: ["192.0.2.53"], views: ["all"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW, { field: "forward.views" });
	});
});

describe("the override: the most specific match wins (§10.3)", () => {
	it("the split-horizon pair: lan gets only the tagged A, every other view the untagged one", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("203.0.113.5")]),
				rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })
			],
			null,
			{ now: 0 }
		);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("192.0.2.5")]);
		expect(served(snap, "all", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
		expect(served(snap, "tailnet", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
	});

	it("a tagged sourced row overrides an untagged manual row — the tagged record is the more specific match", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("203.0.113.5")], { source: "manual" }),
				rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan", source: "machines" })
			],
			null,
			{ now: 0 }
		);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("192.0.2.5")]);
		expect(served(snap, "all", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
	});

	it("a tagged AAAA leaves the untagged A alone — the override is per type", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("203.0.113.5")]),
				rr("www.example.com.", TYPE.AAAA, [AAAA("2001:db8::5")]),
				rr("www.example.com.", TYPE.AAAA, [AAAA("2001:db8:1::5")], { view: "lan" })
			],
			null,
			{ now: 0 }
		);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
		expect(served(snap, "lan", "www.example.com.", TYPE.AAAA)).toEqual([AAAA("2001:db8:1::5")]);
		expect(served(snap, "all", "www.example.com.", TYPE.AAAA)).toEqual([AAAA("2001:db8::5")]);
	});

	it("a tagged A next to an untagged CNAME compiles: lan sees the A, other views the CNAME (ZR-6 after the override)", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.CNAME, [CNAME("app.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })
			],
			null,
			{ now: 0 }
		);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("192.0.2.5")]);
		expect(served(snap, "lan", "www.example.com.", TYPE.CNAME)).toBeNull();
		expect(served(snap, "all", "www.example.com.", TYPE.CNAME)).toEqual([CNAME("app.example.com.")]);
		expect(served(snap, "all", "www.example.com.", TYPE.A)).toBeNull();
	});

	it("a tagged CNAME next to an untagged A compiles: lan sees the CNAME, other views the A (rule 1: T replaces all of U)", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("203.0.113.5")]),
				rr("www.example.com.", TYPE.AAAA, [AAAA("2001:db8::5")]),
				rr("www.example.com.", TYPE.CNAME, [CNAME("app.example.com.")], { view: "lan" })
			],
			null,
			{ now: 0 }
		);
		expect(served(snap, "lan", "www.example.com.", TYPE.CNAME)).toEqual([CNAME("app.example.com.")]);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toBeNull();
		expect(served(snap, "lan", "www.example.com.", TYPE.AAAA)).toBeNull();
		expect(served(snap, "all", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
		expect(served(snap, "all", "www.example.com.", TYPE.AAAA)).toEqual([AAAA("2001:db8::5")]);
	});

	it("a view with no tags at a name sees the untagged data there", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("203.0.113.5")]),
				rr("mail.example.com.", TYPE.A, [A("192.0.2.25")], { view: "lan" })
			],
			null,
			{ now: 0 }
		);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("203.0.113.5")]);
		expect(served(snap, "lan", "mail.example.com.", TYPE.A)).toEqual([A("192.0.2.25")]);
	});

	it("manual-over-sourced runs inside the surviving tag", () => {
		const snap = compileZone(
			zone(),
			[
				rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
				rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan", source: "machines" }),
				rr("www.example.com.", TYPE.A, [A("192.0.2.9")], { view: "lan", source: "manual" })
			],
			null,
			{ now: 0 }
		);
		expect(served(snap, "lan", "www.example.com.", TYPE.A)).toEqual([A("192.0.2.9")]);
	});

	it("the CNAME rules still refuse within one variant after the override", () => {
		expectRefusal(
			() =>
				compileZone(
					zone(),
					[
						rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]),
						rr("www.example.com.", TYPE.CNAME, [CNAME("app.example.com.")], { view: "lan" }),
						rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "lan" })
					],
					null,
					{ now: 0 }
				),
			ZoneErrorCode.CNAME_COEXISTENCE,
			{ zone: "example.com.", view: "lan" }
		);
	});
});

describe("the gone rules stay gone", () => {
	it("no tag-must-be-listed refusal: every grammar-valid tag compiles", () => {
		const snap = compileZone(zone(), [rr("example.com.", TYPE.NS, [NS("ns1.example.com.")]), rr("www.example.com.", TYPE.A, [A("192.0.2.5")], { view: "never-heard-of-it" })], null, { now: 0 });
		expect(Object.keys(snap.variants).sort()).toEqual(["all", "never-heard-of-it"]);
	});

	it("VIEW_REQUIRED is not a code any more", () => {
		expect(ZoneErrorCode.VIEW_REQUIRED).toBeUndefined();
	});
});
