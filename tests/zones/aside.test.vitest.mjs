/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/aside.test.vitest.mjs
 *	@Date: 2026-12-23T21:57:51-08:00 (1798091871)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T21:57:51-08:00 (1798091871)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77 in the compiler: with `aside: true` a refused record is set aside, its name is marked, and
 * the rest of the zone compiles. Over the real wire, and what a client gets is asked of the server's own index and
 * `answer`. The row numbers are the design's (section 10).
 */

// The REAL wire, captured before anything else evaluates (see tests/helpers/real-wire.mjs).
import { wire } from "../helpers/real-wire.mjs";

import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { compileZone } from "../../src/lib/compiler.mjs";
import { safeText } from "../../src/lib/aside-state.mjs";
import { setWire } from "../../src/lib/codec.mjs";
import { exportSnapshot } from "../../src/lib/export.mjs";
import { parseZoneFile } from "../../src/lib/reader.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";

const req = createRequire(import.meta.url);
const serverDir = path.dirname(req.resolve("@cldmv/digby-ext-server/package.json"));
const server = (file) => import(pathToFileURL(path.join(serverDir, file)).href);
const { buildIndex } = await server("src/lib/engine/intake.mjs");
const { answer } = await server("src/lib/engine/answer.mjs");
const { address } = await server("src/lib/engine/zone.mjs");
const { client, outside, options, lines } = await server("tests/helpers/s3-zones.mjs");
const { container } = await server("tests/helpers/snapshots.mjs");

const A = 1;
const NS = 2;
const CNAME = 5;
const SOA_TYPE = 6;
const TXT = 16;
const DS = 43;
const SVCB = 64;
const OK = 0;
const SERVFAIL = 2;
const NXDOMAIN = 3;
const REFUSED = 5;

const Z = "example.com.";
const WWW = "www.example.com.";
const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ZONE = { name: Z, kind: "primary", soa: SOA, defaultTtl: 3600 };
const NOW = new Date(Date.UTC(2026, 11, 22));
const RANGES = ["10.0.10.0/24"];
/** Addresses: two that count as private here, two that don't. */
const PRIVATE = "10.0.10.5";
const PRIVATE_2 = "10.0.10.6";
const PUBLIC = "203.0.113.9";
const PUBLIC_2 = "198.51.100.7";
/** What makes a row refused here: a ttl below nothing. */
const BAD = { ttl: -1 };

let made = 0;
/** One stored rrset row, records as the stored strings. */
const rr = (name, type, records, over = {}) => ({ id: `r${String(++made).padStart(4, "0")}`, zone: Z, name, type, view: null, ttl: 300, records, comment: null, source: "manual", ...over });
const apexNs = (over = {}) => rr(Z, NS, ["ns1.example.com."], over);
const www = (value = PUBLIC, over = {}) => rr(WWW, A, [value], over);
const compile = (rows, { zone = ZONE, previous = null, aside = true } = {}) => compileZone(zone, rows, previous, { now: NOW, privateRanges: RANGES, ...(aside ? { aside: true } : {}) });
const indexOf = (snaps) => buildIndex(container({ zones: snaps }));
/** What a client gets from these snapshots. */
function ask(snaps, name, type = A, who = client()) {
	const result = answer({ zones: indexOf([snaps].flat()) }, who, { name, type, class: 1 }, options({ recurse: false }));
	return { rcode: result.rcode, answers: lines(result.answers), authorities: lines(result.authorities), additionals: lines(result.additionals) };
}
const rcode = (snap, name, type, who) => ask(snap, name, type, who).rcode;
/** The addresses of an A answer. */
const got = (snap, name, who) => ask(snap, name, A, who).answers.map((line) => line.split(" ").at(-1));
const codes = (snap) => (snap.aside ?? []).map((entry) => entry.code);
const lan = () => client();
const guest = () => outside();

/** A zone with records at the usual names, and one bad row. */
const withBad = (bad, ...good) => compile([apexNs(), ...good, bad]);

