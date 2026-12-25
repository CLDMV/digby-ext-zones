/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/off.test.vitest.mjs
 *	@Date: 2026-12-25T12:30:13-08:00 (1798230613)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T12:30:13-08:00 (1798230613)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#13, digby#66: the warning before a zone is switched off, over stored rows and the real codec.
 * The composed rows (the two leaves over a real store) are in tests/compose-off.test.vitest.mjs.
 */

import { wire as realWire } from "../helpers/real-wire.mjs";

import { afterEach, describe, expect, it } from "vitest";
import { setWire } from "../../src/lib/codec.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

const LIB = new URL("../../src/lib/off.mjs", import.meta.url).href;
const LEAF = new URL("../../src/api/zones/off/preview.mjs", import.meta.url).href;
const load = (href) => import(/* @vite-ignore */ href);

const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 300 };
const A = 1;
const NS = 2;
const RANGES = ["10.0.0.0/8"];

const zone = (name, over = {}) => ({ name, key: foldKey(name), kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, ...over });
const forward = (name, to = ["203.0.113.53"], over = {}) => zone(name, { kind: "forward", soa: undefined, defaultTtl: undefined, forward: { to, views: ["*"] }, ...over });
const rr = (of, name, type, records, over = {}) => ({ zone: foldKey(of), name, type, view: null, ttl: null, records, comment: null, source: "manual", ...over });
const ns = (of, name, over) => rr(of, name, NS, ["ns1.example.net."], over);

/** The warning for `name`, switched off, among the other stored zones; `rows` are all the stored rrsets. */
async function warn(name, { zones = [], rows = [], over = {}, target = zone(name, { disabled: true, ...over }) } = {}) {
	const { offWarningOf } = await load(LIB);
	const rrsetsOf = async (key) => rows.filter((row) => row.zone === key);
	return offWarningOf(target, await rrsetsOf(target.key), RANGES, { zones: async () => [...zones, target], rrsetsOf });
}

const tail = (time) => `Devices keep the addresses they already have, for up to ${time}. After you switch the zone on again, they can take about a minute to notice.`;
const WHILE = "Devices keep the addresses they already have for a while. After you switch the zone on again, they can take about a minute to notice.";
const ROOT = "Names that aren't in one of your other zones are then looked up on the internet, also names that only exist at home. Names under home.arpa and the names of private addresses stay inside.";
const hosted = (from) => `Digby then answers these names from ${from}. What isn't there doesn't exist for your devices.`;
const LOCAL =
	"Names under home.arpa and the names of private addresses are never looked up on the internet. Until you switch the zone on again, your devices are told that they don't exist. Any other names in this zone, for example those of public addresses, are then looked up elsewhere, usually on the internet.";
const delegated = (from) =>
	`${from[0].toUpperCase()}${from.slice(1)} hands these names, or some of them, to other name servers, and Digby then asks those. If they are on the internet, names that only exist at home leave your network that way. If they are Digby itself, nobody answers these names until you switch the zone on again.`;
const others = (from) => `All others are answered from ${from}.`;
const forwarded = (servers) => `These names are then sent to ${servers}. If those are on the internet, names that only exist at home leave your network that way.`;
const privately = (name) => `These names are then looked up on the internet. Names that only exist at home, like nas.${name}, leave your network that way, and your devices are usually told that they don't exist.`;
const PUBLIC =
	"Your devices then get what the internet says about these names, for example the public website. Names you only entered here are looked up there too, and usually don't exist for your devices.";
const message = (...parts) => parts.join(" ");

const EXAMPLE = "your zone example.com";
const home = (name) => rr(name, name, A, ["10.0.10.1"]);

afterEach(() => setWire(realWire));

describe("the reason and its text", () => {
	it("row 1: the root zone", async () => {
		const out = await warn(".", { zones: [zone("com.")] });
		expect(out, "R1: the root").toEqual({ code: "ZONE_SWITCHED_OFF", reason: "ROOT", above: null, seconds: 3600, message: message(ROOT, tail("1 hour")) });
	});

	it("row 2: answered from the zone above, whatever it delegates at its own name", async () => {
		const out = await warn("lan.example.com.", { zones: [zone("example.com.")], rows: [ns("example.com.", "example.com.")] });
		expect(out, "R2: hosted").toEqual({ code: "ZONE_SWITCHED_OFF", reason: "HOSTED", above: "example.com.", seconds: 3600, message: message(hosted(EXAMPLE), tail("1 hour")) });
	});

	it("row 3: the closest zone above counts, whatever order the zones are read in", async () => {
		const com = forward("com.");
		const near = zone("example.com.", { kind: "secondary" });
		for (const zones of [[com, near], [near, com]]) {
			const out = await warn("lan.example.com.", { zones });
			expect([out.reason, out.above], "R3: closest").toEqual(["HOSTED", "example.com."]);
		}
	});

	it("row 4: a switched-off zone above is passed over", async () => {
		const off = zone("example.com.", { disabled: true });
		const further = await warn("lan.example.com.", { zones: [off, zone("com.")] });
		expect([further.reason, further.above], "R4: further up").toEqual(["HOSTED", "com."]);
		const none = await warn("lan.example.com.", { zones: [off] });
		expect([none.reason, none.above], "R4: none").toEqual(["PUBLIC", null]);
	});

	it("row 5: a name that only ends in the same letters is not below", async () => {
		const out = await warn("notexample.com.", { zones: [zone("example.com.")] });
		expect([out.reason, out.above], "R5: letters").toEqual(["PUBLIC", null]);
	});

	it("row 6: an escaped dot is part of its label", async () => {
		const out = await warn("a\\.example.com.", { zones: [zone("example.com.")] });
		expect([out.reason, out.above], "R6: escaped dot").toEqual(["PUBLIC", null]);
	});
});

