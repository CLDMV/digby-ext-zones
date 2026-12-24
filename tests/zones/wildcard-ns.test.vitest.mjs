/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/wildcard-ns.test.vitest.mjs
 *	@Date: 2026-12-23T08:32:18-08:00 (1798043538)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T08:32:18-08:00 (1798043538)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#71: an NS rrset whose owner's first label is a lone `*` is refused BAD_WILDCARD with the
 * answer field `type`, whatever its view tag, ttl or source and in any spelling of the name. The rule lives in the
 * compiler's rrset validation, so these rows reach it through each path that runs it: the compiler itself, a record
 * save, the persisted compile pass, the zone check, the file import and the view resolve plan. Over the real wire, so
 * the escaped spellings are decoded by the real name parser.
 */

// The REAL wire, captured before anything else evaluates (see tests/helpers/real-wire.mjs).
import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone, foldKey } from "../../src/lib/compiler.mjs";
import { compileAll } from "../../src/lib/compile-run.mjs";
import { checkZone } from "../../src/lib/check.mjs";
import { importZoneFile } from "../../src/lib/import.mjs";
import { buildPlan } from "../../src/lib/resolve.mjs";
import { validateRrsetWrite, toAnswer, SELF_MODULE } from "../../src/lib/records.mjs";
import { TYPE } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ZONE = { name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600 };
const NOW = new Date(Date.UTC(2026, 11, 22));

/** One rrset value in the zone, records as parsed values. */
const rr = (name, type, records, over = {}) => ({ zone: "example.com.", name, type, view: null, ttl: 300, records, comment: null, source: "manual", ...over });
const apexNs = () => rr("example.com.", TYPE.NS, [{ target: "ns1.example.com." }]);

/** The ZoneError a call raises, failing the test when nothing, or something else, is thrown. */
function refusalOf(fn) {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(ZoneError);
		return err;
	}
	throw new Error("expected a ZoneError, got none");
}

/** A stored zone row and rrset rows, with the accessors a record write is validated against. */
const zoneRow = { id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false };
const rrsetRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.com.", name: "gw.example.com.", type: TYPE.A, view: null, ttl: null, records: ["10.0.10.1"], comment: null, source: "manual", ...over });
const store = (rrsets) => ({
	zoneOf: (name) => (foldKey(name) === foldKey(zoneRow.name) ? zoneRow : null),
	rrsetsOf: (zone) => rrsets.filter((r) => foldKey(r.zone) === foldKey(zone))
});
const by = () => ({ caller: null, module: SELF_MODULE });

/** A record stored before the rule existed: an NS at a wildcard owner. */
const oldWildcardNs = () => rrsetRow({ id: "old", name: "*.example.com.", type: TYPE.NS, records: ["ns1.example.com."] });