describe("what a client gets (section 4)", () => {
	const other = () => rr("other.example.com.", A, [PUBLIC]);
	const txt = () => rr(WWW, TXT, ['"text"'], BAD);

	it("row 1: any bad record leaves another name answered", () => {
		const snap = withBad(txt(), other());
		expect(got(snap, "other.example.com.")).toEqual([PUBLIC]);
	});

	it("row 1: a bad TXT at www answers an error for its type", () => {
		expect(rcode(withBad(txt(), www()), WWW, TXT)).toBe(SERVFAIL);
	});

	it("row 1: a bad TXT at www leaves the A there", () => {
		expect(got(withBad(txt(), www()), WWW)).toEqual([PUBLIC]);
	});

	it("row 1: a bad TXT at www leaves a type that was never stored as NODATA", () => {
		const out = ask(withBad(txt(), www()), WWW, 15);
		expect([out.rcode, out.answers]).toEqual([OK, []]);
	});

	it("row 1: a bad CNAME at www answers an error for any type", () => {
		const snap = withBad(rr(WWW, CNAME, ["other.example.com."], BAD), other());
		expect([rcode(snap, WWW, A), rcode(snap, WWW, TXT)]).toEqual([SERVFAIL, SERVFAIL]);
	});

	it("row 1: a bad A at db leaves a name below it non-existent", () => {
		const snap = withBad(rr("db.example.com.", A, [PUBLIC], BAD), www());
		expect(rcode(snap, "x.db.example.com.", A)).toBe(NXDOMAIN);
	});

	const wildBad = () => rr("*.example.com.", TXT, ['"text"'], BAD);
	const wildGood = () => rr("*.example.com.", A, [PUBLIC]);

	it("row 1: a bad TXT at a wildcard answers an error for a name it covers", () => {
		expect(rcode(withBad(wildBad(), wildGood()), "foo.example.com.", TXT)).toBe(SERVFAIL);
	});

	it("row 1: a bad TXT at a wildcard leaves the wildcard's A", () => {
		expect(got(withBad(wildBad(), wildGood()), "foo.example.com.")).toEqual([PUBLIC]);
	});

	it("row 1: a bad NS at a wildcard answers an error for a name that is not stored", () => {
		expect(rcode(withBad(rr("*.example.com.", NS, ["ns1.example.com."])), "missing.example.com.", A)).toBe(SERVFAIL);
	});

	it("row 1: a bad NS at sub answers an error at and below it", () => {
		const snap = withBad(rr("sub.example.com.", NS, ["ns1.example.com."], BAD));
		expect([rcode(snap, "sub.example.com.", A), rcode(snap, "x.sub.example.com.", A)]).toEqual([SERVFAIL, SERVFAIL]);
	});

	const cut = () => rr("sub.example.com.", NS, ["ns1.sub.example.com."]);
	const ds = () => rr("sub.example.com.", DS, ["60485 5 1 2BB183AF5F22588179A53B0A98631FAD1A292118"], BAD);

	it("row 1: a bad DS at sub answers an error for the DS question", () => {
		expect(rcode(withBad(ds(), cut()), "sub.example.com.", DS)).toBe(SERVFAIL);
	});

	it("row 1: a bad DS at sub leaves the referral below", () => {
		const out = ask(withBad(ds(), cut()), "x.sub.example.com.", A);
		expect([out.rcode, out.authorities.some((line) => line.includes(" NS "))]).toEqual([OK, true]);
	});

	it("row 1: a bad address of a delegation's only name server leaves the referral without it", () => {
		const out = ask(withBad(rr("ns1.sub.example.com.", A, ["10.0.10.53"], BAD), cut()), "x.sub.example.com.", A);
		expect([out.rcode, out.authorities.some((line) => line.includes(" NS ")), out.additionals]).toEqual([OK, true, []]);
	});

	it("row 1: the zone's own NS set aside answers an error for that question", () => {
		expect(rcode(compile([apexNs(BAD), www()]), Z, NS)).toBe(SERVFAIL);
	});

	it("row 1: the zone's own NS set aside leaves everything else", () => {
		expect(got(compile([apexNs(BAD), www()]), WWW)).toEqual([PUBLIC]);
	});
});

