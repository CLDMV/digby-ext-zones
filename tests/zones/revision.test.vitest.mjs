/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/revision.test.vitest.mjs
 *	@Date: 2026-12-25T13:06:22-08:00 (1798232782)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T13:06:22-08:00 (1798232782)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The pure questions of `src/lib/revision.mjs` (CLDMV/digby#125): what is in a record, which `revision` is
 * usable, how much history is needed and whether a record still stands at a version.
 */

import { describe, expect, it } from "vitest";
import { contentOf, given, reach, stands } from "../../src/lib/revision.mjs";

const SOA = { mname: "ns1.example.net.", rname: "host.example.net.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ZONE = {
	id: "z1",
	name: "example.net.",
	key: "example.net.",
	kind: "primary",
	soa: SOA,
	serialPolicy: "date",
	defaultTtl: 3600,
	dnssec: { enabled: false },
	forward: null,
	secondary: null,
	disabled: false,
	privateAddresses: "local",
	visibility: "auto",
	serial: 2026010101,
	fingerprint: "a".repeat(64)
};

/** Does ZONE at version 1 still stand when the record, now at version 2, is ZONE with `patch`. */
const after = (patch) => stands("zone", { ...ZONE, ...patch, rowVersion: 2 }, 1, [{ rowVersion: 1, record: { ...ZONE, rowVersion: 1 } }]);

describe("revision: what counts as a change", () => {
	it("row 7: every field of a zone record counts, except the two the compile writes", () => {
		const changes = {
			name: "example.org.",
			kind: "secondary",
			soa: { ...SOA, refresh: 1 },
			serialPolicy: "increment",
			defaultTtl: 60,
			dnssec: { enabled: true },
			forward: { to: ["10.0.10.1"] },
			secondary: { primaries: ["10.0.10.2"] },
			disabled: true,
			privateAddresses: "all",
			visibility: "private",
			key: "example.org.",
			unknown: "extra"
		};
		for (const [field, value] of Object.entries(changes)) expect(after({ [field]: value }), `R7: ${field} changed`).toBe(false);
		expect(after({ serial: 2026010102 }), "R7: only the serial").toBe(true);
		expect(after({ fingerprint: "b".repeat(64) }), "R7: only the fingerprint").toBe(true);
		expect(after({ serial: 2026010102, fingerprint: "b".repeat(64) }), "R7: both").toBe(true);
	});

	it("row 7b: the order of keys, an undefined field, the store's columns and `$` names are not content", () => {
		const one = contentOf("zone", { name: "a.", soa: { mname: "m", rname: "r" }, id: "1", rowVersion: 1 });
		const two = contentOf("zone", { soa: { rname: "r", mname: "m" }, name: "a.", dnssec: undefined, $action: { state: "x" }, id: "2", rowVersion: 9, deletedAt: 5 });
		expect(two, "R7b: the same content").toBe(one);
	});

	it("row 12: only undefined means no revision; anything else is a whole number from the least", () => {
		expect(given(undefined, { least: 0 })).toBeNull();
		expect(given(0, { least: 0 })).toBe(0);
		expect(given(7, { least: 1 })).toBe(7);
		for (const [bad, least] of [[null, 0], ["7", 0], [1.5, 0], [-1, 0], [Number.NaN, 0], [0, 1]]) {
			let thrown;
			try {
				given(bad, { least });
			} catch (err) {
				thrown = err;
			}
			expect(thrown, `R12: ${String(bad)} from ${least}`).toMatchObject({ code: "invalid-request", field: "revision" });
		}
	});

	it("row 13: a version above the current one, one not in the history and one too far back do not stand", () => {
		const current = { ...ZONE, rowVersion: 3 };
		expect(stands("zone", current, 4, []), "R13: above the current one").toBe(false);
		expect(stands("zone", current, 1, []), "R13: not in the history").toBe(false);
		expect(reach("zone", { rowVersion: 500 }, 1), "R13: 500 versions are read").toBe(500);
		expect(reach("zone", { rowVersion: 501 }, 1), "R13: 501 are not").toBe(0);
		expect(reach("zone", { rowVersion: 3 }, 3), "R13: the current one").toBe(0);
		expect(reach("zone", { rowVersion: 3 }, 4), "R13: above").toBe(0);
		expect(reach("rrset", { rowVersion: 3 }, 1), "R13: an entry").toBe(0);
		expect(stands("rrset", { rowVersion: 3 }, 1, []), "R13: an older entry").toBe(false);
	});

	it("row 13b: two states under one number (a restored backup) both have to match", () => {
		const current = { ...ZONE, rowVersion: 3 };
		const same = { rowVersion: 2, record: { ...ZONE, rowVersion: 2 } };
		const other = { rowVersion: 2, record: { ...ZONE, defaultTtl: 60, rowVersion: 2 } };
		expect(stands("zone", current, 2, [same]), "R13b: the one state").toBe(true);
		expect(stands("zone", current, 2, [same, other]), "R13b: and the other").toBe(false);
	});
});
