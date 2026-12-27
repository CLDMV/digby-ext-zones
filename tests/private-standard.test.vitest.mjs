/**
 * @fileoverview What is private, and what makes a zone visible (CLDMV/digby#103), on the real wire codec: the standard private
 * ranges count whatever the app's list looks like, the list only adds, and only an address a person, a key or a zone transfer
 * brought opens a zone. Rows about the whole host are in `compose-private-standard*.test.vitest.mjs`.
 */

// The REAL wire, captured into the seam before anything else evaluates.
import "./helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { compileZone, visibilityOf } from "../src/lib/compiler.mjs";
import { TYPE } from "../src/lib/codec.mjs";
import { isPrivate, parsePrivateRanges, recordBytes } from "../src/lib/private.mjs";

const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const Z = "example.com.";

/** Whether the address written as `text` is private under the list `ranges` (undefined: no list at all). */
function privately(text, ranges) {
	return isPrivate(parsePrivateRanges(ranges).table, recordBytes(text.includes(":") ? TYPE.AAAA : TYPE.A, text));
}

/** The answers for several addresses at once, so a failure shows every one of them. */
const each = (ranges, ...texts) => Object.fromEntries(texts.map((text) => [text, privately(text, ranges)]));

/** An rrset value of the zone. */
function rr(name, type, records, over = {}) {
	return { zone: Z, name, type, view: over.view ?? null, ttl: null, records, comment: null, source: over.source ?? "manual" };
}
const a = (name, address, over) => rr(name, TYPE.A, [{ address }], over);
const device = (view) => ({ source: "machines", view });
const NS = rr(Z, TYPE.NS, [{ target: "ns1.example.net." }]);

/** Compile the zone with no list unless `ranges` says one. */
function compile(rrsets, over = {}, ranges = []) {
	const zone = { name: Z, kind: "primary", soa: SOA, serialPolicy: "date", defaultTtl: 3600, disabled: false, ...over };
	return compileZone(zone, [NS, ...rrsets], null, { now: 0, privateRanges: ranges });
}
const visibility = (rrsets, over) => {
	const { effective, reason, detail } = compile(rrsets, over).visibility;
	return { effective, reason, detail };
};

const visible = (owner) => ({ effective: "all", reason: "AUTO_HAS_PUBLIC", detail: `first public address at "${owner}" (A)` });
const devices = (count) => ({ effective: "private", reason: "AUTO_ALL_PRIVATE", detail: `all ${count} address records are private or belong to devices` });

describe("which addresses are private (CLDMV/digby#103)", () => {
	it("row 1: with no list, a mapped home address is private and a mapped public one is not", () => {
		expect(each(undefined, "::ffff:10.0.10.5", "::ffff:203.0.113.9"), "R1: mapped, no list").toEqual({ "::ffff:10.0.10.5": true, "::ffff:203.0.113.9": false });
	});

	it("row 1a: a listed IPv4 range holds the address inside a mapped one", () => {
		expect(each(["203.0.113.0/24"], "::ffff:203.0.113.9", "::ffff:198.51.100.9"), "R1a: mapped, listed").toEqual({
			"::ffff:203.0.113.9": true,
			"::ffff:198.51.100.9": false
		});
	});

	it("row 1b: a list of ::/0 still holds a mapped address", () => {
		expect(privately("::ffff:203.0.113.9", ["::/0"]), "R1b: ::/0 holds mapped").toBe(true);
	});

	it("row 1c: a mapped range of /96 or longer is the IPv4 range, a shorter one stays an IPv6 range", () => {
		expect(each(["::ffff:203.0.113.0/120"], "203.0.113.9", "198.51.100.9"), "R1c: mapped range").toEqual({ "203.0.113.9": true, "198.51.100.9": false });
		expect(privately("203.0.113.9", ["::ffff:203.0.113.0/95"]), "R1c: a /95 is IPv6").toBe(false);
	});

	it("row 2: translated and tunnelled addresses are judged by the IPv4 address inside, also against the list", () => {
		const texts = ["64:ff9b::a00:a05", "2002:a00:a05::1", "64:ff9b::cb00:7109", "2002:cb00:7109::1"];
		expect(each(undefined, ...texts), "R2: no list").toEqual(Object.fromEntries(texts.map((text, i) => [text, i < 2])));
		expect(each(["203.0.113.0/24"], ...texts), "R2: listed").toEqual(Object.fromEntries(texts.map((text) => [text, true])));
	});

	it("row 2a: an address of the local translation prefix is private", () => {
		expect(privately("64:ff9b:1::1", undefined), "R2a: 64:ff9b:1::/48").toBe(true);
	});

	const carried = () =>
		compile([
			a("www.example.com.", "203.0.113.9"),
			rr("sub.example.com.", TYPE.NS, [{ target: "ns.sub.example.com." }]),
			rr("ns.sub.example.com.", TYPE.AAAA, [{ address: "::ffff:10.0.10.5" }]),
			rr("svc.example.com.", TYPE.HTTPS, [{ priority: 1, target: "www.example.com.", params: [{ key: 6, value: ["64:ff9b::a00:a05"] }] }])
		]);

	it("row 2b: a mapped home address as glue is not in the stripped copy", () => {
		const snap = carried();
		expect(snap.variants.all.nodes["ns.sub.example.com."].rrsets[TYPE.AAAA].records.length, "R2b: the served glue").toBe(1);
		expect(snap.stripped, "R2b: a stripped copy is made for the glue").not.toBeNull();
		expect(snap.stripped.all.nodes["ns.sub.example.com."]?.rrsets[TYPE.AAAA] ?? null, "R2b: glue stripped").toBeNull();
	});

	it("row 2b: a translated home address as an HTTPS hint is not in the stripped copy", () => {
		const snap = carried();
		expect(snap.stripped, "R2b: a stripped copy is made for the hint").not.toBeNull();
		expect(snap.stripped.all.nodes["svc.example.com."].rrsets[TYPE.HTTPS].records[0].params, "R2b: hint stripped").toEqual([]);
	});

	it("row 4b: a list past the limit adds its first 256 entries, and the standard ranges still count", () => {
		const list = [...Array.from({ length: 256 }, (_, i) => `198.51.100.${i}/32`), "203.0.113.9/32"];
		expect(each(list, "10.0.10.5", "198.51.100.0", "203.0.113.9"), "R4b: past the limit").toEqual({ "10.0.10.5": true, "198.51.100.0": true, "203.0.113.9": false });
		expect(
			parsePrivateRanges(list).warnings.map(({ code, reason }) => ({ code, reason })),
			"R4b: one warning"
		).toEqual([{ code: "BAD_PRIVATE_RANGE", reason: "LIMIT" }]);
	});

	it("row 5: an entry that can't be read is left out, the rest of the list and the standard ranges count", () => {
		expect(each(["203.0.113.0/24", "10.0.0.0/33"], "203.0.113.9", "10.0.10.5", "198.51.100.9"), "R5: bad entry").toEqual({
			"203.0.113.9": true,
			"10.0.10.5": true,
			"198.51.100.9": false
		});
	});
});