describe("records that clash, and what must not come out (section 5)", () => {
	it("row 2.1: a bad record tagged lan closes the type in lan, the untagged one does not come out there", () => {
		const snap = withBad(www(PRIVATE, { view: "lan", ...BAD }), www(PUBLIC));
		expect(rcode(snap, WWW, A, lan())).toBe(SERVFAIL);
		expect(got(snap, WWW, guest())).toEqual([PUBLIC]);
	});

	it("row 2.2: a bad public record tagged guest does not give out the untagged private one", () => {
		const snap = withBad(www(PUBLIC_2, { view: "guest", ...BAD }), www(PRIVATE), rr("open.example.com.", A, [PUBLIC]));
		const out = ask(snap, WWW, A, guest());
		expect([out.rcode, out.answers]).toEqual([SERVFAIL, []]);
		expect(got(snap, WWW, lan())).toEqual([PRIVATE]);
	});

	it("row 2.3: the variant is made when the bad record was the only one tagged lan", () => {
		const snap = withBad(www(PRIVATE, { view: "lan", ...BAD }), www(PUBLIC));
		expect(Object.keys(snap.variants).sort()).toEqual(["all", "lan"]);
		expect(rcode(snap, WWW, A, lan())).toBe(SERVFAIL);
	});

	it("row 2.4: a bad CNAME tagged lan leaves the untagged records hidden in lan", () => {
		const snap = withBad(rr(WWW, CNAME, ["other.example.com."], { view: "lan", ...BAD }), www(PUBLIC));
		expect(rcode(snap, WWW, A, lan())).toBe(SERVFAIL);
		expect(got(snap, WWW, guest())).toEqual([PUBLIC]);
	});

	it("row 2.5: a bad manual record does not bring the sourced one out", () => {
		const snap = withBad(www(PUBLIC, BAD), www(PUBLIC_2, { source: "machines" }));
		const out = ask(snap, WWW, A);
		expect([out.rcode, out.answers]).toEqual([SERVFAIL, []]);
	});

	it("row 2.6: one bad row of two sourced ones closes the whole type", () => {
		const snap = withBad(www(PUBLIC, { source: "acme", ...BAD }), www(PUBLIC_2, { source: "machines" }));
		const out = ask(snap, WWW, A);
		expect([out.rcode, out.answers]).toEqual([SERVFAIL, []]);
	});

	it("row 2.7: a CNAME beside a private A goes aside, the A is answered in the LAN and an error outside", () => {
		const snap = compile([apexNs(), rr("open.example.com.", A, [PUBLIC]), www(PRIVATE), rr(WWW, CNAME, ["open.example.com."])]);
		expect(codes(snap)).toEqual([ZoneErrorCode.CNAME_COEXISTENCE]);
		expect(got(snap, WWW, lan())).toEqual([PRIVATE]);
		expect(rcode(snap, WWW, TXT, lan())).toBe(SERVFAIL);
		const out = ask(snap, WWW, A, guest());
		expect([out.rcode, out.answers]).toEqual([SERVFAIL, []]);
	});

	it("row 2.8: a name with only a bad record is not answered from a wildcard", () => {
		const snap = withBad(rr(WWW, TXT, ['"text"'], BAD), rr("*.example.com.", TXT, ['"wild"']), rr("*.example.com.", A, [PUBLIC]));
		expect(rcode(snap, WWW, TXT)).toBe(SERVFAIL);
		expect(got(snap, WWW)).toEqual([]);
		expect(rcode(snap, WWW, A)).toBe(OK);
		expect(ask(snap, "other.example.com.", TXT).answers).toHaveLength(1);
	});

	it("row 2.9: a bad NS ends the walk, glue below is not answered", () => {
		const snap = withBad(rr("sub.example.com.", NS, ["ns1.sub.example.com."], BAD), rr("ns1.sub.example.com.", A, [PUBLIC]));
		const out = ask(snap, "ns1.sub.example.com.", A);
		expect([out.rcode, out.answers]).toEqual([SERVFAIL, []]);
	});

	it("row 2.10: a bad NS with nothing below answers an error for the subdomain", () => {
		expect(rcode(withBad(rr("sub.example.com.", NS, ["ns1.example.com."], BAD)), "x.sub.example.com.", A)).toBe(SERVFAIL);
	});

	it("row 2.11: the only public address set aside keeps the zone visible", () => {
		const snap = withBad(rr("web.example.com.", A, [PUBLIC], BAD), rr("lan.example.com.", A, [PRIVATE]));
		expect([snap.visibility.effective, snap.visibility.reason]).toEqual(["all", "AUTO_HAS_PUBLIC"]);
		expect(rcode(snap, "web.example.com.", A, guest())).toBe(SERVFAIL);
		expect(rcode(snap, "lan.example.com.", A, guest())).toBe(NXDOMAIN);
	});

	it("row 2.12: the only private address set aside keeps the zone hidden", () => {
		const snap = withBad(rr("a.example.com.", A, [PRIVATE], BAD), rr("t.example.com.", TXT, ['"text"']));
		expect([snap.visibility.effective, snap.visibility.reason]).toEqual(["private", "AUTO_ALL_PRIVATE"]);
		expect(rcode(snap, "t.example.com.", TXT, guest())).toBe(REFUSED);
		expect(rcode(snap, "a.example.com.", A, lan())).toBe(SERVFAIL);
	});

	it("row 2.13: a bad private A in a visible zone is not told outside", () => {
		const snap = withBad(rr("a.example.com.", A, [PRIVATE], BAD), rr("web.example.com.", A, [PUBLIC]));
		expect(rcode(snap, "a.example.com.", A, guest())).toBe(NXDOMAIN);
		expect(rcode(snap, "a.example.com.", A, lan())).toBe(SERVFAIL);
	});

	it("row 2.14: an address that can't be read, with no public one known, holds the zone outside", () => {
		const snap = withBad(rr("db.example.com.", A, ["not-an-address"]), rr("lan.example.com.", A, [PRIVATE]));
		expect([snap.held, snap.visibility.effective, snap.visibility.reason]).toEqual(["outside", "all", "AUTO_UNKNOWN"]);
		expect(got(snap, "lan.example.com.", lan())).toEqual([PRIVATE]);
		expect(rcode(snap, "lan.example.com.", A, guest())).toBe(SERVFAIL);
	});

	it("row 2.15: a name server whose address is set aside is not looked for outside", () => {
		const snap = withBad(rr("ns1.example.com.", A, ["10.0.10.53"], BAD), www());
		expect(address(indexOf([snap]), lan(), "ns1.example.com.", null)).toEqual({ addresses: [] });
	});

	it("row 2.16: a DS question at a zone of ours whose parent has the NS set aside answers an error", () => {
		const parent = withBad(rr("sub.example.com.", NS, ["ns1.example.com."], BAD));
		const childName = "sub.example.com.";
		const child = compileZone(
			{ ...ZONE, name: childName },
			[rr(childName, NS, ["ns1.example.com."], { zone: childName }), rr("h.sub.example.com.", A, [PUBLIC], { zone: childName })],
			null,
			{ now: NOW, privateRanges: RANGES, aside: true }
		);
		expect(rcode([parent, child], childName, DS)).toBe(SERVFAIL);
	});

	it("row 2.17: a tag such as Lan hides the untagged record in Lan and in lan", () => {
		const snap = withBad(www(PRIVATE, { view: "Lan" }), www(PUBLIC));
		expect(codes(snap)).toEqual([ZoneErrorCode.BAD_VIEW]);
		expect(Object.keys(snap.variants).sort()).toEqual(["Lan", "all", "lan"]);
		expect(rcode(snap, WWW, A, lan())).toBe(SERVFAIL);
		expect(rcode(snap, WWW, A, client({ view: "Lan" }))).toBe(SERVFAIL);
		expect(got(snap, WWW, guest())).toEqual([PUBLIC]);
	});

	it("row 2.18: a tag that can't be a variant counts as untagged", () => {
		for (const view of ["all", "ALL", "", "__proto__", 7]) {
			const snap = withBad(www(PUBLIC_2, { view }), www(PUBLIC));
			expect(Object.keys(snap.variants), `view ${String(view)}`).toEqual(["all"]);
			expect([rcode(snap, WWW, A, lan()), rcode(snap, WWW, A, guest())], `view ${String(view)}`).toEqual([SERVFAIL, SERVFAIL]);
		}
	});

	it("row 2.19: a type that can't be read closes the types that are not stored", () => {
		const snap = withBad(rr(WWW, "x", [PUBLIC]), www(PUBLIC));
		expect(codes(snap)).toEqual([ZoneErrorCode.BAD_RECORD]);
		expect(rcode(snap, WWW, TXT)).toBe(SERVFAIL);
		expect(got(snap, WWW)).toEqual([PUBLIC]);
	});

	it("row 2.20: the addresses that count are those left after the override, closed or not", () => {
		const db = "db.example.com.";
		const hidden = compile([apexNs(), rr(db, A, [PRIVATE]), rr(db, A, [PUBLIC_2], { source: "machines", ...BAD }), rr("lan.example.com.", A, [PRIVATE_2])]);
		expect(hidden.visibility.effective).toBe("private");
		expect(got(hidden, db, lan())).toEqual([PRIVATE]);
		expect(hidden.aside.map((entry) => entry.where)).toEqual([[]]);
		const web = "web.example.com.";
		const closed = compile([apexNs(), rr(web, A, [PUBLIC_2], { source: "transfer" }), rr(web, A, ["10.0.10.9"], { source: "acme", ...BAD })]);
		expect(closed.visibility.effective).toBe("all");
	});

	it("row 2.21: a name server below the delegation it serves, its address set aside, has no address", () => {
		const snap = withBad(rr("ns1.sub.example.com.", A, ["10.0.10.53"], BAD), rr("sub.example.com.", NS, ["ns1.sub.example.com."]));
		const from = { kind: "delegation", zone: "sub.example.com." };
		expect(address(indexOf([snap]), lan(), "ns1.sub.example.com.", from)).toEqual({ addresses: [] });
	});

	it("row 2.22: a row outside the zone that holds the only public address holds the zone outside", () => {
		const snap = compile([apexNs(), rr("lan.example.com.", A, [PRIVATE]), rr("host.example.net.", A, [PUBLIC_2])]);
		expect(codes(snap)).toEqual([ZoneErrorCode.BAD_OWNER]);
		expect([snap.held, snap.visibility.reason]).toEqual(["outside", "AUTO_UNKNOWN"]);
		expect(snap.aside[0].where).toEqual([]);
	});

	it("row 3: a set-aside address still decides the visibility, and the answers outside follow", () => {
		const onlyPublic = withBad(rr("web.example.com.", A, [PUBLIC], BAD), rr("lan.example.com.", A, [PRIVATE]), rr("t.example.com.", TXT, ['"text"']));
		expect([onlyPublic.visibility.effective, rcode(onlyPublic, "t.example.com.", TXT, guest())]).toEqual(["all", OK]);
		const onlyPrivate = withBad(rr("a.example.com.", A, [PRIVATE], BAD), rr("t.example.com.", TXT, ['"text"']));
		expect([onlyPrivate.visibility.effective, rcode(onlyPrivate, "t.example.com.", TXT, guest())]).toEqual(["private", REFUSED]);
	});

	const unreadable = [
		["an A", () => rr("db.example.com.", A, ["not-an-address"])],
		["an SVCB", () => rr("db.example.com.", SVCB, ["garbage"])],
		["a type", () => rr("db.example.com.", "x", [PRIVATE])]
	];
	for (const [label, row] of unreadable) {
		it(`row 4: ${label} that can't be read holds an enabled zone outside and keeps a disabled one private`, () => {
			const rows = [apexNs(), rr("lan.example.com.", A, [PRIVATE]), row()];
			const on = compile(rows);
			expect([on.held, on.visibility.effective, on.visibility.reason]).toEqual(["outside", "all", "AUTO_UNKNOWN"]);
			expect([rcode(on, "lan.example.com.", A, lan()), rcode(on, "lan.example.com.", A, guest())]).toEqual([OK, SERVFAIL]);
			const off = compile(rows, { zone: { ...ZONE, disabled: true } });
			expect([off.held, off.visibility.effective, off.visibility.reason]).toEqual([undefined, "private", "AUTO_UNKNOWN"]);
			expect(rcode(off, "lan.example.com.", A, guest())).toBe(REFUSED);
		});
	}
});

