/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/push-marks.test.vitest.mjs
 *	@Date: 2026-12-23T00:00:00-08:00 (1798012800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T00:00:00-08:00 (1798012800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The failed and older marks, the container and the name form (CLDMV/digby#13, section 4.6, rows 9.11-9.13,
 * 9.15, 9.16, 9.18-9.21, 9.29, 9.39-9.41 and the clauses R13-R15). The real compile pass runs over an in-memory store on
 * the real codec, into the lib state; every container it makes goes through the server's own `buildIndex`, so a shape the
 * real server would refuse fails here.
 */

import "../helpers/real-wire.mjs";

import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { compileAll, enqueue } from "../../src/lib/compile-run.mjs";
import { compileZone, foldKey } from "../../src/lib/compiler.mjs";
import { TYPE, formatName, parseName } from "../../src/lib/codec.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";
import { buildContainer } from "../../src/lib/push.mjs";
import { clearSnapshots, complete, failures, older, snapshotNames } from "../../src/lib/state.mjs";

const req = createRequire(import.meta.url);
const { buildIndex } = await import(
	pathToFileURL(path.join(path.dirname(req.resolve("@cldmv/digby-ext-server/package.json")), "src", "lib", "engine", "intake.mjs")).href
);

const T1 = new Date(Date.UTC(2026, 11, 1));
const T2 = new Date(Date.UTC(2026, 11, 2));
const RANGES = ["10.0.10.0/24"];
const soa = (name) => ({
	mname: `ns1.${name}`,
	rname: `host.${name}`,
	serial: 5,
	refresh: 7200,
	retry: 900,
	expire: 1209600,
	minimum: 3600
});
const primary = (id, name, over = {}) => ({
	id,
	rowVersion: 1,
	name,
	kind: "primary",
	soa: soa(name),
	defaultTtl: 3600,
	disabled: false,
	...over
});
const forward = (id, name, over = {}) => ({
	id,
	rowVersion: 1,
	name,
	kind: "forward",
	forward: { to: ["10.0.10.53"], views: ["lan"] },
	disabled: false,
	...over
});
const rr = (id, zone, name, type, records, over = {}) => ({
	id,
	rowVersion: 1,
	zone,
	name,
	type,
	view: null,
	ttl: null,
	records,
	comment: null,
	source: "manual",
	...over
});
const ns = (id, zone) => rr(id, zone, zone, TYPE.NS, [{ target: `ns1.${zone}` }]);
const a = (id, zone, host, address) => rr(id, zone, `${host}.${zone}`, TYPE.A, [{ address }]);
/** A record whose owner lies outside its zone: refused whether the zone is enabled or not. */
const bad = (id, zone) => rr(id, zone, "elsewhere.example.invalid.", TYPE.A, [{ address: "10.0.10.9" }]);

/** An in-memory store; `broken` holds the ids of records whose write throws, `holdId` the id whose write waits for `gate`. */
function store({ zones = [], rrsets = [] } = {}) {
	const s = {
		zones,
		rrsets,
		broken: new Set(),
		ranges: RANGES,
		query: async (type) => (type === "zone" ? s.zones : s.rrsets).map((row) => ({ ...row })),
		apply: async (mutation) => {
			if (s.holdId === mutation.id) {
				s.reached?.();
				await s.gate;
			}
			if (s.broken.has(mutation.id)) throw new Error("the store is down");
			const row = s.zones.find((z) => z.id === mutation.id);
			if (row && mutation.fields) Object.assign(row, mutation.fields);
			return { status: "applied", record: null };
		}
	};
	return s;
}
const pass = (s, extra = {}) =>
	compileAll({ query: s.query, apply: s.apply, options: { now: T1 }, log: () => {}, readSetting: async () => s.ranges, ...extra });
const full = (s, extra) => pass(s, extra);

/** What the next push would carry, after the real server has accepted it. */
function pushed() {
	const container = buildContainer({ activation: "a", version: 1 });
	buildIndex(container);
	return {
		zones: Object.keys(container.zones),
		failed: container.failed.map((e) => e.zone),
		disabled: container.disabled.map((e) => e.zone),
		older: container.older,
		container
	};
}

beforeEach(() => clearSnapshots());

describe("a pass that finishes, and one that doesn't (rows 9.11, 9.14)", () => {
	it("9.11 a first full pass that rejects doesn't finish; the next one does", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		let first = true;
		const query = async (type) => {
			if (first) {
				first = false;
				throw new Error("the store isn't ready");
			}
			return s.query(type);
		};
		await expect(
			compileAll({ query, apply: s.apply, options: { now: T1 }, log: () => {}, readSetting: async () => RANGES })
		).rejects.toThrow("the store isn't ready");
		expect(complete()).toBe(false);
		await full(s);
		expect(complete()).toBe(true);
	});

	it("9.14 a pass from an earlier activation neither finishes the new one nor touches its marks", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [] });
		let release;
		let begun;
		const gate = new Promise((resolve) => (release = resolve));
		const began = new Promise((resolve) => (begun = resolve));
		const held = pass(s, {
			query: async (type) => {
				begun();
				await gate;
				return s.query(type);
			}
		});
		await began;
		clearSnapshots(); // zones switched off and on: a new epoch
		release();
		await held;
		expect(complete()).toBe(false);
		expect(pushed().failed).toEqual([]);
		await full(s);
		expect(complete()).toBe(true);
		expect(pushed().failed).toEqual(["example.com."]);
	});

	it("9.14 a pass of an earlier activation that compiles a zone writes no snapshot into the new one", async () => {
		const s = store({
			zones: [primary("z1", "example.com.")],
			rrsets: [ns("r1", "example.com."), a("r2", "example.com.", "www", "203.0.113.9")]
		});
		let release;
		let reach;
		s.holdId = "z1";
		s.gate = new Promise((resolve) => (release = resolve));
		const reached = new Promise((resolve) => (reach = resolve));
		s.reached = reach;
		const old = full(s); // asked for in the first activation, held in its serial write
		await reached;
		clearSnapshots(); // zones switched off and on
		release();
		await old;
		expect(snapshotNames()).toEqual([]);
		// the new activation's own full pass has a store error for that zone, with a record changed since: nothing to serve
		s.holdId = null;
		s.rrsets.push(a("r3", "example.com.", "ftp", "203.0.113.10"));
		s.broken.add("z1");
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."] });
	});

	it("9.14 a full pass queued behind another one when zones is switched off and on does not finish the new activation", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		let release;
		const held = new Promise((resolve) => (release = resolve));
		void enqueue(() => held);
		const queued = full(s); // asked for before the switch, still waiting
		clearSnapshots();
		release();
		await queued;
		expect(complete()).toBe(false);
		expect(snapshotNames()).toEqual([]);
	});

	it("a pass that has a zone with a fault still finishes", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		s.broken.add("z1");
		const out = await full(s);
		expect(out[0].fault).toBe(true);
		expect(complete()).toBe(true);
	});
});

