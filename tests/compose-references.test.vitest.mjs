/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-references.test.vitest.mjs
 *	@Date: 2026-12-01T04:46:57-08:00 (1796129217)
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
 * @fileoverview The `view.references` leaf's composed suite (CLDMV/digby#15 §11.1, §17.9): at host standing through
 * `t.api` — tags and forwards reported separately, `foldKey` order, a view named only by a forward zone, empty
 * stores. The deny path through `t.run` (the harness's probe package, deny policy like any consumer): the grant is
 * views' alone, and the allow path is proven in views' own composed suites (§17.4). No suite composes a stand-in
 * under @cldmv/digby-ext-zones or @cldmv/digby-ext-views.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { self } from "@cldmv/rummage/runtime";
import { createRequire } from "node:module";
import path from "node:path";

// The store orchestrator, by directory (the composed suites' shape).
const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

/** The SOA of the fixture zones. */
const SOA = { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };

const A = 1;
const NS = 2;

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir], store: "memory", app: "digby" });
}, 300_000);
afterAll(() => t?.close());

/** A primary zone with an apex NS and one tagged rrset. */
async function primaryZone(name, tagged) {
	const zone = await t.api.zones.record.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 });
	expect(zone.status).toBe("applied");
	const ns = await t.api.zones.record.set({ zone: name, name, type: NS, records: [{ target: `ns1.${name}` }] });
	expect(ns.status).toBe("applied");
	if (tagged) {
		const rr = await t.api.zones.record.set({ zone: name, name: `www.${name}`, type: A, view: tagged, records: [{ address: "192.0.2.5" }] });
		expect(rr.status).toBe("applied");
	}
	return name;
}

/** A forward zone whose list names the given views. */
async function forwardZone(name, views) {
	const zone = await t.api.zones.record.set({ name, kind: "forward", forward: { to: ["192.0.2.53:5353"], views } });
	expect(zone.status).toBe("applied");
	return name;
}

/** A stub zone whose `secondary.views` names the given views (the M6 amendment). */
async function stubZone(name, views) {
	const zone = await t.api.zones.record.set({ name, kind: "stub", secondary: { primaries: ["192.0.2.54:5353"], views } });
	expect(zone.status).toBe("applied");
	return name;
}

describe("the view.references leaf (CLDMV/digby#15 §11.1)", () => {
	it("an empty store answers []", async () => {
		expect(await t.api.zones.view.references()).toEqual([]);
	});

	it("reports tags and forwards separately, across zones, in foldKey order", async () => {
		// Two zones tagged lan, created so the NAME order differs from the folded order: 'Zeta' sorts before
		// 'alpha' by code unit, but the folded keys sort alpha first — the report answers the stored names in
		// foldKey order.
		await primaryZone("Zeta.example.", "lan");
		await primaryZone("alpha.example.", "lan");
		// A second tag in one zone, and a forward zone naming lan and office.
		const office = await t.api.zones.record.set({ zone: "alpha.example.", name: "vpn.alpha.example.", type: A, view: "office", records: [{ address: "203.0.113.7" }] });
		expect(office.status).toBe("applied");
		await forwardZone("example.net.", ["lan", "office"]);
		const out = await t.api.zones.view.references();
		expect(out.map((entry) => entry.view)).toEqual(["lan", "office"]);
		const lan = out.find((entry) => entry.view === "lan");
		expect(lan.zones).toEqual(["alpha.example.", "Zeta.example."]); // foldKey order, the stored names
		expect(lan.forwards).toEqual(["example.net."]);
		const officeEntry = out.find((entry) => entry.view === "office");
		expect(officeEntry.zones).toEqual(["alpha.example."]);
		expect(officeEntry.forwards).toEqual(["example.net."]);
	});

	it("a view named only by a forward zone is in use — zones [] and the forward listed (§3.4)", async () => {
		await forwardZone("example.org.", ["tailnet-only"]);
		const out = await t.api.zones.view.references();
		const entry = out.find((e) => e.view === "tailnet-only");
		expect(entry).toEqual({ view: "tailnet-only", zones: [], forwards: ["example.org."] });
	});

	it("view-null rrsets and a \"*\" list name nothing — `*` is not a view name (the M6 amendment)", async () => {
		// A view-null rrset (the apex NS above) names nothing; a forward zone whose list is `["*"]` — every
		// recursion-on view — is not a reference on any view NAME: `*` is not a name the report lists.
		await forwardZone("unfiltered.example.", ["*"]);
		const out = await t.api.zones.view.references();
		expect(out.some((entry) => entry.view === "*" || entry.view === null || entry.view === "")).toBe(false);
		const views = out.map((entry) => entry.view);
		expect(views).toEqual([...views].sort()); // the entries are sorted by view
	});

	it("a stub zone's secondary.views is reported in forwards, like a forward zone's list (the M6 amendment)", async () => {
		await stubZone("stub.example.net.", ["stubzone-a", "stubzone-b"]);
		const out = await t.api.zones.view.references();
		const a = out.find((e) => e.view === "stubzone-a");
		expect(a).toEqual({ view: "stubzone-a", zones: [], forwards: ["stub.example.net."] });
		const b = out.find((e) => e.view === "stubzone-b");
		expect(b).toEqual({ view: "stubzone-b", zones: [], forwards: ["stub.example.net."] });
	});

	it("another composed extension calling the leaf is PERMISSION_DENIED — the grant is views' alone (§17.4)", async () => {
		await expect(t.run(() => self.zones.view.references())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
	});
});