describe("which refusals set a record aside, and which stay the zone's (section 6)", () => {
	const records = [
		[ZoneErrorCode.BAD_OWNER, () => [rr("host.example.net.", A, [PRIVATE])]],
		[ZoneErrorCode.BAD_WILDCARD, () => [rr("a.*.example.com.", A, [PRIVATE])]],
		[ZoneErrorCode.BAD_VIEW, () => [rr(WWW, A, [PRIVATE], { view: "all" })]],
		[ZoneErrorCode.BAD_TTL, () => [www(PRIVATE, BAD)]],
		[ZoneErrorCode.BAD_SOURCE, () => [www(PRIVATE, { source: "nobody" })]],
		[ZoneErrorCode.BAD_RECORD, () => [rr(WWW, A, ["nonsense"])]],
		[ZoneErrorCode.CNAME_AT_APEX, () => [rr(Z, CNAME, ["other.example.com."])]],
		[ZoneErrorCode.CNAME_COEXISTENCE, () => [www(PRIVATE), rr(WWW, CNAME, ["other.example.com."])]]
	];

	it("row 5: every code of a record sets that record aside", () => {
		const seen = records.map(([code, rows]) => [code, codes(compile([apexNs(), ...rows()]))]);
		expect(seen).toEqual(records.map(([code]) => [code, [code]]));
		const two = compile([apexNs(), rr(WWW, CNAME, ["a.example.com."]), rr(WWW, CNAME, ["b.example.com."])]);
		expect(codes(two)).toEqual([ZoneErrorCode.CNAME_MULTIPLE, ZoneErrorCode.CNAME_MULTIPLE]);
	});

	it("row 5: two bad rows give two entries", () => {
		const snap = compile([apexNs(), www(PRIVATE, BAD), rr("x.example.com.", A, [PRIVATE], { source: "nobody" })]);
		expect(codes(snap)).toEqual([ZoneErrorCode.BAD_TTL, ZoneErrorCode.BAD_SOURCE]);
	});

	it("row 6: every code of the zone is still thrown with aside", () => {
		const attempt = (zone, rows) => {
			try {
				compile(rows, { zone });
			} catch (err) {
				expect(err).toBeInstanceOf(ZoneError);
				return err.code;
			}
			return "compiled";
		};
		const cases = [
			[ZoneErrorCode.BAD_ZONE, { ...ZONE, kind: "nope" }, [apexNs()]],
			[ZoneErrorCode.BAD_SERIAL_POLICY, { ...ZONE, serialPolicy: "nope" }, [apexNs()]],
			[ZoneErrorCode.BAD_VIEW, { name: Z, kind: "forward", forward: { to: ["10.0.10.1"], views: ["all"] } }, []],
			[ZoneErrorCode.APEX_SOA_REQUIRED, { ...ZONE, soa: null }, [apexNs()]],
			[ZoneErrorCode.NOT_TRANSFERRED, { name: Z, kind: "secondary", secondary: { primaries: ["10.0.10.1"] } }, []],
			[ZoneErrorCode.APEX_NS_REQUIRED, ZONE, [www()]],
			[ZoneErrorCode.APEX_NS_TAGGED_ONLY, ZONE, [apexNs({ view: "lan" })]],
			[ZoneErrorCode.KIND_HAS_NO_DATA, { name: Z, kind: "forward", forward: { to: ["10.0.10.1"], views: ["*"] } }, [www()]]
		];
		expect(cases.map(([code, zone, rows]) => [code, attempt(zone, rows)])).toEqual(cases.map(([code]) => [code, code]));
	});

	/** The real surface with its rdata parse replaced; put back after `run`. */
	const withParse = (parse, run) => {
		setWire({
			constants: wire.constants,
			errors: wire.errors,
			record: wire.record,
			domain: wire.domain,
			ttl: wire.ttl,
			type: wire.type,
			class: wire.class,
			address: wire.address,
			rdata: { parse, format: wire.rdata.format, encode: wire.rdata.encode, decode: wire.rdata.decode }
		});
		try {
			return run();
		} finally {
			setWire(wire);
		}
	};
	const thrownBy = (error) =>
		withParse(
			// Only the name server row: the private ranges and the addresses are read by the same function.
			(type, text) => {
				if (type === NS) throw error;
				return wire.rdata.parse(type, text);
			},
			() => {
				try {
					return { compiled: codes(compile([apexNs(), www()])) };
				} catch (err) {
					return { thrown: err === error };
				}
			}
		);

	it("row 7: a wire that isn't ready is a fault of the zone", () => {
		expect(thrownBy(new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "the wire isn't up"))).toEqual({ thrown: true });
	});

	it("row 7: a TypeError from the wire is a fault of the zone", () => {
		expect(thrownBy(new TypeError("a bug in the wire"))).toEqual({ thrown: true });
	});
});

