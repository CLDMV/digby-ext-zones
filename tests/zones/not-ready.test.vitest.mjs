/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/not-ready.test.vitest.mjs
 *	@Date: 2026-12-23T20:48:03-08:00 (1798087683)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T20:48:03-08:00 (1798087683)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#97: `WIRE_NOT_READY` says nothing about a zone, so the zone check, the view-removal plan and a
 * replace import fail with it instead of listing it as a refusal of the zone. Over the real wire, with one leaf at a time
 * replaced by one that throws it.
 */

// The REAL wire, captured before anything else evaluates (see tests/helpers/real-wire.mjs).
import { wire as realWire } from "../helpers/real-wire.mjs";

import { afterEach, describe, expect, it } from "vitest";
import { checkZone } from "../../src/lib/check.mjs";
import { importZoneFile } from "../../src/lib/import.mjs";
import { buildPlan } from "../../src/lib/resolve.mjs";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ZONE = { name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600 };
const zoneRow = { id: "z1", key: "example.com.", rowVersion: 1, ...ZONE, disabled: false };
const row = (over) => ({ id: "r", rowVersion: 1, zone: "example.com.", name: "example.com.", type: TYPE.NS, view: null, ttl: null, records: ["ns1.example.com."], comment: null, source: "manual", ...over });

const fault = new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "the wire is not up");
const down = () => {
	throw fault;
};
/** The zone's own name does not get through the codec: what parses it first meets the fault (in the check, the zone value's validation). */
const namesDown = () => setWire({ ...realWire, domain: { ...realWire.domain, parse: (name, ...rest) => (name === ZONE.name ? down() : realWire.domain.parse(name, ...rest)) } });
/** Stored record strings are not parsed: the compile of the rows meets the fault. */
const recordsDown = () => setWire({ ...realWire, rdata: { ...realWire.rdata, parse: down } });

afterEach(() => setWire(realWire));

describe("the zone check", () => {
	it("fails with the fault from the zone value's validation", () => {
		namesDown();
		expect(() => checkZone(ZONE, [])).toThrow(fault);
	});

	it("fails with the fault from the compile of the records", () => {
		recordsDown();
		expect(() => checkZone(ZONE, [row()])).toThrow(fault);
	});
});

describe("the view-removal plan", () => {
	it("fails with the fault", () => {
		const rrsets = [row({ id: "apex" }), row({ id: "tagged", name: "www.example.com.", type: TYPE.A, view: "lan", records: ["10.0.10.1"] })];
		namesDown();
		expect(() => buildPlan({ view: "lan", resolutions: { "example.com.": { drop: true } }, zones: [zoneRow], rrsets })).toThrow(fault);
	});
});

describe("a replace import", () => {
	const text = ["$ORIGIN example.com.", "$TTL 3600", "@ IN SOA ns1.example.com. hostmaster.example.com. 1 7200 900 1209600 3600", "@ IN NS ns1.example.com.", "www IN A 10.0.10.1", ""].join("\n");

	for (const dryRun of [false, true]) {
		it(`fails with the fault and writes nothing${dryRun ? ", on a dry run too" : ""}`, async () => {
			const applied = [];
			const deps = { zoneOf: async () => zoneRow, rrsetsOf: async () => [row({ id: "apex" })], apply: async (mutation) => (applied.push(mutation), { status: "applied" }) };
			recordsDown();
			await expect(importZoneFile(text, { mode: "replace", dryRun }, deps)).rejects.toBe(fault);
			expect(applied).toEqual([]);
		});
	}
});
