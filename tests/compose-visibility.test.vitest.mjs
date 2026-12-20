/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-visibility.test.vitest.mjs
 *	@Date: 2026-12-01T02:21:32-08:00 (1796120492)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:51-08:00 (1797808191)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The visibility read leaf's composed suite (CLDMV/digby#64 §10.6): `self.zones.visibility(zone,
 * change)` loads the zone's stored rrsets, applies the draft and derives visibility before and after — the editor's
 * flip warning, over the real store and the real codec. Nothing is written, nothing compiled to a snapshot.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";

// The store orchestrator, by directory (the composed suites' shape).
const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

/** The private-range fixture (§17.2): documentation ranges, pinned the way the app pins them. */
const RANGES = ["192.0.2.0/24", "2001:db8:1::/48"];

/** The SOA of the fixture zone. */
const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

const A = 1;
const NS = 2;

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir],
		store: "memory",
		app: "digby",
		overrides: { "digby.zones": { settings: { privateRanges: { default: RANGES } } } }
	});
	const zone = await t.api.zones.record.set({ name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600 });
	expect(zone.status).toBe("applied");
	const ns = await t.api.zones.record.set({ zone: "example.com.", name: "example.com.", type: NS, records: [{ target: "ns1.example.com." }] });
	expect(ns.status).toBe("applied");
	const a = await t.api.zones.record.set({ zone: "example.com.", name: "www.example.com.", type: A, records: [{ address: "192.0.2.5" }] });
	expect(a.status).toBe("applied");
}, 300_000);
afterAll(() => t?.close());

describe("the visibility read leaf (§10.6)", () => {
	it("answers before and after: adding the first public address flips the zone visible; deleting it flips back", async () => {
		const draft = { name: "open.example.com.", type: A, records: [{ address: "203.0.113.9" }] };
		const out = await t.api.zones.visibility({ zone: "example.com.", change: { op: "set", rrset: draft } });
		expect(out.zone).toBe("example.com.");
		expect(out.before).toEqual({ effective: "private", reason: "AUTO_ALL_PRIVATE" });
		expect(out.after).toEqual({ effective: "all", reason: "AUTO_HAS_PUBLIC" });
		// Nothing was written by the leaf itself: the zone's rrsets are unchanged.
		const got = await t.api.zones.get("example.com.");
		expect(got.rrsets.find((r) => r.name === "open.example.com.")).toBeUndefined();
		// The reverse flip, over a zone that really carries the public address: saving it, the delete draft flips back.
		const saved = await t.api.zones.record.set({ zone: "example.com.", name: "open.example.com.", type: A, records: [{ address: "203.0.113.9" }] });
		expect(saved.status).toBe("applied");
		const reverse = await t.api.zones.visibility({ zone: "example.com.", change: { op: "delete", rrset: { id: saved.record.id, name: "open.example.com.", type: A } } });
		expect(reverse.before).toEqual({ effective: "all", reason: "AUTO_HAS_PUBLIC" });
		expect(reverse.after).toEqual({ effective: "private", reason: "AUTO_ALL_PRIVATE" });
		// Restore: the later assertions read the private fixture zone.
		const gone = await t.api.zones.record.remove({ id: saved.record.id, type: "rrset" });
		expect(gone.status).toBe("tombstoned");
	});

	it("a draft that is not a flip answers the same effective on both sides", async () => {
		const out = await t.api.zones.visibility({ zone: "example.com.", change: { op: "set", rrset: { name: "txt.example.com.", type: 16, records: ["v=spf1 -all"] } } });
		expect(out.before).toEqual({ effective: "private", reason: "AUTO_ALL_PRIVATE" });
		expect(out.after).toEqual({ effective: "private", reason: "AUTO_ALL_PRIVATE" });
	});

	it("a zone that is not stored answers null", async () => {
		expect(await t.api.zones.visibility({ zone: "ghost.example.", change: { op: "set", rrset: { name: "a.ghost.example.", type: A, records: [{ address: "203.0.113.1" }] } } })).toBeNull();
	});

	it("a malformed call is refused with its field — a stale positional call and a null argument are refusals, never a silent null or a TypeError (r2 SF2)", async () => {
		// The §10.6 shape is `visibility({ zone, change })`: a positional call destructures to no zone at all —
		// refused, not answered null. A null argument is the same caller-shape error, an answer not a fault.
		await expect(t.api.zones.visibility("example.com.", { op: "set", rrset: { name: "www.example.com.", type: A, records: [{ address: "198.51.100.1" }] } })).rejects.toMatchObject({ code: "invalid-request", field: "zone" });
		await expect(t.api.zones.visibility(null)).rejects.toMatchObject({ code: "invalid-request", field: "zone" });
		await expect(t.api.zones.visibility({ zone: "", change: { op: "set", rrset: {} } })).rejects.toMatchObject({ code: "invalid-request", field: "zone" });
		await expect(t.api.zones.visibility({ zone: 42, change: { op: "set", rrset: {} } })).rejects.toMatchObject({ code: "invalid-request", field: "zone" });
	});

	it("a malformed change is refused with its field", async () => {
		await expect(t.api.zones.visibility({ zone: "example.com.", change: { op: "upsert", rrset: {} } })).rejects.toMatchObject({ code: "invalid-request", field: "change" });
		await expect(t.api.zones.visibility({ zone: "example.com.", change: {} })).rejects.toMatchObject({ code: "invalid-request", field: "change" });
	});

	it("a draft that breaks a rule refuses with the compiler's code — the same refusal the record preview raises at save", async () => {
		// A CNAME beside the A at www in the same variant: the CNAME would coexist with the tagged-overridden A... the
		// draft replaces nothing here — a second record at www in the all variant beside the tagged one compiles, so
		// the honest refusal case is the apex: a CNAME at the zone apex.
		await expect(t.api.zones.visibility({ zone: "example.com.", change: { op: "set", rrset: { name: "example.com.", type: 5, records: ["alias.example.com."] } } })).rejects.toMatchObject({ code: "CNAME_AT_APEX" });
	});
});
