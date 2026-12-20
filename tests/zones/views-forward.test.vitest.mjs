/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/views-forward.test.vitest.mjs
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
 * @fileoverview The forward and stub snapshot shape (CLDMV/digby#64 §10.7): ONE entry, not per-view entries —
 * `{ zone, kind, disabled, fingerprint, forward: { to } | stub: { primaries }, views: "*" | [...names] }` (the M6
 * amendment: the list is required — a forward zone's `forward.views`, a stub's `secondary.views`). `views` is the
 * string `"*"` when the stored list is `["*"]` (every recursion-on view), otherwise the names array, `[]` staying
 * `[]` — the zone forwards for nobody. The server applies the recursion check from the classify result — the
 * snapshot only carries the list.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone } from "../../src/lib/compiler.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";


const forwardZone = (over = {}) => ({ name: "example.net.", kind: "forward", forward: { to: ["192.0.2.53"], views: ["*"] }, disabled: false, ...over });
const stubZone = (over = {}) => ({ name: "example.org.", kind: "stub", secondary: { primaries: ["192.0.2.54"], views: ["*"] }, disabled: false, ...over });

/**
 * Assert `fn` refuses with exactly `code`.
 * @param {() => unknown} fn
 * @param {string} code
 */
function expectRefusal(fn, code) {
	let err;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	expect(err, "expected a refusal, got a value").toBeInstanceOf(ZoneError);
	expect(err.code).toBe(code);
}

describe("the forward and stub snapshot shape (§10.7)", () => {
	it("a forward zone compiles ONE entry — the forwarding block, the filter, and no per-view entries", () => {
		const snap = compileZone(forwardZone({ forward: { to: ["192.0.2.53:5353"], views: ["lan", "tailnet"] } }), [], null, { now: 0 });
		// The shape's core keys; the full §10.7 key set (visibility included) is pinned in views-snapshot.test.
		for (const key of ["zone", "kind", "disabled", "fingerprint", "forward", "views"]) expect(snap[key], `key ${key}`).toBeDefined();
		expect(snap.zone).toBe("example.net.");
		expect(snap.kind).toBe("forward");
		expect(snap.disabled).toBe(false);
		expect(snap.forward).toEqual({ to: ["192.0.2.53:5353"] });
		expect(snap.views).toEqual(["lan", "tailnet"]);
		expect(snap.serial).toBeUndefined();
		expect(snap.soa).toBeUndefined();
		expect(snap.variants).toBeUndefined();
		expect(snap.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	});

	it("`views` is the string \"*\" when the stored list is [\"*\"] — every recursion-on view (the M6 amendment)", () => {
		expect(compileZone(forwardZone(), [], null, { now: 0 }).views).toBe("*");
	});

	it("`views` is the names array as stored, and `[]` stays [] — the zone forwards for nobody (the M6 amendment)", () => {
		expect(compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: ["lan", "office"] } }), [], null, { now: 0 }).views).toEqual(["lan", "office"]);
		expect(compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: [] } }), [], null, { now: 0 }).views).toEqual([]);
	});

	it("a stub zone carries `stub: { primaries }` and its `secondary.views` as the list", () => {
		const snap = compileZone(stubZone(), [], null, { now: 0 });
		expect(snap.stub).toEqual({ primaries: ["192.0.2.54"] });
		expect(snap.views).toBe("*");
		expect(snap.forward).toBeUndefined();
	});

	it("a disabled forward zone keeps the same shape surface, marked", () => {
		const snap = compileZone(forwardZone({ disabled: true }), [], null, { now: 0 });
		expect(snap.disabled).toBe(true);
		expect(snap.forward).toEqual({ to: ["192.0.2.53"] });
		expect(snap.views).toBe("*");
	});

	it("a forwarder or filter change moves the fingerprint without a serial bump (there is none to bump)", () => {
		const a = compileZone(forwardZone(), [], null, { now: 0 }).fingerprint;
		const b = compileZone(forwardZone({ forward: { to: ["192.0.2.54"], views: ["*"] } }), [], null, { now: 0 }).fingerprint;
		const c = compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: ["lan"] } }), [], null, { now: 0 }).fingerprint;
		expect(a).not.toBe(b);
		expect(a).not.toBe(c);
	});

	it("any rrset in a forward or stub zone is still refused KIND_HAS_NO_DATA", () => {
		expectRefusal(() => compileZone(forwardZone(), [{ zone: "example.net.", name: "example.net.", type: TYPE.A, view: null, ttl: null, records: [{ address: "192.0.2.1" }], comment: null, source: "manual" }], null, { now: 0 }), ZoneErrorCode.KIND_HAS_NO_DATA);
	});
});

describe("ZR-2: the forward/stub view list is required and entry-checked (the M6 amendment)", () => {
	it("a forward zone with no list is refused BAD_VIEW on forward.views — absent is no longer \"every view\"", () => {
		expectRefusal(() => compileZone({ name: "example.net.", kind: "forward", forward: { to: ["192.0.2.53"] }, disabled: false }, [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});

	it("a stub zone with no list is refused BAD_VIEW on secondary.views", () => {
		expectRefusal(() => compileZone({ name: "example.org.", kind: "stub", secondary: { primaries: ["192.0.2.54"] }, disabled: false }, [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});

	it("a non-array list is refused BAD_VIEW on the list's field", () => {
		expectRefusal(() => compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: "lan" } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
		expectRefusal(() => compileZone(stubZone({ secondary: { primaries: ["192.0.2.54"], views: "lan" } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});

	it("a plain secondary carrying secondary.views is refused BAD_VIEW — only a stub does", () => {
		expectRefusal(() => compileZone({ name: "s.example.", kind: "secondary", secondary: { primaries: ["192.0.2.54"], views: ["*"] }, disabled: false }, [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});

	it("an entry that is not a view name, or is `all`, is refused BAD_VIEW on the list's field", () => {
		expectRefusal(() => compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: ["Lan"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
		expectRefusal(() => compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: ["all"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
		expectRefusal(() => compileZone(stubZone({ secondary: { primaries: ["192.0.2.54"], views: ["all"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});

	it("`*` stands alone: beside any other entry it is refused BAD_VIEW", () => {
		expectRefusal(() => compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: ["*", "lan"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
		expectRefusal(() => compileZone(stubZone({ secondary: { primaries: ["192.0.2.54"], views: ["lan", "*"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});

	it("a duplicate entry is refused BAD_VIEW on the list's field", () => {
		expectRefusal(() => compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: ["lan", "lan"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
		expectRefusal(() => compileZone(stubZone({ secondary: { primaries: ["192.0.2.54"], views: ["lan", "lan"] } }), [], null, { now: 0 }), ZoneErrorCode.BAD_VIEW);
	});
});
