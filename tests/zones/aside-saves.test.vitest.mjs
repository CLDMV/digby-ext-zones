/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/aside-saves.test.vitest.mjs
 *	@Date: 2026-12-25T00:00:00-08:00 (1798185600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T00:00:00-08:00 (1798185600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77, saving: a record that is set aside doesn't stop a save that makes nothing worse. The
 * validate functions over plain rows and the real wire. The row numbers are the design's and the slice's.
 */

// The REAL wire, captured before anything else evaluates (see tests/helpers/real-wire.mjs).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import * as check from "../../src/lib/check.mjs";
import * as records from "../../src/lib/records.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneErrorCode } from "../../src/lib/errors.mjs";

const Z = "example.com.";
const WWW = "www.example.com.";
const WILD = "*.example.com.";
const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const FORWARD = { to: ["203.0.113.53"], views: ["*"] };

const zone = (over = {}) => ({ id: "z1", key: Z, rowVersion: 1, name: Z, kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, ...over });
/** A zone without an SOA, switched off: the shape a change of kind to forward accepts. */
const bare = (over = {}) => {
	const { soa: _soa, ...rest } = zone({ disabled: true, ...over });
	return rest;
};

let made = 0;
/** One stored rrset row, records as the stored strings. */
const rr = (name, type, values, over = {}) => ({ id: `r${String(++made).padStart(4, "0")}`, rowVersion: 1, zone: Z, name, type, view: null, ttl: 300, records: values, comment: null, source: "manual", ...over });
const apexNs = (over = {}) => rr(Z, TYPE.NS, ["ns1.example.com."], over);
const txt = (name, over = {}) => rr(name, TYPE.TXT, ['"seed"'], over);
/** What makes a row refused here: a ttl below nothing. */
const BAD = { ttl: -1 };
const wildNs = () => rr(WILD, TYPE.NS, ["ns1.example.com."]);

const deps = (value, rows, over = {}) => ({ zoneOf: () => value, rrsetsOf: () => rows, refusalOf: check.previewRefusal, lookOf: check.previewAside, ...over });
const by = (module = records.SELF_MODULE) => ({ caller: null, module });

/** Save a new record. */
const create = (rows, fields, { value = zone(), module, over } = {}) =>
	records.validateRrsetWrite({ op: "create", fields: { zone: Z, ...fields } }, null, by(module), deps(value, rows, over));
const update = (rows, current, fields) => records.validateRrsetWrite({ op: "update", fields }, current, by(), deps(zone(), rows));
const remove = (rows, current) => records.validateRrsetWrite({ op: "delete" }, current, by(), deps(zone(), rows));
const saveZone = (rows, fields, value = zone()) => records.validateZoneWrite({ op: "update", fields }, value, by(), deps(value, rows));
const a = (name, over = {}) => ({ name, type: TYPE.A, records: ["203.0.113.9"], ...over });
/** A record another extension writes. */
const transferred = (rows, fields) => create(rows, { source: "transfer", ...fields }, { module: records.SOURCE_OWNERS.transfer });

/** The refusal today's compile gives these rows: its code and message are what a save beside them answers. */
const todays = (rows, value = zone()) => {
	const refusal = check.previewRefusal(records.zoneValueOf(value), rows);
	return { code: refusal.code, message: refusal.message };
};
const refusedAs = (fn, expected) => expect(fn).toThrow(expect.objectContaining(expected));

describe("the saves beside a record that is set aside (section 7's table)", () => {
	it("row 12.1: a record at another name is saved", () => {
		expect(() => create([apexNs(), txt(WWW, BAD)], a("other.example.com."))).not.toThrow();
	});

	it("row 12.2: an A beside a bad TXT at the same name is saved", () => {
		expect(() => create([apexNs(), txt(WWW, BAD)], a(WWW))).not.toThrow();
	});

	it("row 12.3: an A at a wildcard beside a bad NS there is refused as before", () => {
		const bad = wildNs();
		const expected = todays([bad]);
		expect(expected.code).toBe(ZoneErrorCode.BAD_WILDCARD);
		refusedAs(() => create([apexNs(), bad], a(WILD)), expected);
	});

	it("row 12.4: the bad record is repaired", () => {
		const bad = txt(WWW, BAD);
		expect(() => update([apexNs(), bad], bad, { ttl: 300 })).not.toThrow();
	});

	it("row 12.5: the bad record and its neighbour are deleted", () => {
		const bad = txt(WWW, BAD);
		const neighbour = rr(WWW, TYPE.A, ["203.0.113.9"]);
		expect(() => remove([apexNs(), bad, neighbour], bad)).not.toThrow();
		expect(() => remove([apexNs(), bad, neighbour], neighbour)).not.toThrow();
	});

	it("row 12.6: the zone is saved: SOA, TTL, privacy, off and on", () => {
		const rows = [apexNs(), txt(WWW, BAD)];
		for (const fields of [{ soa: { ...SOA, refresh: 3600 } }, { defaultTtl: 60 }, { privateAddresses: "everyone" }, { disabled: true }]) {
			expect(() => saveZone(rows, fields)).not.toThrow();
		}
		expect(() => saveZone(rows, { disabled: false }, zone({ disabled: true }))).not.toThrow();
	});

	it("row 12.7: a primary with records is not made a forward zone", () => {
		refusedAs(() => saveZone([apexNs(), txt(WWW, BAD)], { kind: "forward", forward: FORWARD }, bare()), { code: ZoneErrorCode.KIND_HAS_NO_DATA });
	});

	it("row 13: a zone with a bad record is switched off and on", () => {
		const rows = [apexNs(), txt(WWW, BAD)];
		expect(() => saveZone(rows, { disabled: true })).not.toThrow();
		expect(() => saveZone(rows, { disabled: false }, zone({ disabled: true }))).not.toThrow();
	});
});

describe("a written record that would not be served", () => {
	it("row 61.1: an A at a wildcard beside a bad NS there is refused with the NS's reason", () => {
		const bad = wildNs();
		refusedAs(() => create([apexNs(), bad], a(WILD)), todays([bad]));
	});

	it("row 61.2: a TXT beside a sourced TXT that is set aside and closes it is refused with that row's reason", () => {
		const bad = txt(WWW, { ...BAD, source: "machines" });
		refusedAs(() => transferred([apexNs(), bad], { name: WWW, type: TYPE.TXT, records: ['"new"'] }), todays([bad]));
	});

	it("row 61.3: a record that hid a set-aside one is not moved out of its way", () => {
		const bad = rr(WWW, TYPE.A, ["203.0.113.8"], { ...BAD, source: "machines" });
		const manual = rr(WWW, TYPE.A, ["203.0.113.9"]);
		refusedAs(() => update([apexNs(), bad, manual], manual, { view: "lan" }), todays([bad]));
	});

	it("row 62.1: an A beside a sourced A whose value can't be read, both sourced, is refused", () => {
		const bad = rr(WWW, TYPE.A, ["not-an-address"], { source: "machines" });
		refusedAs(() => transferred([apexNs(), bad], a(WWW)), { code: ZoneErrorCode.BAD_RECORD });
	});

	it("row 62.2: an A beside an unreadable sourced record of another type is saved", () => {
		const bad = rr(WWW, TYPE.AAAA, ["not-an-address"], { source: "machines" });
		expect(() => transferred([apexNs(), bad], a(WWW))).not.toThrow();
	});

	it("row 62.3: a record whose value can't be read is not moved to another view", () => {
		const bad = rr(WWW, TYPE.A, ["not-an-address"]);
		refusedAs(() => update([apexNs(), bad], bad, { view: "office" }), { code: ZoneErrorCode.BAD_RECORD });
	});

	it("row 63: the written record's own bad value gives the same message as before", () => {
		refusedAs(() => create([apexNs()], a(WWW, { records: ["not-an-address"] })), {
			code: ZoneErrorCode.BAD_RECORD,
			message: `the rdata of "${WWW}" (1) does not parse: "not-an-address"`
		});
	});

	it("row 73.1: beside a bad sourced A tagged guest, an untagged A is saved", () => {
		const bad = rr(WWW, TYPE.A, ["203.0.113.8"], { ...BAD, view: "guest", source: "machines" });
		expect(() => create([apexNs(), bad], a(WWW))).not.toThrow();
	});

	it("row 73.2: beside it, an A tagged guest from another module is refused with the bad row's reason", () => {
		const bad = rr(WWW, TYPE.A, ["203.0.113.8"], { ...BAD, view: "guest", source: "machines" });
		refusedAs(() => transferred([apexNs(), bad], a(WWW, { view: "guest" })), todays([bad]));
	});
});

describe("zone faults the rows make", () => {
	it("row 64: with every apex NS tagged and a bad TXT there, the untagged NS is saved", () => {
		const rows = [apexNs({ view: "lan" }), txt(Z, BAD)];
		expect(() => create(rows, { name: Z, type: TYPE.NS, records: ["ns1.example.com."] })).not.toThrow();
	});

	it("row 65.1: a zone whose apex NS are all tagged is switched off", () => {
		expect(() => saveZone([apexNs({ view: "lan" })], { disabled: true })).not.toThrow();
	});

	it("row 65.2: a forward zone that has records is switched off", () => {
		const value = bare({ kind: "forward", forward: FORWARD, disabled: false });
		expect(() => saveZone([txt(WWW)], { disabled: true }, value)).not.toThrow();
	});

	it("row 65.3: a primary with records is not made a forward zone", () => {
		refusedAs(() => saveZone([apexNs(), txt(WWW)], { kind: "forward", forward: FORWARD }, bare()), { code: ZoneErrorCode.KIND_HAS_NO_DATA });
	});
});

describe("what is compared", () => {
	it("row 70: a name without bad records is compiled once for a save", () => {
		let calls = 0;
		const counting = (...args) => {
			calls++;
			return check.previewAside(...args);
		};
		create([apexNs(), txt(WWW)], a(WWW), { over: { lookOf: counting } });
		expect(calls).toBeLessThanOrEqual(1);
	});

	it("row 71.1: a new CNAME beside a good A is refused", () => {
		const good = rr(WWW, TYPE.A, ["203.0.113.9"]);
		const alias = rr(WWW, TYPE.CNAME, ["other.example.com."]);
		refusedAs(() => create([apexNs(), good], { name: WWW, type: TYPE.CNAME, records: ["other.example.com."] }), todays([good, alias]));
	});

	it("row 71.2: a new A beside a good CNAME is refused", () => {
		const alias = rr(WWW, TYPE.CNAME, ["other.example.com."]);
		refusedAs(() => create([apexNs(), alias], a(WWW)), todays([alias, rr(WWW, TYPE.A, ["203.0.113.9"])]));
	});

	it("row 71.3: the same when a clash with that code stands at the name in another view already", () => {
		const alias = rr(WWW, TYPE.CNAME, ["other.example.com."]);
		const tagged = [rr(WWW, TYPE.CNAME, ["inner.example.com."], { view: "lan" }), rr(WWW, TYPE.A, ["10.0.10.5"], { view: "lan" })];
		refusedAs(() => create([apexNs(), alias, ...tagged], a(WWW)), todays([alias, rr(WWW, TYPE.A, ["203.0.113.9"])]));
	});

	it("row 74: rows without an id, a new clash is refused", () => {
		const nameless = (row) => {
			const { id: _id, ...rest } = row;
			return rest;
		};
		const before = [apexNs(), rr("old.example.com.", TYPE.CNAME, ["other.example.com."], BAD), rr(WWW, TYPE.A, ["203.0.113.9"])].map(nameless);
		const after = [...before, nameless(rr(WWW, TYPE.CNAME, ["other.example.com."]))];
		refusedAs(() => records.judge(records.zoneValueOf(zone()), before, after), { code: ZoneErrorCode.CNAME_COEXISTENCE });
	});
});
