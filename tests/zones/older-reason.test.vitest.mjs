/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/older-reason.test.vitest.mjs
 *	@Date: 2026-12-23T20:48:54-08:00 (1798087734)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T20:48:54-08:00 (1798087734)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#98: the reason shown for an older version is the latest failed compile's, not the first one's;
 * `since` stays the first failed compile's. The failures are faults of the zone itself (no apex NS, then no SOA as well).
 * The real compile pass runs over an in-memory store on the real codec, into the lib state; what the server would be sent is
 * read from the push's container.
 */

import "../helpers/real-wire.mjs";

import { beforeEach, describe, expect, it } from "vitest";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";
import { buildContainer } from "../../src/lib/push.mjs";
import { changes, clearSnapshots } from "../../src/lib/state.mjs";

const T1 = new Date(Date.UTC(2026, 11, 1));
const T2 = new Date(Date.UTC(2026, 11, 2));
const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const zone = { id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false };
const apex = { id: "apex", rowVersion: 1, zone: "example.com.", name: "example.com.", type: TYPE.NS, view: null, ttl: null, records: [{ target: "ns1.example.com." }], comment: null, source: "manual" };

/** The `older` list the next push would carry. */
const older = () => buildContainer({ activation: "a", version: 1 }).older;

beforeEach(() => clearSnapshots());

/** A zone that compiled and then lost its apex NS, compiled once at T1; `pass` runs the next pass. */
async function withoutNs() {
	const s = { zones: [{ ...zone }], rrsets: [apex] };
	s.pass = (now) =>
		compileAll({
			query: async (type) => (type === "zone" ? s.zones : s.rrsets).map((row) => ({ ...row })),
			apply: async (mutation) => {
				Object.assign(s.zones[0], mutation.fields);
				return { status: "applied", record: null };
			},
			options: { now },
			log: () => {},
			readSetting: async () => []
		});
	await s.pass(T1);
	s.rrsets = [];
	await s.pass(T1);
	expect(older()).toEqual([expect.objectContaining({ since: T1.toISOString(), code: ZoneErrorCode.APEX_NS_REQUIRED })]);
	return s;
}

describe("the reason of an older version", () => {
	it("is the latest failure's code and message, since the first one", async () => {
		const s = await withoutNs();
		const [first] = older();
		s.zones[0].soa = null;
		await s.pass(T2);
		const [latest] = older();
		expect(latest).toMatchObject({ since: T1.toISOString(), code: ZoneErrorCode.APEX_SOA_REQUIRED });
		expect(latest.message).not.toBe(first.message);
		s.zones[0].soa = SOA;
		await s.pass(T2);
		expect(older()).toEqual([first]);
	});

	it("is a change the next push sends, and the same reason again is none", async () => {
		const s = await withoutNs();
		const before = changes();
		await s.pass(T2);
		expect(changes()).toBe(before);
		s.zones[0].soa = null;
		await s.pass(T2);
		expect(changes()).toBeGreaterThan(before);
	});
});