describe("a zone that doesn't compile (rows 9.12, 9.13, 9.16, 9.18, 9.19)", () => {
	it("9.12 one that fails at boot is in failed, then, repaired, in zones", async () => {
		const s = store({ zones: [primary("z1", "example.com."), primary("z2", "example.net.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: ["example.net."] });
		s.rrsets.push(ns("r2", "example.net."));
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com.", "example.net."], failed: [] });
	});

	it("9.18 created disabled without an NS record, then enabled: failed, not in zones; then with the NS record: in zones", async () => {
		const s = store({ zones: [primary("z1", "example.com.", { disabled: true })], rrsets: [] });
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], disabled: [] });
		s.zones[0].disabled = false;
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."] });
		s.rrsets.push(ns("r1", "example.com."));
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [] });
	});

	it("9.19 a zone in service is disabled with a bad record: disabled, its old snapshot dropped; enabled, still bad: failed", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		expect(pushed().zones).toEqual(["example.com."]);
		s.rrsets.push(bad("r2", "example.com."));
		s.zones[0].disabled = true;
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: [], disabled: ["example.com."] });
		s.zones[0].disabled = false;
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."], disabled: [] });
	});

	it("9.16 a failed zone that is disabled and still doesn't compile: in disabled, failed empty", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com."), bad("r2", "example.com.")] });
		await full(s);
		expect(pushed().failed).toEqual(["example.com."]);
		s.zones[0].disabled = true;
		await full(s);
		expect(pushed()).toMatchObject({ failed: [], disabled: ["example.com."] });
	});

	it("9.13 a served zone that stops compiling keeps its last snapshot, is named in older from the first failure on, and is cleared by a good compile", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		s.rrsets.length = 0;
		await full(s, { options: { now: T1 } });
		let out = pushed();
		expect(out).toMatchObject({ zones: ["example.com."], failed: [] });
		expect(out.older).toEqual([
			{ zone: "example.com.", since: T1.toISOString(), code: ZoneErrorCode.APEX_NS_REQUIRED, message: expect.any(String), lan: false }
		]);
		await full(s, { options: { now: T2 } });
		out = pushed();
		expect(out.older).toHaveLength(1);
		expect(out.older[0].since).toBe(T1.toISOString());
		s.rrsets.push(ns("r1", "example.com."));
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], older: [] });
	});
});