describe("the compiler refuses an NS rrset at a wildcard owner (row 1)", () => {
	const spellings = [
		["a wildcard below the apex", "*.example.com.", {}],
		["a deeper wildcard", "*.a.example.com.", {}],
		["a wildcard tagged to a view", "*.example.com.", { view: "lan" }],
		["a wildcard with another ttl and source", "*.example.com.", { ttl: 60, source: "machines" }],
		["an escaped star", "\\*.example.com.", {}],
		["a decimal escape of the star", "\\042.example.com.", {}],
		["a wildcard in an upper-case zone spelling", "*.EXAMPLE.COM.", {}]
	];
	for (const [label, name, over] of spellings) {
		it(`refuses ${label} (${name}) with the code, owner, type and the type field`, () => {
			const err = refusalOf(() => compileZone(ZONE, [apexNs(), rr(name, TYPE.NS, [{ target: "ns2.example.com." }], over)], null, { now: NOW }));
			expect(err.code).toBe(ZoneErrorCode.BAD_WILDCARD);
			expect(err.owner).toBe(name);
			expect(err.type).toBe(TYPE.NS);
			expect(err.field).toBe("type");
			expect(err.message).toMatch(/cannot delegate/);
			expect(toAnswer(err).field).toBe("type");
		});
	}

	it("a `*` in the wrong place is still refused first, with today's message and the default field", () => {
		const err = refusalOf(() => compileZone(ZONE, [apexNs(), rr("foo.*.example.com.", TYPE.NS, [{ target: "ns2.example.com." }])], null, { now: NOW }));
		expect(err.code).toBe(ZoneErrorCode.BAD_WILDCARD);
		expect(err.message).toMatch(/outside the owner's first label/);
		expect(err.field).toBeUndefined();
		expect(toAnswer(err).field).toBe("name");
	});

	it("an NS at a wildcard with a second `*` gets the placement refusal, not the NS one", () => {
		const err = refusalOf(() => compileZone(ZONE, [apexNs(), rr("*.*.example.com.", TYPE.NS, [{ target: "ns2.example.com." }])], null, { now: NOW }));
		expect(err.message).toMatch(/outside the owner's first label/);
		expect(toAnswer(err).field).toBe("name");
	});

	it("the apex NS of a zone that is itself named `*.example.com.` stays allowed (RFC 4592 section 4.1)", () => {
		const own = { zone: "*.example.com." };
		const snap = compileZone({ ...ZONE, name: "*.example.com." }, [rr("*.example.com.", TYPE.NS, [{ target: "ns1.example.com." }], own)], null, { now: NOW });
		expect(snap.variants.all.nodes["*.example.com."].rrsets[TYPE.NS].records).toEqual([{ target: "ns1.example.com." }]);
	});

	it("the default answer field of BAD_WILDCARD stays `name` for the placement refusal of any type", () => {
		const err = refusalOf(() => compileZone(ZONE, [apexNs(), rr("ab*d.example.com.", TYPE.A, [{ address: "10.0.10.1" }])], null, { now: NOW }));
		expect(toAnswer(err).field).toBe("name");
	});
});

describe("a record save refuses it (row 2)", () => {
	it("a create of an NS at a wildcard is refused with the type field", () => {
		const err = refusalOf(() => validateRrsetWrite({ op: "create", fields: { zone: "example.com.", name: "*.example.com.", type: TYPE.NS, records: ["ns2.example.com."] } }, null, by(), store([])));
		expect(err.code).toBe(ZoneErrorCode.BAD_WILDCARD);
		expect(toAnswer(err).field).toBe("type");
	});

	it("an update that changes the type to NS at a wildcard name is refused", () => {
		const stored = rrsetRow({ name: "*.example.com." });
		const err = refusalOf(() => validateRrsetWrite({ op: "update", fields: { type: TYPE.NS, records: ["ns2.example.com."] } }, stored, by(), store([stored])));
		expect(err.code).toBe(ZoneErrorCode.BAD_WILDCARD);
		expect(toAnswer(err).field).toBe("type");
	});

	it("an update that changes the name of an NS record to a wildcard is refused", () => {
		const stored = rrsetRow({ name: "sub.example.com.", type: TYPE.NS, records: ["ns2.example.com."] });
		const err = refusalOf(() => validateRrsetWrite({ op: "update", fields: { name: "*.example.com." } }, stored, by(), store([stored])));
		expect(err.code).toBe(ZoneErrorCode.BAD_WILDCARD);
		expect(toAnswer(err).field).toBe("type");
	});
});

describe("a record stored before the rule (row 3)", () => {
	it("can still be deleted", () => {
		const old = oldWildcardNs();
		expect(validateRrsetWrite({ op: "delete" }, old, by(), store([old]))).toBeUndefined();
	});

	it("saving another record at the name is refused with a message that names the stored NS records, and their view", () => {
		const a = { op: "create", fields: { zone: "example.com.", name: "*.example.com.", type: TYPE.A, view: null, records: ["10.0.10.7"], source: "manual" } };
		for (const [view, named] of [[null, 'the NS records at "*.example.com." can\'t be used'], ["lan", 'the NS records at "*.example.com." (view "lan") can\'t be used']]) {
			const err = refusalOf(() => validateRrsetWrite(a, null, by(), store([{ ...oldWildcardNs(), view }])));
			expect(err.message).toContain(named);
			expect(toAnswer(err).field).toBe("type");
		}
	});

	it("can be changed into something allowed: another type, or a normal name", () => {
		const old = oldWildcardNs();
		const asA = validateRrsetWrite({ op: "update", fields: { type: TYPE.A, records: ["10.0.10.9"] } }, old, by(), store([old]));
		expect(asA.fields.type).toBe(TYPE.A);
		const renamed = validateRrsetWrite({ op: "update", fields: { name: "sub.example.com." } }, old, by(), store([old]));
		expect(renamed.fields.name).toBe("sub.example.com.");
	});

	it("is set aside by the compile pass while it is there, and the zone compiles with and without it", async () => {
		const zones = [{ id: "z1", rowVersion: 1, ...ZONE, disabled: false }];
		const rrsets = [
			rrsetRow({ id: "ns", name: "example.com.", type: TYPE.NS, records: ["ns1.example.com."] }),
			rrsetRow({ id: "ns1", name: "ns1.example.com.", records: ["10.0.10.1"] })
		];
		const query = async (type) => (type === "zone" ? zones : rrsets).map((r) => ({ ...r }));
		const apply = async (mutation) => {
			const row = zones.find((z) => z.id === mutation.id);
			if (row && mutation.fields) Object.assign(row, mutation.fields);
			return { status: "applied", record: null };
		};
		const snapshots = new Map();
		const run = () => compileAll({ query, apply, options: { now: NOW }, snapshots, log: () => {} });
		expect((await run())[0]).toMatchObject({ zone: "example.com.", ok: true });
		const good = snapshots.get("example.com.");
		expect(good).toBeDefined();

		rrsets.push(oldWildcardNs());
		expect((await run())[0]).toMatchObject({ zone: "example.com.", ok: true, aside: 1 });
		expect(snapshots.get("example.com.").aside).toEqual([expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD })]);

		rrsets.pop();
		expect((await run())[0]).toMatchObject({ zone: "example.com.", ok: true });
	});
});

