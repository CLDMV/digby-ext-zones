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
 * @fileoverview CLDMV/digby#98: the reason shown for an older version is the latest failed compile's, so it never names a
 * record that is gone; `since` stays the first failed compile's. The real compile pass runs over an in-memory store on the
 * real codec, into the lib state; what the server would be sent is read from the push's container.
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
const zone = { id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: { mname: "ns1.example.com.", rname: "host.example.com.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600, disabled: false };
const rr = (id, name, type, records, over = {}) => ({ id, rowVersion: 1, zone: "example.com.", name, type, view: null, ttl: null, records, comment: null, source: "manual", ...over });
const apex = rr("apex", "example.com.", TYPE.NS, [{ target: "ns1.example.com." }]);
/** Refused BAD_OWNER: the owner lies outside the zone. */
const outside = (id) => rr(id, `${id}.example.net.`, TYPE.A, [{ address: "10.0.10.9" }]);
/** Refused BAD_TTL. */
const negative = rr("negative", "www.example.com.", TYPE.A, [{ address: "10.0.10.8" }], { ttl: -1 });

/** An in-memory store and one pass over it. */
function store() {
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
	return s;
}
/** The `older` list the next push would carry. */
const older = () => buildContainer({ activation: "a", version: 1 }).older;

beforeEach(() => clearSnapshots());

/** A compiled zone that then holds two refused records, compiled once at T1. */
async function twoRefused() {
	const s = store();
	await s.pass(T1);
	s.rrsets = [apex, outside("first"), outside("second")];
	await s.pass(T1);
	expect(older()).toEqual([expect.objectContaining({ since: T1.toISOString(), code: ZoneErrorCode.BAD_OWNER, message: expect.stringContaining("first.example.net.") })]);
	return s;
}

describe("the reason of an older version", () => {
	it("names the record that is still refused after the first one is removed, since the first failure", async () => {
		const s = await twoRefused();
		s.rrsets = [apex, outside("second")];
		await s.pass(T2);
		const [entry] = older();
		expect(entry.message).toContain("second.example.net.");
		expect(entry.message).not.toContain("first.example.net.");
		expect(entry.since).toBe(T1.toISOString());
	});

	it("carries the code of the latest failure", async () => {
		const s = await twoRefused();
		s.rrsets = [apex, negative];
		await s.pass(T2);
		expect(older()).toEqual([expect.objectContaining({ since: T1.toISOString(), code: ZoneErrorCode.BAD_TTL, message: expect.stringContaining("www.example.com.") })]);
	});

	it("is a change the next push sends, and the same reason again is none", async () => {
		const s = await twoRefused();
		const before = changes();
		await s.pass(T2);
		expect(changes()).toBe(before);
		s.rrsets = [apex, outside("second")];
		await s.pass(T2);
		expect(changes()).toBeGreaterThan(before);
	});
});