describe("who still gets an older version (row 9.21)", () => {
	const settings = {
		visibility: (s) => (s.zones[0].visibility = "all"),
		privateAddresses: (s) => (s.zones[0].privateAddresses = "everyone"),
		privateRanges: (s) => (s.ranges = ["203.0.113.0/24"])
	};
	const back = {
		visibility: (s) => delete s.zones[0].visibility,
		privateAddresses: (s) => delete s.zones[0].privateAddresses,
		privateRanges: (s) => (s.ranges = RANGES)
	};
	const served = async () => {
		const s = store({
			zones: [primary("z1", "example.com.")],
			rrsets: [ns("r1", "example.com."), a("r2", "example.com.", "www", "10.0.10.5")]
		});
		await full(s);
		return s;
	};

	for (const key of Object.keys(settings)) {
		it(`a lost NS record, then ${key} changes: LAN only; changed back: everyone again; after a restart: failed`, async () => {
			const s = await served();
			s.rrsets.splice(0, 1);
			await full(s);
			expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], older: [expect.objectContaining({ lan: false })] });
			settings[key](s);
			await full(s);
			expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], older: [expect.objectContaining({ lan: true })] });
			back[key](s);
			await full(s);
			expect(pushed().older).toEqual([expect.objectContaining({ lan: false })]);
			clearSnapshots();
			await full(s);
			expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."], older: [] });
		});

		it(`content the compiler refuses, then ${key} changes: LAN only, and it stays so after changing back, until the zone compiles`, async () => {
			const s = await served();
			s.rrsets.push(bad("r3", "example.com."));
			await full(s);
			expect(pushed().older).toEqual([expect.objectContaining({ lan: false })]);
			settings[key](s);
			await full(s);
			expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], older: [expect.objectContaining({ lan: true })] });
			back[key](s);
			await full(s);
			expect(pushed().older).toEqual([expect.objectContaining({ lan: true })]);
			s.rrsets.pop();
			await full(s);
			expect(pushed()).toMatchObject({ zones: ["example.com."], older: [] });
		});
	}

	it("the last public address and the NS record gone together, private addresses left: LAN only", async () => {
		const s = store({
			zones: [primary("z1", "example.com.")],
			rrsets: [ns("r1", "example.com."), a("r2", "example.com.", "www", "10.0.10.5"), a("r3", "example.com.", "open", "203.0.113.9")]
		});
		await full(s);
		s.rrsets.splice(0, 1);
		s.rrsets.pop();
		await full(s);
		expect(pushed().older).toEqual([expect.objectContaining({ lan: true })]);
	});
});