describe("what the zone above delegates", () => {
	const delegatedBy = async (name, rows) => {
		const out = await warn(name, { zones: [zone("example.com.")], rows });
		return { reason: out.reason, above: out.above, message: out.message };
	};
	const whole = { reason: "DELEGATED", above: "example.com.", message: message(delegated(EXAMPLE), tail("1 hour")) };
	const part = { reason: "DELEGATED", above: "example.com.", message: message(delegated(EXAMPLE), others(EXAMPLE), tail("1 hour")) };

	it("row 7: NS at the zone's name", async () => {
		expect(await delegatedBy("lan.example.com.", [ns("example.com.", "LAN.example.com.")]), "R7: at").toEqual(whole);
	});

	it("row 8: NS at a name between", async () => {
		expect(await delegatedBy("a.lan.example.com.", [ns("example.com.", "lan.example.com.")]), "R8: between").toEqual(whole);
	});

	it("row 9: NS below the zone's name, so the others are answered from the zone above", async () => {
		expect(await delegatedBy("lan.example.com.", [ns("example.com.", "sub.lan.example.com.")]), "R9: below").toEqual(part);
	});

	it("row 10: NS in one view only", async () => {
		expect(await delegatedBy("lan.example.com.", [ns("example.com.", "lan.example.com.", { view: "guest" })]), "R10: a view").toEqual(whole);
	});

	it("row 11: NS beside the zone, and other types below it, delegate nothing here", async () => {
		const rows = [ns("example.com.", "xlan.example.com."), ns("example.com.", "sub.other.example.com."), rr("example.com.", "sub.lan.example.com.", A, ["10.0.10.2"])];
		// A stored name that can't be read is served nowhere.
		rows.push(ns("example.com.", "lan..example.com."));
		expect((await delegatedBy("lan.example.com.", rows)).reason, "R11: beside").toBe("HOSTED");
	});

	it("row 12: NS at the name and below it says nothing of others, in either order", async () => {
		const at = ns("example.com.", "lan.example.com.");
		const under = ns("example.com.", "sub.lan.example.com.");
		for (const rows of [[at, under], [under, at]]) expect(await delegatedBy("lan.example.com.", rows), "R12: both").toEqual(whole);
	});

	it("row 13: the root zone above is called so", async () => {
		const zones = [zone(".")];
		const from = "your root zone";
		const plain = await warn("lan.example.com.", { zones });
		expect([plain.above, plain.message], "R13: hosted").toEqual([".", message(hosted(from), tail("1 hour"))]);
		const whole = await warn("lan.example.com.", { zones, rows: [ns(".", "com.")] });
		expect(whole.message, "R13: delegated").toBe(message(delegated(from), tail("1 hour")));
		const below = await warn("example.com.", { zones, rows: [ns(".", "lan.example.com.")] });
		expect(below.message, "R13: below").toBe(message(delegated(from), others(from), tail("1 hour")));
	});
});

describe("names under arpa, and forwarding above", () => {
	const local = { code: "ZONE_SWITCHED_OFF", reason: "LOCAL", above: null, seconds: 3600, message: message(LOCAL, tail("1 hour")) };

	it("row 14: home.arpa and the reverse zones, also with a forward zone above", async () => {
		for (const name of ["home.arpa.", "10.in-addr.arpa.", "in-addr.arpa.", "arpa."]) expect(await warn(name), `R14: ${name}`).toEqual(local);
		expect(await warn("lan.home.arpa.", { zones: [forward("home.arpa.")] }), "R14: forward above").toEqual(local);
	});

	it("row 15: a zone under arpa that the zone above answers is HOSTED", async () => {
		const out = await warn("lan.home.arpa.", { zones: [zone("home.arpa.")] });
		expect([out.reason, out.above], "R15: hosted first").toEqual(["HOSTED", "home.arpa."]);
	});

	it("row 16: a zone under arpa that the zone above delegates is LOCAL", async () => {
		const out = await warn("lan.home.arpa.", { zones: [zone("home.arpa.")], rows: [ns("home.arpa.", "lan.home.arpa.")] });
		expect(out, "R16: local first").toEqual(local);
	});

	it("row 17: a forward or stub zone above", async () => {
		const stub = zone("example.com.", { kind: "stub", soa: undefined, secondary: { primaries: ["10.0.10.53"], views: ["*"] } });
		for (const above of [forward("example.com."), stub]) {
			const out = await warn("lan.example.com.", { zones: [above], rows: [ns("example.com.", "lan.example.com.")] });
			expect(out, `R17: ${above.kind}`).toEqual({ code: "ZONE_SWITCHED_OFF", reason: "FORWARD", above: "example.com.", seconds: 3600, message: message(forwarded("the servers of your zone example.com"), tail("1 hour")) });
		}
	});

	it("row 18: a forward zone for everything above", async () => {
		const out = await warn("lan.example.com.", { zones: [forward(".")] });
		expect([out.reason, out.above, out.message], "R18: all other names").toEqual(["FORWARD", ".", message(forwarded("the servers you chose for all other names"), tail("1 hour"))]);
	});
});

