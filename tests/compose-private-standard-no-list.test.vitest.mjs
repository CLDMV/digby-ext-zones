/**
 * @fileoverview The standard private ranges on the whole host when the app pins no list at all (CLDMV/digby#103): a home
 * address stays hidden from outside, and a zone or a forwarder that turns to one is held.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A, REFUSED, startRangesHost } from "./helpers/ranges-host.mjs";

let h;
beforeAll(async () => {
	h = await startRangesHost();
}, 300_000);
afterAll(() => h?.close());

describe("no list at all (CLDMV/digby#103)", () => {
	it("row 4: with no list at all, a home address stays hidden from outside", async () => {
		await h.zone("r4-home.example.com.", { www: "10.0.10.5" });
		await h.zone("r4-pub.example.com.", { www: "203.0.113.9" });
		await h.zone("r4-mixed.example.com.", { www: "203.0.113.9", box: "10.0.10.5" });
		expect(h.visibility("r4-home.example.com.").effective, "R4: the home zone").toBe("private");
		expect(h.ask("outside", "www.r4-home.example.com."), "R4: outside, home zone").toEqual({ rcode: REFUSED, addresses: [] });
		expect(h.ask("lan", "www.r4-home.example.com.").addresses, "R4: the LAN, home zone").toEqual(["10.0.10.5"]);
		expect(h.ask("outside", "www.r4-pub.example.com.").addresses, "R4: the public zone").toEqual(["203.0.113.9"]);
		expect(h.ask("outside", "box.r4-mixed.example.com.").addresses, "R4: outside, the private record of a mixed zone").toEqual([]);
		expect(h.ask("lan", "box.r4-mixed.example.com.").addresses, "R4: the LAN, the private record").toEqual(["10.0.10.5"]);
	}, 180_000);

	it("row 6: with no list, the first address of a zone being a home address holds the zone and makes it private", async () => {
		const Z = "r6.example.com.";
		await h.zone(Z);
		expect(h.visibility(Z).effective, "R6: a zone without addresses").toBe("all");
		const before = h.holds.length;
		await h.set({ zone: Z, name: `www.${Z}`, type: A, records: [{ address: "10.0.10.5" }] });
		expect(h.holds.slice(before), "R6: a hold").toEqual([Z]);
		await h.settled();
		expect(h.visibility(Z).effective, "R6: ends private").toBe("private");
	}, 180_000);

	for (const [kind, zone, targets] of [
		["forward", "r6a-forward.example.com.", (to) => ({ forward: { to: [to], views: ["*"] } })],
		["stub", "r6a-stub.example.com.", (to) => ({ secondary: { primaries: [to], views: ["*"] } })]
	]) {
		it(`row 6a: with no list, a ${kind} zone whose target turns to a home address is held and ends private`, async () => {
			await h.set({ name: zone, kind, ...targets("203.0.113.53") });
			await h.settled();
			expect(h.visibility(zone).effective, "R6a: a public target").toBe("all");
			const before = h.holds.length;
			await h.set({ name: zone, kind, ...targets("10.0.10.53") });
			expect(h.holds.slice(before), "R6a: a hold").toEqual([zone]);
			await h.settled();
			expect(h.visibility(zone).effective, "R6a: ends private").toBe("private");
		}, 180_000);
	}
});