describe("a bad edit that the zone no longer fits (row 9.29)", () => {
	it("a changed view list marks the zone failed, and changing it back serves the old snapshot again", async () => {
		const s = store({ zones: [forward("z1", "example.net.")] });
		await full(s);
		expect(pushed().zones).toEqual(["example.net."]);
		s.zones[0].forward = { to: [], views: ["lan"] };
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.net."], failed: [], older: [expect.objectContaining({ zone: "example.net." })] });
		s.zones[0].forward = { to: [], views: ["lan", "dmz"] };
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.net."], older: [] });
		s.zones[0].forward = { to: [], views: ["lan"] };
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.net."], failed: [] });
	});

	it("a changed kind marks it failed", async () => {
		const s = store({ zones: [forward("z1", "example.net.")] });
		await full(s);
		s.zones[0] = primary("z1", "example.net.");
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.net."] });
	});

	it("a primary zone that becomes a secondary not transferred yet is failed, although neither kind has a view list", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		expect(pushed().zones).toEqual(["example.com."]);
		s.zones[0] = { ...s.zones[0], kind: "secondary", soa: null, secondary: { primaries: ["10.0.10.53"] } };
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."], older: [] });
	});

	it("a deleted forward zone created again as a primary that doesn't compile is failed, not served", async () => {
		const s = store({ zones: [forward("z1", "example.net.")] });
		await full(s);
		s.zones[0] = primary("z2", "example.net.");
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.net."] });
	});
});

describe("whether a failed or disabled zone is hidden (row 9.20)", () => {
	const hiddenOf = async (zone, rrsets, ranges = RANGES) => {
		const s = store({ zones: [zone], rrsets });
		s.ranges = ranges;
		await full(s);
		const { failed, disabled } = buildContainer({ activation: "a", version: 1 });
		return [...failed, ...disabled].find((e) => e.zone === zone.name)?.hidden;
	};
	const broken = (zone) => [bad("b1", zone)];

	for (const disabled of [false, true]) {
		const kind = disabled ? "disabled" : "failed";
		it(`a ${kind} zone: locked private is hidden, locked all is not, and neither compiles`, async () => {
			expect(await hiddenOf(primary("z1", "example.com.", { disabled, visibility: "private" }), broken("example.com."))).toBe(true);
			expect(await hiddenOf(primary("z1", "example.com.", { disabled, visibility: "all" }), broken("example.com."))).toBe(false);
		});
		it(`a ${kind} zone: privateAddresses everyone is not hidden`, async () => {
			expect(await hiddenOf(primary("z1", "example.com.", { disabled, privateAddresses: "everyone" }), broken("example.com."))).toBe(false);
		});
		it(`a ${kind} zone with broken content and nothing held is ${disabled}`, async () => {
			expect(await hiddenOf(primary("z1", "example.com.", { disabled }), broken("example.com."))).toBe(disabled);
		});
	}

	it("9.20 a failed zone whose own disabled snapshot says private: hidden, with the same id and settings", async () => {
		// 1. stored disabled, with private addresses only: the held snapshot is disabled and says "private".
		const s = store({
			zones: [primary("z1", "example.com.", { disabled: true })],
			rrsets: [ns("r1", "example.com."), a("r2", "example.com.", "www", "10.0.10.5")]
		});
		await full(s);
		// 2. switched on, and in the same window the content is one the compiler refuses.
		s.zones[0].disabled = false;
		s.rrsets.push(bad("r3", "example.com."));
		await full(s);
		// 3. an enabled zone with only a disabled snapshot is failed, and its own snapshot gives the answer.
		expect(buildContainer({ activation: "a", version: 1 }).failed).toEqual([{ zone: "example.com.", hidden: true }]);
	});

	it("9.20 a disabled zone that was in service with a public address, same id: hidden false, which only its snapshot can say", async () => {
		const s = store({
			zones: [primary("z1", "example.com.")],
			rrsets: [ns("r1", "example.com."), a("r2", "example.com.", "www", "203.0.113.9")]
		});
		await full(s);
		s.zones[0].disabled = true;
		s.rrsets.push(bad("r3", "example.com."));
		await full(s);
		expect(buildContainer({ activation: "a", version: 1 }).disabled).toEqual([{ zone: "example.com.", hidden: false }]);
	});

	it("9.20 a zone created again under the same name is not judged by the held snapshot of the one before", async () => {
		const first = primary("z1", "example.com.");
		const s = store({ zones: [first], rrsets: [ns("r1", "example.com."), a("r2", "example.com.", "www", "203.0.113.9")] });
		await full(s);
		s.zones[0] = primary("z9", "example.com.", { disabled: true });
		s.rrsets.push(bad("r3", "example.com."));
		await full(s);
		const out = buildContainer({ activation: "a", version: 1 });
		expect(out.disabled).toEqual([{ zone: "example.com.", hidden: true }]);
	});

	it("a zone that lacks only its NS record is judged by what it holds", async () => {
		expect(await hiddenOf(primary("z1", "example.com."), [a("r1", "example.com.", "www", "10.0.10.5")])).toBe(true);
		expect(await hiddenOf(primary("z1", "example.com."), [a("r1", "example.com.", "www", "203.0.113.9")])).toBe(false);
	});
});