describe("the zone check reports it (row 4)", () => {
	it("names the code, owner and type of the same refusal the compiler raises", () => {
		const out = checkZone(ZONE, [apexNs(), rr("*.example.com.", TYPE.NS, [{ target: "ns2.example.com." }], { view: "lan" })]);
		expect(out.ok).toBe(false);
		expect(out.errors).toEqual([expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD, owner: "*.example.com.", type: TYPE.NS })]);
	});
});

describe("the file import refuses it (row 5)", () => {
	it("is IMPORT_REFUSED with the rule, and the record's owner, type and line", async () => {
		const text = [
			"$ORIGIN w.example.com.",
			"$TTL 300",
			"@ SOA ns1.w.example.com. hostmaster.w.example.com. 1 7200 900 1209600 300",
			"@ NS ns1.w.example.com.",
			"ns1 A 10.0.10.1",
			"* NS ns2.w.example.com."
		].join("\n") + "\n";
		const applied = [];
		const deps = { zoneOf: async () => null, rrsetsOf: async () => [], apply: async (m) => (applied.push(m), { status: "applied", record: null }) };
		let err = null;
		try {
			await importZoneFile(text, {}, deps);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(ZoneError);
		expect(err.code).toBe(ZoneErrorCode.IMPORT_REFUSED);
		expect(err.rule).toBe(ZoneErrorCode.BAD_WILDCARD);
		expect(err.owner).toBe("*.w.example.com.");
		expect(err.type).toBe(TYPE.NS);
		expect(err.line).toBe(6);
		expect(applied).toEqual([]);
	});
});

describe("what stays allowed (row 6)", () => {
	const allowed = [
		["an NS at a normal subdomain", "sub.example.com.", TYPE.NS, ["ns2.example.com."]],
		["an NS at the apex", "example.com.", TYPE.NS, ["ns2.example.com."]],
		["a wildcard A", "*.example.com.", TYPE.A, ["10.0.10.7"]],
		["a wildcard CNAME", "*.example.com.", TYPE.CNAME, ["gw.example.com."]],
		["a wildcard MX", "*.example.com.", TYPE.MX, ["10 mail.example.com."]],
		["a wildcard TXT", "*.example.com.", TYPE.TXT, ['"v=spf1 -all"']],
		["an NS at a normal name whose target has a `*` label", "sub.example.com.", TYPE.NS, ["*.ns.example.com."]]
	];
	for (const [label, name, type, records] of allowed) {
		it(`accepts ${label}`, () => {
			const out = validateRrsetWrite({ op: "create", fields: { zone: "example.com.", name, type, records } }, null, by(), store([]));
			expect(out.fields.name).toBe(name);
			expect(out.fields.type).toBe(type);
		});
	}
});

describe("view.resolve plans (row 7)", () => {
	const zoneU = { id: "z1", key: "u.example.", name: "u.example.", kind: "primary", rowVersion: 1, defaultTtl: 3600, soa: { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 } };
	const row = (over) => ({ zone: "u.example.", view: null, ttl: null, comment: null, source: "manual", rowVersion: 1, ...over });
	const apex = row({ id: "n1", name: "u.example.", type: TYPE.NS, records: ["ns1.u.example."] });
	const www = row({ id: "m1", name: "www.u.example.", type: TYPE.A, view: "lan", records: ["10.0.10.1"] });
	const oldWild = row({ id: "old", name: "*.u.example.", type: TYPE.NS, records: ["ns1.u.example."] });

	it("moving or dropping other records is unaffected by an old wildcard NS elsewhere in the zone, as for any refused record at another name", () => {
		const moved = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, zones: [zoneU], rrsets: [apex, oldWild, www] });
		expect(moved.zones[0].refusals).toEqual([]);
		const dropped = buildPlan({ view: "lan", resolutions: { "u.example.": { drop: true } }, zones: [zoneU], rrsets: [apex, oldWild, www] });
		expect(dropped.zones[0].refusals).toEqual([]);
	});

	it("moving the old wildcard NS itself is refused in the plan with its owner, as any other refused record is", () => {
		const taggedWild = { ...oldWild, view: "lan" };
		const plan = buildPlan({ view: "lan", resolutions: { "u.example.": { replace: "lan2" } }, zones: [zoneU], rrsets: [apex, taggedWild, www] });
		expect(plan.zones[0].refusals).toEqual([expect.objectContaining({ code: ZoneErrorCode.BAD_WILDCARD, owner: "*.u.example." })]);
	});
});
