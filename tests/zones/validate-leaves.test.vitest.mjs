/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/validate-leaves.test.vitest.mjs
 *	@Date: 2026-11-30T02:48:16-08:00 (1796035696)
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
 * @fileoverview The record model's validate leaves, at the unit layer — `src/api/records/rrset/validate.mjs` and
 * `src/api/records/zone/validate.mjs` called directly, the store read behind a stub (`@cldmv/rummage/runtime`'s
 * `self` mocked — there is no composed instance in a unit run) and the wire this suite's fake
 * (`tests/setup-wire.mjs`). What the composed suites cannot drive lives here:
 *
 *   1. The parse catch is FAIL CLOSED (digby#59 part 3): only a wire error whose code is a name-parse failure — the
 *      `isNameParseFailure` allowlist (`src/lib/codec.mjs`) — is swallowed, and then the leaf reads nothing while the
 *      lib rules' derivation refuses the write. A ZoneError escaping the seam (the wiring refusal WIRE_NOT_READY), a
 *      TypeError from a broken wire leaf, and a wire error with any OTHER code all propagate: the write fails with
 *      them, never runs the rules with no store behind it (an rrset delete must fail, never be accepted).
 *   2. The unreadable stored record (rrset/validate.mjs's `priorKey` catch): a rename of a stored row whose own
 *      names do not parse skips the departing read — the lib rules decide with what they have (#59 nit).
 *   3. A zone write with no name reads nothing and the lib rules refuse it (the zone leaf's name branch, #59 nit);
 *      an rrset write with no names does the same (the rrset leaf's names branch, #59 part 3).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// The store read the leaves make, behind a stub each test points at its own rows.
const state = vi.hoisted(() => ({ find: async () => [] }));
vi.mock("@cldmv/rummage/runtime", () => ({ self: { host: { records: { find: (...args) => state.find(...args) } } } }));

// The fake wire, captured before anything else evaluates — THIS suite's stand-in only (see tests/setup-wire.mjs).
import "../setup-wire.mjs";

import { validate as validateRrset } from "../../src/api/records/rrset/validate.mjs";
import { validate as validateZone } from "../../src/api/records/zone/validate.mjs";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { compileZone, validateZone as validateZoneValue } from "../../src/lib/compiler.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";
import { SELF_MODULE, validateRrsetWrite } from "../../src/lib/records.mjs";
import { fakeWire, FakeWireError, fakeCodes } from "../helpers/fake-wire.mjs";

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** A stored zone row (its fields plus the framework's own columns). */
const zoneRow = (over = {}) => ({ id: "z1", rowVersion: 3, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, serial: 2026112501, ...over });

/** A stored rrset row. */
const rrsetRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.", name: "gw.example.", type: TYPE.A, view: null, ttl: null, records: [{ address: "10.0.0.1" }], comment: null, source: "manual", ...over });

/** A writer with no verified caller and a module of its own (server-initiated work, the common leaf write). */
const BY = { caller: null, module: SELF_MODULE };

/** The wire whose name parse raises the seam's own wiring refusal — the shape a not-yet-captured surface reaches the codec as. */
const brokenParseWire = () => ({
	...fakeWire,
	domain: {
		...fakeWire.domain,
		parse: () => {
			throw new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "no surface");
		}
	}
});

beforeEach(() => {
	state.find = async () => [];
	setWire(fakeWire);
	fakeWire.calls.length = 0;
});

describe("the parse catch rethrows a ZoneError (the seam's wiring refusal is not a parse failure — #59 S1)", () => {
	it("an rrset delete fails WIRE_NOT_READY when the codec's parse raises the wire's refusal — it is never accepted", async () => {
		state.find = async () => [];
		setWire(brokenParseWire());
		try {
			let err;
			try {
				// The delete's own names (the record's) reach the leaf's parse — the wire's refusal escapes it.
				await validateRrset({ op: "delete", id: "r1" }, rrsetRow(), BY);
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(ZoneError);
			expect(err.code).toBe(ZoneErrorCode.WIRE_NOT_READY);
		} finally {
			setWire(fakeWire);
		}
	});

	it("a zone delete fails WIRE_NOT_READY when the codec's parse raises the wire's refusal — it is never accepted", async () => {
		state.find = async () => [];
		setWire(brokenParseWire());
		try {
			let err;
			try {
				// A delete, not a create: the zone-value rules rethrow a seam ZoneError themselves, so a create fails
				// with WIRE_NOT_READY whatever the leaf does — the leaf's own catch only shows on a write the lib
				// runs with no store behind it, and a delete is exactly that write.
				await validateZone({ op: "delete", id: "z1" }, zoneRow(), BY);
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(ZoneError);
			expect(err.code).toBe(ZoneErrorCode.WIRE_NOT_READY);
		} finally {
			setWire(fakeWire);
		}
	});

	it("a plain parse failure stays the one swallow — the rrset leaf reads nothing and the lib rules' derivation refuses", async () => {
		state.find = async () => [];
		let err;
		try {
			// A relative owner name: the fake's parse refuses it with a plain wire error, the leaf swallows it, reads
			// nothing, and validateRrsetWrite's derivation refuses the write with its own answer — the ANSWER the leaf
			// converts every refusal to.
			await validateRrset({ op: "create", fields: { zone: "example.", name: "gw", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_OWNER });
	});

	it("a plain parse failure stays the one swallow — the zone leaf reads nothing and the lib rules refuse", async () => {
		state.find = async () => [];
		let err;
		try {
			// A relative zone name: the fake's parse refuses it with a plain wire error, the leaf swallows it, reads
			// nothing, and the lib's zone-value rules refuse the write with their own answer — the ANSWER the leaf
			// converts every refusal to.
			await validateZone({ op: "create", fields: { name: "example", kind: "primary", soa: SOA } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_ZONE });
	});
});

describe("the unreadable stored record (the rrset leaf's priorKey catch — #59 nit)", () => {
	it("a rename of a stored record whose own names do not parse skips the departing read — the lib rules decide with what they have", async () => {
		const calls = [];
		state.find = async (type, byFields) => {
			calls.push(`${type}:${JSON.stringify(byFields)}`);
			return type === "zone" ? [zoneRow()] : [];
		};
		// The write's own names parse (a rename inside the zone); the RECORD's stored name does not — the priorKey
		// catch runs, no departing read is made, and the write goes through the rules with the arriving group only.
		const out = await validateRrset({ op: "update", id: "r1", fields: { name: "gw2.example." } }, rrsetRow({ name: "relative" }), BY);
		expect(out.fields.name).toBe("gw2.example.");
		expect(calls).toEqual(['zone:{"key":"example."}', 'rrset:{"owner":"example.|gw2.example."}']); // two reads, no departing one
	});
});

describe("the zone leaf's name branch (a write with no name — #59 nit)", () => {
	it("a zone write with no name reads nothing and the lib rules refuse it", async () => {
		state.find = async () => [];
		let err;
		try {
			await validateZone({ op: "create", fields: { kind: "primary", soa: SOA } }, null, BY);
		} catch (e) {
			err = e;
		}
		// The leaf converts the refusal to its ANSWER (a validation "no" goes back to the caller).
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_ZONE });
	});
});

describe("the parse catch is fail closed — only a name-parse failure is swallowed (digby#59 part 3)", () => {
	/** The wire whose name parse raises a wire error with a code that is NOT a name-parse failure. */
	const otherCodeWire = () => ({
		...fakeWire,
		domain: {
			...fakeWire.domain,
			parse: () => {
				throw new FakeWireError(fakeCodes.BAD_RDATA, "probe: not a name-parse failure");
			}
		}
	});

	it("a wire error with a code OUTSIDE the name-parse allowlist propagates from an rrset write — fail closed", async () => {
		setWire(otherCodeWire());
		try {
			let err;
			try {
				// BAD_RDATA is a real wire code, but a name parse never raises it: swallowing it would run the rules
				// with no store behind the write, so it must escape the leaf.
				await validateRrset({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, BY);
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(FakeWireError);
			expect(err.code).toBe(fakeCodes.BAD_RDATA);
		} finally {
			setWire(fakeWire);
		}
	});

	it("a wire error with a code OUTSIDE the name-parse allowlist propagates from a zone write — fail closed", async () => {
		setWire(otherCodeWire());
		try {
			let err;
			try {
				await validateZone({ op: "create", fields: { name: "example.", kind: "primary", soa: SOA } }, null, BY);
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(FakeWireError);
			expect(err.code).toBe(fakeCodes.BAD_RDATA);
		} finally {
			setWire(fakeWire);
		}
	});

	it("an rrset write with no names reads nothing and the lib rules refuse it (the rrset leaf's names branch)", async () => {
		let err;
		try {
			// Neither a zone nor a name reaches the leaf (a create with neither field): the names branch is skipped,
			// nothing is read, and the lib rules refuse the write with their own answer.
			await validateRrset({ op: "create", fields: { type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_OWNER });
		// The message is asserted separately: a RegExp inside toMatchObject is matched VACUOUSLY (the r3
		// review's B2 — vitest 5.1.1 lets any RegExp pass), so it pins nothing there.
		expect(err.message).toMatch(/an rrset names its zone/);
	});

	it("an rrset write with a zone but no name is refused the same way (the names branch, the owner half)", async () => {
		let err;
		try {
			await validateRrset({ op: "create", fields: { zone: "example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_OWNER });
		expect(err.message).toMatch(/an rrset needs a name/);
	});
});

describe("every allowlisted catch is pinned — a non-allowlisted error propagates from each site (S2, N3)", () => {
	/**
	 * Make the fake wire's name parse throw a TypeError for the names `hit` accepts, for the body's duration — the
	 * shape a broken wire leaf reaches every gate as (not a parse refusal, not a ZoneError).
	 */
	function parseFault(hit, body) {
		const original = fakeWire.domain.parse;
		fakeWire.domain.parse = (name) => {
			if (hit(name)) throw new TypeError(`probe: wire leaf crashed on ${name}`);
			return original(name);
		};
		try {
			return body();
		} finally {
			fakeWire.domain.parse = original;
		}
	}

	it("records.mjs's zone fold propagates a TypeError — the write fails with it, never BAD_OWNER (S2)", () => {
		let err;
		parseFault((n) => n === "example.", () => {
			try {
				validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, BY, {});
			} catch (e) {
				err = e;
			}
		});
		expect(err).toBeInstanceOf(TypeError);
	});

	it("records.mjs's preview owner-key derivation propagates a TypeError — the delete is never accepted without its preview (S2)", () => {
		let err;
		parseFault((n) => n === "gw.example.", () => {
			try {
				// A DELETE: the owner-group preview is the ONLY fold of the record's names the lib does (the zone fold
				// and the key derivation are create/update-only), so this pin is 409's alone — the preview must run,
				// and a broken wire leaf must fail the write, never let it through unpreviewed.
				validateRrsetWrite({ op: "delete", id: "r1" }, rrsetRow(), BY, { zoneOf: () => zoneRow(), rrsetsOf: () => [rrsetRow()] });
			} catch (e) {
				err = e;
			}
		});
		expect(err).toBeInstanceOf(TypeError);
	});

	it("records.mjs's ZONE_IMMUTABLE fold propagates a TypeError — the move is never allowed by a swallowed fold (M2)", () => {
		let err;
		// The fault hits only the FIRST parse of the stored zone's name: the ZONE_IMMUTABLE fold (:366) is the first,
		// the key derivation at the end folds the same name again, and the pin must fail at the fold it names.
		let hit = false;
		parseFault((n) => {
			if (n !== "example." || hit) return false;
			hit = true;
			return true;
		}, () => {
			try {
				// The write's NEW zone parses (the fault hits only the stored zone's name — the fold the
				// ZONE_IMMUTABLE check wraps). With the fold swallowed the move would be allowed.
				validateRrsetWrite({ op: "update", id: "r1", fields: { zone: "qz." } }, rrsetRow(), BY, {});
			} catch (e) {
				err = e;
			}
		});
		expect(err).toBeInstanceOf(TypeError);
	});

	it("compiler.mjs's zone-name parse propagates a TypeError — never a BAD_ZONE refusal (S2)", () => {
		let err;
		parseFault((n) => n === "example.", () => {
			try {
				validateZoneValue({ name: "example.", kind: "primary", soa: SOA });
			} catch (e) {
				err = e;
			}
		});
		expect(err).toBeInstanceOf(TypeError);
	});

	it("the compiler's owner parse propagates a TypeError from the wire — a wire bug is never a caller's BAD_OWNER (N3)", () => {
		let err;
		parseFault((n) => n === "www.example.", () => {
			try {
				compileZone({ name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600 }, [rrsetRow({ name: "www.example.", type: TYPE.A, records: [{ address: "10.0.0.1" }] })], null, {});
			} catch (e) {
				err = e;
			}
		});
		expect(err).toBeInstanceOf(TypeError);
	});

	it("rowOwnerKey propagates a TypeError from a stored row's unreadable name — the preview is never silently narrowed (N4)", () => {
		let err;
		parseFault((n) => n === "relative", () => {
			try {
				// The owner-group read hands back a stored row whose name does not parse (a TypeError from the wire,
				// not a parse refusal): rowOwnerKey must propagate it. With the catch reverted to a bare swallow the
				// row reads as no owner, the preview runs without it, and the group the CNAME rules see is silently
				// narrowed.
				validateRrsetWrite({ op: "create", fields: { zone: "example.", name: "gw.example.", type: TYPE.A, records: [{ address: "10.0.0.9" }] } }, null, BY, { zoneOf: () => zoneRow(), rrsetsOf: () => [rrsetRow({ name: "relative" })] });
			} catch (e) {
				err = e;
			}
		});
		expect(err).toBeInstanceOf(TypeError);
	});
});