/** A small seeded generator, so a failing order can be run again. */
function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const shuffled = (rows, random) => {
	const out = [...rows];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		[out[i], out[j]] = [out[j], out[i]];
	}
	return out;
};

describe("the same rows give the same snapshot, whatever their order", () => {
	const mixed = () => [
		apexNs(),
		www(PUBLIC),
		rr("ns1.example.com.", A, [PRIVATE]),
		rr("t.example.com.", TXT, ['"text"'], BAD),
		rr("z.example.com.", A, [PRIVATE], { source: "nobody" }),
		rr("x.example.com.", CNAME, ["a.example.com."]),
		rr("x.example.com.", CNAME, ["b.example.com."]),
		rr("y.example.com.", CNAME, ["a.example.com."]),
		rr("y.example.com.", A, [PRIVATE_2])
	];

	it("row 8: 200 orders of the same rows give one snapshot", () => {
		const rows = mixed();
		const first = compile(rows);
		const random = mulberry32(0x77);
		const orders = new Set();
		for (let i = 0; i < 200; i++) {
			const order = shuffled(rows, random);
			orders.add(order.map((row) => row.id).join());
			expect(compile(order), `order ${i}: ${order.map((row) => row.id).join()}`).toEqual(first);
		}
		expect(orders.size, "different orders").toBeGreaterThan(150);
	});

	it("row 9: after a restart, with the rows read in another order, the snapshot and serial are the same", () => {
		const rows = [apexNs(), rr("b.example.com.", TXT, ['"text"'], BAD), rr("a.example.com.", TXT, ['"text"'], BAD)];
		const first = compile(rows);
		const again = compile([...rows].reverse(), { previous: { serial: first.serial, fingerprint: first.fingerprint } });
		expect([again.serial, again.fingerprint]).toEqual([first.serial, first.fingerprint]);
		expect(again).toEqual(first);
	});

	it("row 10: the serial goes up on setting a record aside and on repair, not on a second pass", () => {
		const base = [apexNs(), www()];
		const bad = rr("x.example.com.", TXT, ['"text"'], BAD);
		const s1 = compile(base);
		const s2 = compile([...base, bad], { previous: s1 });
		const s3 = compile([...base, bad], { previous: s2 });
		const s4 = compile([...base, { ...bad, ttl: 300 }], { previous: s3 });
		expect([s2.serial > s1.serial, s3.serial === s2.serial, s4.serial > s3.serial]).toEqual([true, true, true]);
	});

	it("row 11: a zone without a bad record compiles as it does without aside", () => {
		const rows = [apexNs(), www(), rr("lan.example.com.", A, [PRIVATE]), rr("a.b.example.com.", TXT, ['"text"'])];
		const without = compile(rows, { aside: false });
		const withIt = compile(rows);
		expect(withIt.fingerprint).toBe(without.fingerprint);
		expect(withIt).toEqual(without);
	});
});