describe("a device never makes a zone visible (CLDMV/digby#103)", () => {
	const home = a("home.example.com.", "10.0.10.5");
	const box = (over) => rr("box.example.com.", TYPE.AAAA, [{ address: "2001:db8:1::31" }], over);

	it("row 8: a device's public address leaves a home zone private, the same address entered by hand opens it", () => {
		expect(visibility([home, box(device("lan"))]), "R8: from a device").toEqual(devices(2));
		expect(visibility([home, box({ view: "lan" })]), "R8: by hand").toEqual({
			effective: "all",
			reason: "AUTO_HAS_PUBLIC",
			detail: 'first public address at "box.example.com." (AAAA)'
		});
	});

	it("row 8a: a zone whose only addresses are devices' is private, beside an alias entered by hand", () => {
		const rows = [a("one.example.com.", "10.0.10.5", device()), a("two.example.com.", "203.0.113.9", device()), rr("alias.example.com.", 5, [{ target: "one.example.com." }])];
		expect(visibility(rows), "R8a: devices only").toEqual(devices(2));
	});

	it("row 8h: an only public address from acme leaves the zone private", () => {
		expect(visibility([a("www.example.com.", "203.0.113.9", { source: "acme" })]), "R8h: acme").toEqual(devices(1));
	});

	it("row 8b: a public address entered by hand or transferred opens the zone beside a device", () => {
		expect(visibility([a("www.example.com.", "203.0.113.9"), a("box.example.com.", "10.0.10.31", device())]), "R8b: by hand").toEqual(visible("www.example.com."));
		const secondary = { kind: "secondary", secondary: { primaries: ["10.0.10.53"] } };
		expect(visibility([a("www.example.com.", "203.0.113.9", { source: "transfer" })], secondary), "R8b: transferred").toEqual(visible("www.example.com."));
	});

	it("row 8c: the same public address from a device in one view and by hand in another opens the zone", () => {
		const rows = [a("www.example.com.", "203.0.113.9", device("lan")), a("www.example.com.", "203.0.113.9", { view: "tailnet" })];
		expect(visibility(rows), "R8c: two sources").toEqual(visible("www.example.com."));
	});

	it("row 8i: transferred and device records at one name count each by their own source, in either order", () => {
		const orders = (transferred, own) => {
			const rows = [a("www.example.com.", transferred, { source: "transfer" }), a("www.example.com.", own, device())];
			return [rows, [...rows].reverse()];
		};
		const closed = orders("10.0.10.5", "203.0.113.9");
		const open = orders("203.0.113.9", "10.0.10.5");
		const twice = (value) => [value, value];
		expect(closed.map((rows) => visibility(rows)), "R8i: the device's is public").toEqual(twice(devices(2)));
		expect(open.map((rows) => visibility(rows)), "R8i: the transferred one is public").toEqual(twice(visible("www.example.com.")));
		expect(closed.map((rows) => visibility(rows, { disabled: true })), "R8i: switched off").toEqual(twice(devices(2)));
		const zone = { name: Z, kind: "primary", soa: SOA, defaultTtl: 3600 };
		expect(closed.map((rows) => visibilityOf(zone, [NS, ...rows], []).effective), "R8i: as a save looks at it").toEqual(twice("private"));
		expect(Object.keys(compile(closed[0]).variants.all), "R8i: nothing new in the snapshot").toEqual(["nodes"]);
	});

	it("row 8j: a device's address that can't be read doesn't hold a zone whose other address is private", () => {
		const unreadable = (over) => rr("db.example.com.", TYPE.A, ["not-an-address"], over);
		const pass = (...rows) => compileZone({ name: Z, kind: "primary", soa: SOA, defaultTtl: 3600 }, [NS, ...rows], null, { now: 0, privateRanges: [], aside: true });
		const said = (snap) => [snap.visibility.effective, snap.visibility.reason, snap.held ?? null];
		const held = ["all", "AUTO_UNKNOWN", "outside"];
		expect(said(pass(home, unreadable(device()))), "R8j: from a device").toEqual(["private", "AUTO_ALL_PRIVATE", null]);
		expect(said(pass(home, unreadable())), "R8j: by hand").toEqual(held);
		expect(said(pass(unreadable(device()))), "R8j: no other address").toEqual(held);
		expect(pass(a("www.example.com.", "203.0.113.9"), unreadable(device())).stripped, "R8j: a copy for outside is made").not.toBeNull();
	});
});