describe("private or not", () => {
	it("row 19: a private zone, by its addresses or locked", async () => {
		const byAddresses = await warn("lan.example.com.", { rows: [home("lan.example.com.")] });
		expect(byAddresses, "R19: addresses").toEqual({ code: "ZONE_SWITCHED_OFF", reason: "PRIVATE", above: null, seconds: 3600, message: message(privately("lan.example.com"), tail("1 hour")) });
		const locked = await warn("lan.example.com.", { over: { visibility: "private" } });
		expect(locked.reason, "R19: locked").toBe("PRIVATE");
	});

	it("row 20: a zone with a public address, or with none", async () => {
		const open = await warn("example.com.", { rows: [rr("example.com.", "www.example.com.", A, ["203.0.113.9"])] });
		expect(open, "R20: public").toEqual({ code: "ZONE_SWITCHED_OFF", reason: "PUBLIC", above: null, seconds: 3600, message: message(PUBLIC, tail("1 hour")) });
		expect((await warn("example.com.")).reason, "R20: none").toBe("PUBLIC");
	});

	it("row 21: a zone the compiler refuses counts as private", async () => {
		// Its one address can't be read either, so nobody can say it is public.
		const rows = [rr("example.com.", "www.example.com.", A, ["not-an-address"]), ns("example.com.", "*.example.com.")];
		expect((await warn("example.com.", { rows })).reason, "R21: refused").toBe("PRIVATE");
	});
});

describe("how long devices keep what they have", () => {
	const kept = async (options) => {
		const out = await warn("example.com.", options);
		return [out.seconds, out.message.slice(out.message.indexOf("Devices keep"))];
	};
	const www = (ttl) => rr("example.com.", "www.example.com.", A, ["203.0.113.9"], { ttl });

	it("row 22: the longest record", async () => {
		expect(await kept({ rows: [www(60), www(7200), www(300)] }), "R22: a record").toEqual([7200, tail("2 hours")]);
	});

	it("row 23: the zone's own time, or the default one", async () => {
		expect(await kept({ rows: [www(60)], over: { defaultTtl: 600 } }), "R23: the zone's").toEqual([600, tail("10 minutes")]);
		expect(await kept({ rows: [www(null)], over: { defaultTtl: null } }), "R23: the default").toEqual([3600, tail("1 hour")]);
	});

	it("row 24: a time that isn't a whole number is passed over", async () => {
		expect(await kept({ rows: [www(9999.5), www("99999"), www(-1)] }), "R24: passed over").toEqual([3600, tail("1 hour")]);
	});

	it("row 25: a forward or stub zone's times aren't ours", async () => {
		const stub = zone("example.com.", { kind: "stub", soa: undefined, secondary: { primaries: ["10.0.10.53"], views: ["*"] }, disabled: true });
		for (const target of [forward("example.com.", ["203.0.113.53"], { disabled: true }), stub]) {
			expect(await kept({ target }), `R25: ${target.kind}`).toEqual([null, WHILE]);
		}
	});

	it("row 26: the largest unit that fits, rounded up", async () => {
		const times = [[0, "0 seconds"], [1, "1 second"], [59, "59 seconds"], [60, "1 minute"], [61, "2 minutes"], [300, "5 minutes"], [3600, "1 hour"], [5400, "2 hours"], [86400, "1 day"], [90000, "2 days"]];
		for (const [seconds, text] of times) expect(await kept({ over: { defaultTtl: seconds } }), `R26: ${seconds}`).toEqual([seconds, tail(text)]);
	});
});

describe("before the wire is there", () => {
	it("row 27: the leaf fails with the fault and makes no warning up", async () => {
		const { default: preview } = await load(LEAF);
		const fault = new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "the wire is not up");
		const down = () => {
			throw fault;
		};
		setWire({ ...realWire, domain: { ...realWire.domain, parse: down } });
		await expect(preview({ zone: "example.com." }), "R27: the fault").rejects.toBe(fault);
	});
});
