/**
 * @fileoverview The standard private ranges and the devices' addresses on the whole host, with the app's range list
 * (CLDMV/digby#103): whatever becomes of the list a home address stays hidden, and no address from a device opens a zone.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { A, REFUSED, startRangesHost } from "./helpers/ranges-host.mjs";

const RANGES = ["10.0.10.0/24"];
let h;
beforeAll(async () => {
	h = await startRangesHost(RANGES);
}, 300_000);
const useList = (value) => h.t.storage.settings.set("digby.zones", "privateRanges", value);
afterEach(async () => {
	await useList(RANGES);
	await h.settled();
});
afterAll(() => h?.close());

/** The home zone is private, hidden from outside and served on the LAN. */
function staysHidden(zone, address, row) {
	expect(h.visibility(zone).effective, `${row}: private`).toBe("private");
	expect(h.ask("outside", `www.${zone}`), `${row}: outside`).toEqual({ rcode: REFUSED, addresses: [] });
	expect(h.ask("lan", `www.${zone}`).addresses, `${row}: the LAN`).toEqual([address]);
}

/** The private-range warnings `zones.check()` answers for the zone. */
async function rangeWarnings(zone) {
	const { warnings } = await h.t.api.zones.check(zone);
	return warnings.filter((warning) => warning.code.includes("PRIVATE_RANGE")).map(({ code, reason, index }) => (index === undefined ? { code, reason } : { code, reason, index }));
}

const EMPTY = { code: "NO_PRIVATE_RANGES", reason: "EMPTY" };

describe("a list that is emptied, damaged or too small (CLDMV/digby#103)", () => {
	for (const [n, what, value, address, warnings] of [
		[1, "an empty list stored over the app's good one", [], "10.0.10.5", [EMPTY]],
		[2, "a stored value that is no list", "10.0.10.0/24", "10.0.10.5", [{ code: "BAD_PRIVATE_RANGE", reason: "NOT_A_LIST" }, EMPTY]],
		[3, "a list with an entry that can't be read", ["203.0.113.0/24", "10.0.0.0/33"], "10.0.10.5", [{ code: "BAD_PRIVATE_RANGE", reason: "PARSE", index: 1 }]],
		[4, "a list too small for the address", RANGES, "10.0.20.5", []]
	]) {
		const zone = `r4a-${n}.example.com.`;
		it(`row 4a: with ${what}, a home address stays hidden from outside`, async () => {
			await h.zone(zone, { www: address });
			await useList(value);
			await h.settled();
			staysHidden(zone, address, "R4a");
		}, 180_000);

		it(`row 5a: check with ${what} says each warning once`, async () => {
			await useList(value);
			expect(await rangeWarnings(zone), "R5a: warnings").toEqual(warnings);
			await useList(RANGES);
			expect(await rangeWarnings(zone), "R5a: none with the app's list").toEqual([]);
		}, 180_000);
	}

	it("row 4c: with the list emptied while running, and after it comes back, a home address stays hidden", async () => {
		const Z = "r4c.example.com.";
		await h.zone(Z, { www: "10.0.10.9" });
		staysHidden(Z, "10.0.10.9", "R4c");
		await useList([]);
		await h.settled();
		staysHidden(Z, "10.0.10.9", "R4c emptied");
		await useList(RANGES);
		await h.settled();
		staysHidden(Z, "10.0.10.9", "R4c back");
	}, 180_000);

	it("row 7: an import's dry run calls a home zone private and warns of no list when the app has one", async () => {
		const text = [
			"$ORIGIN r7.example.com.",
			"$TTL 3600",
			"@ IN SOA ns1.example.net. host.example.net. 2026120100 7200 900 1209600 3600",
			"@ IN NS ns1.example.net.",
			"www IN A 10.0.10.5",
			""
		].join("\n");
		const out = await h.t.api.zones.import.file(text, { dryRun: true });
		expect(out.check.visibility?.effective, "R7: private").toBe("private");
		expect(
			out.check.warnings.filter((warning) => warning.code.includes("PRIVATE_RANGE")),
			"R7: no list warning"
		).toEqual([]);
	}, 180_000);
});

describe("a device's address never opens a zone (CLDMV/digby#103)", () => {
	it("row 8d: a public address from a device leaves a private zone private and hidden, with no hold", async () => {
		const Z = "r8d.example.com.";
		await h.zone(Z, { www: "10.0.10.5" });
		const before = h.holds.length;
		await h.device(Z, "box", "203.0.113.31");
		expect(h.holds.slice(before), "R8d: no hold").toEqual([]);
		await h.settled();
		expect(h.ask("lan", `box.${Z}`).addresses, "R8d: the push has arrived").toEqual(["203.0.113.31"]);
		staysHidden(Z, "10.0.10.5", "R8d");
		expect(h.ask("outside", `box.${Z}`), "R8d: the device's name").toEqual({ rcode: REFUSED, addresses: [] });
	}, 180_000);

	it("row 8e: when the only public address entered by hand is removed beside a device's, the zone is held and ends private", async () => {
		const Z = "r8e.example.com.";
		const ids = await h.zone(Z, { www: "203.0.113.9" });
		await h.device(Z, "box", "203.0.113.31");
		await h.settled();
		expect(h.visibility(Z).effective, "R8e: open through the address by hand").toBe("all");
		const before = h.holds.length;
		await h.remove(ids.www);
		expect(h.holds.slice(before), "R8e: a hold").toEqual([Z]);
		await h.settled();
		expect(h.visibility(Z).effective, "R8e: ends private").toBe("private");
		expect(h.ask("outside", `box.${Z}`), "R8e: outside").toEqual({ rcode: REFUSED, addresses: [] });
	}, 180_000);

	it("row 8g: a zone of names only that gets its first address from a device is held and ends private", async () => {
		const Z = "r8g.example.com.";
		await h.zone(Z);
		expect(h.visibility(Z).effective, "R8g: names only").toBe("all");
		const before = h.holds.length;
		await h.device(Z, "box", "203.0.113.31");
		expect(h.holds.slice(before), "R8g: a hold").toEqual([Z]);
		await h.settled();
		expect(h.visibility(Z).effective, "R8g: ends private").toBe("private");
	}, 180_000);

	it("row 8f: a visible zone's copy for outside leaves out a device's home address", async () => {
		const Z = "r8f.example.com.";
		await h.zone(Z, { www: "203.0.113.9" });
		await h.device(Z, "box", "10.0.10.31");
		await h.settled();
		expect(h.ask("outside", `www.${Z}`).addresses, "R8f: the zone is visible").toEqual(["203.0.113.9"]);
		expect(h.ask("outside", `box.${Z}`).addresses, "R8f: outside").toEqual([]);
		expect(h.ask("lan", `box.${Z}`).addresses, "R8f: the LAN").toEqual(["10.0.10.31"]);
		expect(h.snapshot(Z).stripped, "R8f: a copy for outside").not.toBeNull();
		expect(h.snapshot(Z).stripped.all.nodes[`box.${Z}`]?.rrsets[A] ?? null, "R8f: not in the copy").toBeNull();
	}, 180_000);
});
