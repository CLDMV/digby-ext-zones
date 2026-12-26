/**
 * @fileoverview The wire seam's two address leaves (CLDMV/digby#103), on stand-ins of its own: what goes in and what comes
 * back is passed through, and a surface without one of them is refused by name.
 */

import { describe, expect, it } from "vitest";
import * as codec from "../src/lib/codec.mjs";
import { fakeWire } from "./helpers/fake-wire.mjs";

describe("the address leaves of the seam (CLDMV/digby#103)", () => {
	it("row 3: privateAddress and innerAddress reach their leaves, argument and answer passed through", () => {
		expect([typeof codec.privateAddress, typeof codec.innerAddress], "R3: both are exported").toEqual(["function", "function"]);
		const seen = [];
		const inner = { form: "mapped", octets: new Uint8Array([10, 0, 10, 5]) };
		codec.setWire({ ...fakeWire, address: { private: (octets) => (seen.push(["private", octets]), "yes"), inner: (octets) => (seen.push(["inner", octets]), inner) } });
		const bytes = new Uint8Array(16);
		expect(codec.privateAddress(bytes), "R3: the private leaf's answer").toBe("yes");
		expect(codec.innerAddress(bytes), "R3: the inner leaf's answer").toBe(inner);
		expect(seen.map(([leaf, octets]) => [leaf, octets === bytes]), "R3: the argument").toEqual([
			["private", true],
			["inner", true]
		]);
	});

	it("row 3: a surface without either leaf is refused, and the refusal names it", () => {
		expect([typeof codec.privateAddress, typeof codec.innerAddress], "R3: both are exported").toEqual(["function", "function"]);
		expect(() => codec.setWire({ ...fakeWire, address: { inner: () => null } }), "R3: without private").toThrow("address.private (function)");
		expect(() => codec.setWire({ ...fakeWire, address: { private: () => false } }), "R3: without inner").toThrow("address.inner (function)");
	});
});