describe("a fault in a zone's turn (rows 9.39, 9.40, clauses R13-R15)", () => {
	it("9.40 two zones at boot, a store error for one: the first push has it in failed; later it is in zones", async () => {
		const s = store({
			zones: [primary("z1", "example.com."), primary("z2", "example.net.")],
			rrsets: [ns("r1", "example.com."), ns("r2", "example.net.")]
		});
		s.broken.add("z2");
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: ["example.net."] });
		s.broken.clear();
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com.", "example.net."], failed: [] });
	});

	it("9.40 the same for a disabled zone: in disabled; and for a zone just created: in failed", async () => {
		const s = store({ zones: [primary("z1", "example.com.", { disabled: true })], rrsets: [] });
		s.broken.add("z1");
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: [], disabled: ["example.com."] });
		s.broken.clear();
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], disabled: [] });
		clearSnapshots();
		const t = store({ zones: [primary("z2", "example.net.")], rrsets: [ns("r2", "example.net.")] });
		await full(t);
		t.zones.push(primary("z3", "example.org."));
		t.rrsets.push(ns("r3", "example.org."));
		t.broken.add("z3");
		await full(t, { zones: ["example.org."] });
		expect(pushed().failed).toEqual(["example.org."]);
	});

	it("R13 a failed zone with a store error in a later full pass keeps its mark", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [] });
		await full(s);
		s.broken.add("z1");
		s.rrsets.push(ns("r1", "example.com."));
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."] });
	});

	it("9.40 a zone in failed, then a recompile with a store error for it: still failed", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [] });
		await full(s);
		s.rrsets.push(ns("r1", "example.com."));
		s.broken.add("z1");
		await full(s);
		expect(pushed().failed).toEqual(["example.com."]);
	});

	it("9.40 a disabled zone is enabled and its pass has a store error: failed", async () => {
		const s = store({ zones: [primary("z1", "example.com.", { disabled: true })], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		expect(pushed().zones).toEqual(["example.com."]);
		s.zones[0].disabled = false;
		s.broken.add("z1");
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."] });
	});

	it("R14 a zone in service that is switched off while the store has an error is in disabled; switched on again during the error, it is served when nothing changed and failed when a record did", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		expect(pushed().zones).toEqual(["example.com."]);
		s.zones[0].disabled = true;
		s.broken.add("z1");
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: [], disabled: ["example.com."], older: [] });
		expect(snapshotNames()).toEqual([]); // the enabled snapshot is dropped, not only left out
		// The record still carries the serial and fingerprint of this content: no write is needed, so nothing can fail.
		s.zones[0].disabled = false;
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], disabled: [], older: [] });
		expect(pushed().container.zones["example.com."].disabled).toBe(false);
		// Off once more, then on together with a changed record: that needs a write, and the write fails.
		s.zones[0].disabled = true;
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], disabled: ["example.com."] });
		s.zones[0].disabled = false;
		s.rrsets.push(a("r2", "example.com.", "www", "10.0.10.5"));
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.com."], disabled: [] });
	});

	it("R14 a failed zone that is switched off while the store has an error is in disabled", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [] });
		await full(s);
		expect(pushed().failed).toEqual(["example.com."]);
		s.zones[0].disabled = true;
		s.broken.add("z1");
		await full(s);
		expect(pushed()).toMatchObject({ zones: [], failed: [], disabled: ["example.com."] });
	});

	it("R14 the store error lasts several passes and then clears: the zone is in disabled throughout, then compiled as switched off", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		s.zones[0].disabled = true;
		s.broken.add("z1");
		for (let i = 0; i < 3; i++) {
			await full(s);
			expect(pushed()).toMatchObject({ zones: [], disabled: ["example.com."] });
		}
		s.broken.clear();
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], disabled: [] });
		expect(pushed().container.zones["example.com."].disabled).toBe(true);
		s.zones[0].disabled = false; // switched on again after the error
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], disabled: [], older: [] });
		expect(pushed().container.zones["example.com."].disabled).toBe(false);
	});

	it("R14 the admin still gets the warning about the failed write, and the pass reports the fault", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		s.zones[0].disabled = true;
		s.broken.add("z1");
		const lines = [];
		const out = await full(s, { log: (line) => lines.push(line) });
		expect(out).toEqual([expect.objectContaining({ zone: "example.com.", ok: false, fault: true, message: "the store is down" })]);
		expect(
			lines.some((line) => line.includes('operational fault persisting zone "example.com."') && line.includes("the store is down"))
		).toBe(true);
	});

	it("R14 in every other case the marks stay: a zone in service keeps its snapshot through a store error", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		s.rrsets.push(a("r2", "example.com.", "www", "10.0.10.5"));
		s.broken.add("z1");
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [], disabled: [], older: [] });
	});

	it("a pass that rejects after it has read the zone list marks a zone created since: failed, then served by the next good pass", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		s.zones.push(primary("z2", "example.net."));
		s.rrsets.push(ns("r2", "example.net."));
		const find = async () => {
			throw new Error("the keyed read failed");
		};
		await expect(full(s, { zones: ["example.net."], find })).rejects.toThrow("the keyed read failed");
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: ["example.net."] });
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com.", "example.net."], failed: [] });
	});

	it("a full pass whose setting read rejects marks a new enabled zone failed and a new disabled one disabled, and leaves a zone in service alone", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		s.zones.push(primary("z2", "example.net.", { visibility: "private" }), primary("z3", "example.org.", { disabled: true }));
		await expect(full(s, { readSetting: async () => Promise.reject(new Error("settings are down")) })).rejects.toThrow("settings are down");
		const out = pushed();
		expect(out).toMatchObject({ zones: ["example.com."], failed: ["example.net."], disabled: ["example.org."] });
		expect(out.container.failed).toEqual([{ zone: "example.net.", hidden: true }]);
		expect(complete()).toBe(true);
	});

	it("a view list that isn't an array marks the zone failed, not a fault with the old version still served", async () => {
		const s = store({ zones: [forward("z1", "example.net.")] });
		await full(s);
		s.zones[0].forward = { to: ["10.0.10.53"], views: null };
		const out = await full(s);
		expect(out[0].fault).toBeUndefined();
		expect(pushed()).toMatchObject({ zones: [], failed: ["example.net."] });
	});

	it("R15 a deleted zone whose records can't be removed is in no list", async () => {
		const s = store({ zones: [primary("z1", "example.com.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		s.zones.length = 0;
		s.broken.add("r1");
		const out = await full(s);
		expect(out.some((r) => r.fault)).toBe(true);
		expect(pushed()).toMatchObject({ zones: [], failed: [], disabled: [], older: [] });
	});

	it("R15 older is cleared when the zone gets the failed mark, and when it is no longer stored", async () => {
		const s = store({ zones: [forward("z1", "example.net.")] });
		await full(s);
		s.zones[0].forward = { to: [], views: ["lan"] };
		await full(s);
		expect(pushed().older).toHaveLength(1);
		s.zones[0].forward = { to: [], views: ["dmz"] };
		await full(s);
		expect(pushed()).toMatchObject({ failed: ["example.net."], older: [] });
		clearSnapshots();
		const t = store({ zones: [forward("z1", "example.net.")] });
		await full(t);
		t.zones[0].forward = { to: [], views: ["lan"] };
		await full(t);
		t.zones.length = 0;
		await full(t);
		expect(pushed()).toMatchObject({ zones: [], failed: [], older: [] });
		// What the lib keeps, not only what the container shows: an older mark of a zone that is gone must not linger.
		expect([...older().keys(), ...failures().keys()]).toEqual([]);
	});

	it("9.15 a zone that failed at boot is deleted in the same window as a privateRanges change: the full pass clears it", async () => {
		const s = store({ zones: [primary("z1", "example.com."), primary("z2", "example.net.")], rrsets: [ns("r1", "example.com.")] });
		await full(s);
		expect(pushed().failed).toEqual(["example.net."]);
		s.zones.pop();
		s.ranges = ["203.0.113.0/24"];
		await full(s);
		expect(pushed()).toMatchObject({ zones: ["example.com."], failed: [] });
	});

	it("9.15 a filtered pass for a deleted name clears its marks", async () => {
		const s = store({ zones: [primary("z1", "example.net.")], rrsets: [] });
		await full(s);
		s.zones.length = 0;
		await full(s, { zones: ["example.net."] });
		expect(pushed().failed).toEqual([]);
	});

	it("9.39 a zone just refused whose privacy can't be worked out is a fault of that zone: marks as before, the next zone compiled, the pass finished", async () => {
		const s = store({ zones: [primary("z1", "example.com."), primary("z2", "example.net.")], rrsets: [ns("r2", "example.net.")] });
		await full(s);
		const visibility = () => {
			throw new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "the codec isn't ready");
		};
		const out = await full(s, { visibility });
		expect(out.find((r) => r.zone === "example.com.")).toMatchObject({ ok: false, fault: true });
		expect(out.find((r) => r.zone === "example.net.")).toMatchObject({ ok: true });
		expect(complete()).toBe(true);
		expect(pushed()).toMatchObject({ zones: ["example.net."], failed: ["example.com."] });
	});

	it("9.39 the same on a zone with no mark and no snapshot still gets the failed mark, hidden false", async () => {
		const s = store({ zones: [primary("z1", "example.com.", { visibility: "auto" })], rrsets: [] });
		const visibility = () => {
			throw new ZoneError(ZoneErrorCode.WIRE_NOT_READY, "the codec isn't ready");
		};
		const out = await full(s, { visibility });
		expect(out[0].fault).toBe(true);
		expect(pushed().container.failed).toEqual([{ zone: "example.com.", hidden: false }]);
	});
});

describe("the zone's name in a snapshot is the codec's form (clause 6, row 9.41)", () => {
	const names = ["my home.", "a$b.example.", "a\\-b.example.", "Mixed.Example."];
	for (const name of names) {
		it(`${JSON.stringify(name)}: enabled, disabled and forward snapshots carry formatName(parseName(name)), case kept`, () => {
			const canonical = formatName(parseName(name));
			const kinds = [
				compileZone({ ...primary("z", name), soa: soa(name) }, [rr("r", foldKey(name), name, TYPE.NS, [{ target: `ns1.${name}` }])], null, {
					now: T1
				}),
				compileZone({ ...primary("z", name), disabled: true }, [], null, { now: T1 }),
				compileZone(forward("z", name), [], null, { now: T1 }),
				compileZone(forward("z", name, { disabled: true }), [], null, { now: T1 })
			];
			for (const snap of kinds) {
				expect(snap.zone).toBe(canonical);
				expect(snap.zone.toLowerCase()).toBe(foldKey(name));
			}
		});
	}

	it("a zone stored as `my home.` beside a good one: both go through the server's intake", async () => {
		const s = store({
			zones: [primary("z1", "my home."), primary("z2", "example.com.")],
			rrsets: [ns("r1", foldKey("my home.")), ns("r2", "example.com.")]
		});
		await full(s);
		expect(pushed().zones).toHaveLength(2);
	});
});
