/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/wire/validate-leaves.test.vitest.mjs
 *	@Date: 2026-11-30T03:43:42-08:00 (1796039022)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:52-08:00 (1797808192)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The validate leaves' parse swallow against the REAL wire codec (`tests/helpers/real-wire.mjs`, the
 * wire extension's composed api surface — never the fake): the names the real codec refuses — an over-long label
 * (LABEL_TOO_LONG), a name over 255 octets (NAME_TOO_LONG), a relative name (RELATIVE_NAME), malformed text
 * (BAD_PRESENTATION) — are still swallowed exactly as always, the lib rules refusing the write with their own answer
 * (BAD_OWNER / BAD_ZONE), so the fail-closed allowlist (`isNameParseFailure`, `src/lib/codec.mjs`) narrowed the catch
 * without changing any real refusal. The predicate itself is pinned here too: a wire error whose code is not a
 * name-parse failure, a ZoneError and a TypeError are all NOT name-parse failures.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// The store read the leaves make, behind a stub each test points at its own rows.
const state = vi.hoisted(() => ({ find: async () => [] }));
vi.mock("@cldmv/rummage/runtime", () => ({ self: { host: { records: { find: (...args) => state.find(...args) } } } }));

// The REAL wire, captured into the seam before anything else evaluates (see tests/helpers/real-wire.mjs).
import "../helpers/real-wire.mjs";

import { validate as validateRrset } from "../../src/api/records/rrset/validate.mjs";
import { validate as validateZone } from "../../src/api/records/zone/validate.mjs";
import { isNameParseFailure } from "../../src/lib/codec.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";
import { SELF_MODULE } from "../../src/lib/records.mjs";

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

/** A writer with no verified caller and a module of its own (server-initiated work, the common leaf write). */
const BY = { caller: null, module: SELF_MODULE };

/** A 64-octet label — one over the codec's 63-octet limit (digby-ext-wire `src/lib/names.mjs:132`). */
const LONG_LABEL = "a".repeat(64);

beforeEach(() => {
	state.find = async () => [];
});

describe("the names the REAL codec refuses are still swallowed — the refusals never changed (digby#59 part 3)", () => {
	it("an rrset whose owner label is too long refuses BAD_OWNER (the real LABEL_TOO_LONG swallowed)", async () => {
		let err;
		try {
			await validateRrset({ op: "create", fields: { zone: "example.", name: `${LONG_LABEL}.example.`, type: 1, records: [{ address: "10.0.0.9" }] } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_OWNER });
		expect(err.message).toMatch(/does not parse as an absolute name/);
	});

	it("an rrset whose zone label is too long refuses BAD_OWNER the same way", async () => {
		let err;
		try {
			await validateRrset({ op: "create", fields: { zone: `${LONG_LABEL}.`, name: "gw.example.", type: 1, records: [{ address: "10.0.0.9" }] } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_OWNER });
	});

	it("a relative owner name refuses BAD_OWNER (the real RELATIVE_NAME swallowed)", async () => {
		let err;
		try {
			await validateRrset({ op: "create", fields: { zone: "example.", name: "gw", type: 1, records: [{ address: "10.0.0.9" }] } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_OWNER });
	});

	it("a zone whose name label is too long refuses BAD_ZONE (the real LABEL_TOO_LONG swallowed)", async () => {
		let err;
		try {
			await validateZone({ op: "create", fields: { name: `${LONG_LABEL}.`, kind: "primary", soa: SOA } }, null, BY);
		} catch (e) {
			err = e;
		}
		expect(err).toMatchObject({ answer: true, code: ZoneErrorCode.BAD_ZONE });
	});
});

describe("the predicate (`isNameParseFailure`) — what is and is not a name-parse failure", () => {
	it("a wire error carrying a name-parse code is one", () => {
		for (const code of ["BAD_PRESENTATION", "RELATIVE_NAME", "LABEL_TOO_LONG", "NAME_TOO_LONG"]) {
			expect(isNameParseFailure(Object.assign(new Error(code), { name: "WireError", code }))).toBe(true);
		}
	});

	it("a wire error with any other code is not — the default is fail closed", () => {
		for (const code of ["TRUNCATED", "BAD_RDATA", "VALUE_OUT_OF_RANGE", "UNKNOWN_MNEMONIC"]) {
			expect(isNameParseFailure(Object.assign(new Error(code), { name: "WireError", code }))).toBe(false);
		}
	});

	it("a ZoneError and a TypeError are not", () => {
		expect(isNameParseFailure(new TypeError("not a wire error"))).toBe(false);
		// A ZoneError carries zones' own name — never the wire's shape — so the seam's predicate refuses it even
		// with a code-shaped property (the wire's errors.is accepts the name-plus-code shape, and a ZoneError's
		// name is not WireError).
		expect(isNameParseFailure(Object.assign(new Error("zones' own class"), { name: "ZoneError", code: "WIRE_NOT_READY" }))).toBe(false);
	});
});
