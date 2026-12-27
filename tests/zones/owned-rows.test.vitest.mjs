/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/owned-rows.test.vitest.mjs
 *	@Date: 2026-12-27T00:00:00-08:00 (1798358400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-27T00:00:00-08:00 (1798358400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Which stored rows are under an owner key (CLDMV/digby#151): `isOwnedBy` answers exactly what `rowOwnerKey` says,
 * and a row that says another owner is answered without reading its names.
 */

import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { isOwnedBy, rowOwnerKey } from "../../src/lib/records.mjs";

const ZONE = "good.example.com.";
const NAME = `a.${ZONE}`;
const KEY = `${ZONE}|${NAME}`;
const LONG = `${"a".repeat(64)}.${ZONE}`;

describe("whether a stored row is under an owner key", () => {
	for (const [what, row, owned] of [
		["its owner and its name say so", { zone: ZONE, name: NAME, owner: KEY }, true],
		["the name in other letters", { zone: ZONE, name: "A.Good.Example.Com.", owner: KEY }, true],
		["no owner, zone and name in other letters", { zone: "Good.Example.Com.", name: "A.Good.Example.Com." }, true],
		["no owner, the name with an escape", { zone: ZONE, name: `\\097.${ZONE}` }, true],
		["an empty owner", { zone: ZONE, name: NAME, owner: "" }, true],
		["the owner says so, the name another", { zone: ZONE, name: `b.${ZONE}`, owner: KEY }, true],
		["the name says so, the owner another", { zone: ZONE, name: NAME, owner: `${ZONE}|b.${ZONE}` }, false],
		["a name that can't be read", { zone: ZONE, name: LONG, owner: KEY }, false],
		["no name", { zone: ZONE, owner: KEY }, false],
		["no owner, a zone that can't be read", { zone: 5, name: NAME }, false],
		["neither owner nor name", { zone: ZONE }, false]
	]) {
		it(`row O1: ${what}`, () => {
			expect([isOwnedBy(row, KEY), rowOwnerKey(row) === KEY], "O1").toEqual([owned, owned]);
		});
	}

	it("row O2: the names of a row that says another owner aren't read", () => {
		let reads = 0;
		const row = {
			owner: `${ZONE}|b.${ZONE}`,
			get zone() {
				reads++;
				return ZONE;
			},
			get name() {
				reads++;
				return NAME;
			}
		};
		expect([isOwnedBy(row, KEY), reads], "O2").toEqual([false, 0]);
	});
});