describe("the list and the mark", () => {
	it("row 19: a bad row of type SOA is listed and the zone's SOA is answered", () => {
		const snap = compile([apexNs(), rr(Z, SOA_TYPE, ["x"], BAD)]);
		expect(snap.aside.map((entry) => [entry.code, entry.where])).toEqual([[ZoneErrorCode.BAD_TTL, []]]);
		const out = ask(snap, Z, SOA_TYPE);
		expect([out.rcode, out.answers.map((line) => line.split(" ")[2])]).toEqual([OK, ["SOA"]]);
	});

	it("row 21: the export says what it leaves out, and reads back", () => {
		const snap = withBad(rr("t.example.com.", TXT, ['"text"'], BAD), www());
		const text = exportSnapshot(snap);
		expect(text).toContain("; set aside: t.example.com. TXT: BAD_TTL");
		expect(parseZoneFile(text).rrsets.map((row) => row.name)).toEqual([Z, WWW]);
	});

	it("row 23: a set-aside row and a hidden one count as they would, seen from outside at the other names", () => {
		const db = "db.example.com.";
		const hidden = compile([apexNs(), rr(db, A, [PRIVATE]), rr(db, A, [PUBLIC_2], { source: "machines", ...BAD }), rr("ns1.example.com.", A, ["10.0.10.1"]), www(PRIVATE_2)]);
		expect(rcode(hidden, WWW, A, guest())).toBe(REFUSED);
		const web = "web.example.com.";
		const closed = compile([apexNs(), rr(web, A, [PUBLIC_2], { source: "transfer" }), rr(web, A, ["10.0.10.9"], { source: "acme", ...BAD }), rr("ns1.example.com.", A, ["10.0.10.1"])]);
		expect([rcode(closed, Z, NS, guest()), rcode(closed, "ns1.example.com.", A, guest()), rcode(closed, web, A, guest())]).toEqual([OK, NXDOMAIN, SERVFAIL]);
	});

	it("row 26: a tag such as Lan closes lan, and a good record tagged lan is still served", () => {
		const web = "web.example.com.";
		const alias = "alias.example.com.";
		const snap = compile([
			apexNs(),
			www(PUBLIC),
			www(PRIVATE, { view: "Lan" }),
			rr(web, A, [PUBLIC_2]),
			rr(web, A, [PRIVATE], { view: "Lan" }),
			rr(web, A, [PRIVATE_2], { view: "lan" }),
			rr(alias, A, [PRIVATE], { view: "Lan" }),
			rr(alias, CNAME, ["www.example.com."], { view: "lan" })
		]);
		expect(rcode(snap, WWW, A, lan())).toBe(SERVFAIL);
		expect(got(snap, web, lan())).toEqual([PRIVATE_2]);
		expect(ask(snap, alias, CNAME, lan()).answers.map((line) => line.split(" ").at(-1))).toEqual(["www.example.com."]);
	});

	it("row 26: Lan as the only tag still makes the lan variant", () => {
		const snap = compile([apexNs(), www(PUBLIC), www(PRIVATE, { view: "Lan" })]);
		expect(Object.keys(snap.variants).sort()).toEqual(["Lan", "all", "lan"]);
		expect(rcode(snap, WWW, A, lan())).toBe(SERVFAIL);
	});

	it("row 27: a row with two faults has the same code in every order, and the list is sorted by id", () => {
		const rows = [apexNs(), rr(Z, CNAME, ["other.example.com."], { id: "b", ...BAD }), www(PRIVATE, { id: "c", ...BAD }), rr("x.example.com.", A, [PRIVATE], { id: "a", source: "nobody" })];
		for (const order of [rows, [...rows].reverse()]) {
			expect(compile(order).aside.map((entry) => [entry.id, entry.code])).toEqual([
				["a", ZoneErrorCode.BAD_SOURCE],
				["b", ZoneErrorCode.BAD_TTL],
				["c", ZoneErrorCode.BAD_TTL]
			]);
		}
	});

	it("row 28: the names above a deep closed name exist", () => {
		const snap = withBad(rr("a.b.c.example.com.", TXT, ['"text"'], BAD), www());
		const out = ask(snap, "b.c.example.com.", A);
		expect([out.rcode, out.answers]).toEqual([OK, []]);
	});

	it("row 29: an unreadable name, an NS row included, is listed and the zone compiles", () => {
		const rows = [apexNs(), rr("a..example.com.", NS, ["ns1.example.com."]), rr("b..example.com.", A, [PRIVATE]), www()];
		expect(() => compile(rows)).not.toThrow();
		const snap = compile(rows);
		expect(codes(snap)).toEqual([ZoneErrorCode.BAD_OWNER, ZoneErrorCode.BAD_OWNER]);
		expect(got(snap, WWW)).toEqual([PUBLIC]);
	});

	it("row 32: a disabled zone lists its bad rows", () => {
		const snap = compile([apexNs(), www(PRIVATE, BAD)], { zone: { ...ZONE, disabled: true } });
		expect([snap.disabled, codes(snap)]).toEqual([true, [ZoneErrorCode.BAD_TTL]]);
	});

	it("row 33: a private address of a row outside the zone keeps it private", () => {
		const snap = compile([apexNs(), rr("t.example.com.", TXT, ['"text"']), rr("host.example.net.", A, [PRIVATE])]);
		expect([snap.visibility.effective, snap.visibility.reason, snap.held]).toEqual(["private", "AUTO_ALL_PRIVATE", undefined]);
	});

	it("row 34: a public address that only a row outside the zone holds holds the zone outside", () => {
		const snap = compile([apexNs(), rr("lan.example.com.", A, [PRIVATE]), rr("host.example.net.", A, [PUBLIC_2])]);
		expect([snap.visibility.effective, snap.visibility.reason, snap.held]).toEqual(["all", "AUTO_UNKNOWN", "outside"]);
	});

	it("row 47: a stored value is made safe to show", () => {
		expect(safeText(5)).toBe("5");
		expect(safeText({ a: 1 })).toBe('{"a":1}');
		expect(safeText(null)).toBe("null");
		expect(safeText(10n)).toBe("");
		expect(safeText("a\u202eb\n")).toBe("a\\u{202e}b\\u{a}");
		expect(safeText("\\u{41}")).toBe("\\\\u{41}");
		expect(safeText("é".repeat(5000), 300)).toBe(`${"\\u{e9}".repeat(300)}... (cut)`);
	});

	it("row 48: a name with a line break writes no record into the export", () => {
		const snap = withBad(rr("bad..name.\nevil 300 A 10.0.10.66 ;", A, [PRIVATE]), www());
		expect(parseZoneFile(exportSnapshot(snap)).rrsets.map((row) => row.name)).toEqual([Z, WWW]);
	});

	const shared = () => [apexNs(), www(PUBLIC_2, { source: "machines" }), www(PUBLIC, { source: "acme", ...BAD })];

	it("row 49: a good record of a closed type is listed once beside, and in the export", () => {
		const snap = compile(shared());
		expect(snap.aside).toHaveLength(1);
		expect(snap.aside[0].beside?.map((row) => [row.source, row.where])).toEqual([["machines", ["all"]]]);
		expect(exportSnapshot(snap)).toContain("; not exported: www.example.com. A\n");
	});

	it("row 50: the export of lan names only what concerns lan", () => {
		const snap = compile([apexNs(), rr("l.example.com.", A, [PRIVATE], { view: "lan", ...BAD }), rr("g.example.com.", A, [PRIVATE], { view: "guest", ...BAD })]);
		const comments = exportSnapshot(snap, { view: "lan" })
			.split("\n")
			.filter((line) => line.startsWith(";"));
		expect(comments).toEqual(["; set aside: l.example.com. A: BAD_TTL"]);
	});
});
