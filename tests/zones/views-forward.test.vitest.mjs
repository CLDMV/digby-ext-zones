/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /tests/zones/views-forward.test.vitest.mjs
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
 * @fileoverview The forward and stub snapshot shape (CLDMV/digby#64 §10.7): ONE entry, not per-view entries —
 * `{ zone, kind, disabled, fingerprint, forward: { to } | stub: { primaries }, views: [...forward.views] | null }`.
 * `views` is the `forward.views` filter as given, null when it is empty or absent (empty and absent both mean
 * "every recursion-on view"); a stub zone has no filter and carries null. The server applies the recursion check
 * from the classify result — the snapshot only carries the filter.
 */

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone } from "../../src/lib/compiler.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";


const forwardZone = (over = {}) => ({ name: "example.net.", kind: "forward", forward: { to: ["192.0.2.53"] }, disabled: false, ...over });
const stubZone = (over = {}) => ({ name: "example.org.", kind: "stub", secondary: { primaries: ["192.0.2.54"] }, disabled: false, ...over });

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

	it("`views` is null when `forward.views` is empty or absent — both mean every recursion-on view", () => {
		expect(compileZone(forwardZone(), [], null, { now: 0 }).views).toBeNull();
		expect(compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: [] } }), [], null, { now: 0 }).views).toBeNull();
	});

	it("a stub zone carries `stub: { primaries }` and no filter (views is null)", () => {
		const snap = compileZone(stubZone(), [], null, { now: 0 });
		expect(snap.stub).toEqual({ primaries: ["192.0.2.54"] });
		expect(snap.views).toBeNull();
		expect(snap.forward).toBeUndefined();
	});

	it("a disabled forward zone keeps the same shape surface, marked", () => {
		const snap = compileZone(forwardZone({ disabled: true }), [], null, { now: 0 });
		expect(snap.disabled).toBe(true);
		expect(snap.forward).toEqual({ to: ["192.0.2.53"] });
		expect(snap.views).toBeNull();
	});

	it("a forwarder or filter change moves the fingerprint without a serial bump (there is none to bump)", () => {
		const a = compileZone(forwardZone(), [], null, { now: 0 }).fingerprint;
		const b = compileZone(forwardZone({ forward: { to: ["192.0.2.54"] } }), [], null, { now: 0 }).fingerprint;
		const c = compileZone(forwardZone({ forward: { to: ["192.0.2.53"], views: ["lan"] } }), [], null, { now: 0 }).fingerprint;
		expect(a).not.toBe(b);
		expect(a).not.toBe(c);
	});

	it("any rrset in a forward or stub zone is still refused KIND_HAS_NO_DATA", () => {
		expectRefusal(() => compileZone(forwardZone(), [{ zone: "example.net.", name: "example.net.", type: TYPE.A, view: null, ttl: null, records: [{ address: "192.0.2.1" }], comment: null, source: "manual" }], null, { now: 0 }), ZoneErrorCode.KIND_HAS_NO_DATA);
	});
});
