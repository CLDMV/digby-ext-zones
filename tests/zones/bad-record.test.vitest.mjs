/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/bad-record.test.vitest.mjs
 *	@Date: 2026-12-23T20:08:40-08:00 (1798085320)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T20:08:40-08:00 (1798085320)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77, the rules on their own over the real wire: a record leaving a name that is already refused is let
 * go, a name that was fine and would be refused afterwards is not, and a failure that is no refusal of the content fails the
 * save. The stored rows are handed to the functions directly; tests/compose-bad-record.test.vitest.mjs runs the same rules in a
 * composed host.
 */

// The REAL wire, captured before anything else evaluates (see tests/helpers/real-wire.mjs).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { previewRefusal } from "../../src/lib/check.mjs";
import { buildPlan } from "../../src/lib/resolve.mjs";
import { previewRemaining, validateRrsetWrite, SELF_MODULE } from "../../src/lib/records.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ZONE = { name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600 };
const zoneRow = { id: "z1", key: "example.com.", rowVersion: 1, ...ZONE, disabled: false };
const row = (over) => ({ id: "r", rowVersion: 1, zone: "example.com.", name: "*.example.com.", type: TYPE.NS, view: null, ttl: null, records: ["ns1.example.com."], comment: null, source: "manual", ...over });
const two = () => [row({ id: "untagged" }), row({ id: "tagged", view: "lan" })];
const by = () => ({ caller: null, module: SELF_MODULE });
const deps = (rows, over = {}) => ({ zoneOf: () => zoneRow, rrsetsOf: () => rows, refusalOf: previewRefusal, ...over });
const remove = (rows, id, over) => validateRrsetWrite({ op: "delete" }, rows.find((r) => r.id === id), by(), deps(rows, over));

describe("previewRefusal answers only a refusal of the content", () => {
	it("is null for rows that are fine and the refusal for rows that are not", () => {
		expect(previewRefusal(ZONE, [row({ name: "gw.example.com." })])).toBeNull();
		const refusal = previewRefusal(ZONE, two());
		expect(refusal).toBeInstanceOf(ZoneError);
		expect(refusal.code).toBe(ZoneErrorCode.BAD_WILDCARD);
	});

	it("throws WIRE_NOT_READY, which says nothing about the rows", () => {
		const fault = new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "the wire is not up");
		const rows = [
			{
				get name() {
					throw fault;
				}
			}
		];
		expect(() => previewRefusal(ZONE, rows)).toThrow(fault);
	});

	it("throws a fault that is not a ZoneError", () => {
		const fault = new TypeError("a broken read");
		const rows = [
			{
				get name() {
					throw fault;
				}
			}
		];
		expect(() => previewRefusal(ZONE, rows)).toThrow(fault);
	});
});

describe("a delete at a name that is already refused", () => {
	for (const id of ["untagged", "tagged"]) {
		it(`lets the ${id} record go while the other stays`, () => {
			expect(() => remove(two(), id)).not.toThrow();
		});
	}

	it("is refused when the name was fine and would not be afterwards", () => {
		const rows = [row({ id: "a", name: "example.com." }), row({ id: "b", name: "example.com.", view: "lan" })];
		expect(() => remove(rows, "a")).toThrow(expect.objectContaining({ code: ZoneErrorCode.APEX_NS_TAGGED_ONLY }));
	});

	it("is checked in full when nothing can say whether the name was refused before", () => {
		expect(() => remove(two(), "untagged", { refusalOf: undefined })).toThrow(expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD }));
	});

	it("is refused when the zone value itself is refused, which says nothing about the name", () => {
		const rows = two();
		expect(() => remove(rows, "untagged", { zoneOf: () => ({ ...zoneRow, defaultTtl: -1 }) })).toThrow(expect.objectContaining({ code: ZoneErrorCode.BAD_ZONE }));
	});

	it("fails with the fault of the first check, and of the second, and of the store read", () => {
		const fault = new Error("the store is gone");
		const failing = () => {
			throw fault;
		};
		expect(() => remove(two(), "untagged", { refusalOf: failing })).toThrow(fault);
		let calls = 0;
		const second = (zoneValue, rrsets) => (++calls === 1 ? previewRefusal(zoneValue, rrsets) : failing());
		expect(() => remove(two(), "untagged", { refusalOf: second })).toThrow(fault);
		expect(calls).toBe(2);
		expect(() => remove(two(), "untagged", { rrsetsOf: failing })).toThrow(fault);
	});

	it("previews once when what stays is fine", () => {
		let calls = 0;
		previewRemaining(ZONE, two(), [], () => (calls++, null));
		expect(calls).toBe(1);
	});
});

describe("a rename and a change of view", () => {
	const update = (rows, id, fields) => validateRrsetWrite({ op: "update", fields }, rows.find((r) => r.id === id), by(), deps(rows));

	it("lets a refused record be renamed away from a name that keeps a refused one", () => {
		expect(() => update(two(), "untagged", { name: "gw.example.com." })).not.toThrow();
	});

	it("checks the new name in full", () => {
		expect(() => update(two(), "untagged", { name: "*.a.example.com." })).toThrow(expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD }));
	});

	it("checks a new name that is already refused in full", () => {
		const rows = [...two(), row({ id: "gw", name: "gw.example.com.", type: TYPE.TXT, records: ['"text"'] })];
		expect(() => update(rows, "gw", { name: "*.example.com." })).toThrow(expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD }));
	});

	it("checks a create at a name that is already refused in full", () => {
		const fields = { zone: "example.com.", name: "*.example.com.", type: TYPE.TXT, records: ['"text"'] };
		expect(() => validateRrsetWrite({ op: "create", fields }, null, by(), deps(two()))).toThrow(expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD }));
	});

	it("checks a change of view in full, as before", () => {
		expect(() => update(two(), "tagged", { view: "guest" })).toThrow(expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD }));
	});

	it("refuses a rename that leaves a name that was fine refused", () => {
		const rows = [row({ id: "a", name: "example.com." }), row({ id: "b", name: "example.com.", view: "lan" })];
		expect(() => update(rows, "a", { name: "gw.example.com." })).toThrow(expect.objectContaining({ code: ZoneErrorCode.APEX_NS_TAGGED_ONLY }));
	});
});

describe("a view removal", () => {
	const apex = row({ id: "apex", name: "example.com." });
	const plan = (resolution) => buildPlan({ view: "lan", resolutions: { "example.com.": resolution }, zones: [zoneRow], rrsets: [apex, ...two()] }).zones[0];

	it("plans the drop of a refused record beside another refused one", () => {
		expect(plan({ drop: true }).refusals).toEqual([]);
	});

	it("checks a replace in full, as before", () => {
		expect(plan({ replace: "guest" }).refusals).toEqual([expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD })]);
	});
});
