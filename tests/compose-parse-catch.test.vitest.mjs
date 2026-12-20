/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-parse-catch.test.vitest.mjs
 *	@Date: 2026-11-30T03:43:42-08:00 (1796039022)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:50-08:00 (1797808190)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The parse catch's fail-closed allowlist, composed: what the validate leaves' name-parse swallow does
 * with a wire failure that is NOT a name-parse failure, and the departing-group preview the r4 review's M9 built —
 * through the real leaves (`self.zones.record.*`, the store behind the composed host), per the reviewer's U2 probe
 * (zones-followups-2). One boot per file (composeTestHost refuses a second host in one process), so this is its own
 * file beside the other compose suites:
 *
 *   - a TypeError thrown at `wire.domain.parse` FAILS the write with it — an rrset delete the owner-group preview
 *     refuses without the fault (the control) must not come back `tombstoned` because the swallow ran the rules with
 *     no store behind it, and a create must not be mislabelled BAD_OWNER;
 *   - a wire error with a code OUTSIDE the name-parse allowlist (`isNameParseFailure`, `src/lib/codec.mjs`) also
 *     propagates — the test that pins the default (fail closed, digby#59 part 3);
 *   - no fault at all: a rename of a manual override OUT of its owner group is refused CNAME_MULTIPLE through the
 *     real leaf — the departing group's read (`priorRowsOf`) and preview, exercised end to end;
 *   - the catches the r2 review proved fail open (M1 the departing read, M2 the ZONE_IMMUTABLE fold) and the two
 *     reads that must never be swallowed (S2 the zone leaf's parse, S3 the set leaf's resolution read) — every one
 *     with its control: the same write without the fault is refused by the rule it must not skip.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { UUID } from "@cldmv/rummage/uuid";
import { createRequire } from "node:module";
import path from "node:path";
import { writeMachinesStandin, removeMachinesStandin } from "./helpers/machines-standin.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const machinesDir = writeMachinesStandin();

const SOA = { mname: "ns1.pz.", rname: "host.pz.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const uuid = () => UUID.TB().toString();

/** A command outcome, settled: `{ ok, status }` or `{ ok: false, code, name, message }` — never a thrown test. */
const outcome = (p) =>
	p.then(
		(v) => ({ ok: true, status: v?.status ?? null }),
		(err) => ({ ok: false, code: err?.code ?? null, name: err?.name ?? null, message: String(err?.message ?? err).slice(0, 200) })
	);

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, machinesDir], store: "memory", app: "digby" });
	expect((await t.api.zones.record.set({ name: "pz.", kind: "primary", soa: SOA, defaultTtl: 3600 })).status).toBe("applied");
	expect((await t.api.zones.record.set({ zone: "pz.", name: "pz.", type: 2, records: [{ target: "ns1.pz." }] })).status).toBe("applied");
}, 300_000);
afterAll(() => {
	t?.close();
	removeMachinesStandin(machinesDir);
});

const rrsetId = async (zone, name, source = "manual") => (await t.api.zones.get(zone)).rrsets.find((r) => r.name === name && r.source === source)?.id;
const rrsetRow = async (zone, name, source = "manual") => (await t.api.zones.get(zone))?.rrsets.find((r) => r.name === name && r.source === source) ?? null;

/**
 * The override the owner-group preview refuses a delete of: a manual one-record CNAME beside a machines-sourced
 * two-record CNAME at the same owner — removing (or renaming away) the manual override exposes CNAME_MULTIPLE.
 * @returns {Promise<string>} the manual override's id
 */
async function writeHiddenOverride(owner) {
	const manual = await outcome(t.api.zones.record.set({ zone: "pz.", name: owner, type: 5, records: [{ target: "a.pz." }] }));
	expect(manual).toMatchObject({ ok: true });
	const sourced = await outcome(
		t.api.machines.apply({ recordType: "rrset", op: "create", id: uuid(), fields: { zone: "pz.", name: owner, type: 5, view: null, ttl: null, records: [{ target: "a.pz." }, { target: "b.pz." }], comment: null, source: "machines" } })
	);
	expect(sourced).toMatchObject({ ok: true });
	const mid = await rrsetId("pz.", owner, "manual");
	expect(mid).toBeTruthy();
	return mid;
}

describe("the parse catch is fail closed — only a name-parse failure is swallowed (digby#59 part 3)", () => {
	it("a TypeError at wire.domain.parse fails the override delete with it — never tombstoned, the control refused", async () => {
		const mid = await writeHiddenOverride("hid.pz.");
		// Control: with no fault, the delete is refused by the owner-group preview.
		const control = await outcome(t.api.zones.record.remove({ id: mid }));
		expect(control).toMatchObject({ ok: false, code: "CNAME_MULTIPLE" });
		// The fault: a broken wire leaf (a TypeError — not a parse refusal, not a ZoneError) must fail the write
		// with it, never run the rules with no store behind it and accept the delete.
		let armed = false;
		const off = t.fault("wire.domain.parse", { throw: new TypeError("probe: the wire's name leaf crashed (not a parse refusal)"), when: () => armed });
		let faulted;
		try {
			armed = true;
			faulted = await outcome(t.api.zones.record.remove({ id: mid }));
		} finally {
			armed = false;
			off();
		}
		expect(faulted).toMatchObject({ ok: false, name: "TypeError" });
		// The message is asserted separately: a RegExp inside toMatchObject is matched VACUOUSLY (an
		// instrumented run on the reverted set.mjs showed a non-matching message pass), so it pins nothing there.
		expect(faulted.message).toMatch(/the wire's name leaf crashed/);
		// The row is still stored — the write never landed.
		expect(await rrsetId("pz.", "hid.pz.", "manual")).toBeTruthy();
	});

	it("a TypeError at wire.domain.parse fails a create with the TypeError — never mislabelled BAD_OWNER", async () => {
		let armed = false;
		const off = t.fault("wire.domain.parse", { throw: new TypeError("probe: the wire's name leaf crashed (not a parse refusal)"), when: () => armed });
		let faulted;
		try {
			armed = true;
			faulted = await outcome(t.api.zones.record.set({ zone: "pz.", name: "typerr.pz.", type: 1, records: [{ address: "10.1.0.2" }] }));
		} finally {
			armed = false;
			off();
		}
		expect(faulted).toMatchObject({ ok: false, name: "TypeError" });
		// The message is asserted separately (a RegExp inside toMatchObject is matched vacuously — see above).
		expect(faulted.message).toMatch(/the wire's name leaf crashed/);
		expect(faulted.code).not.toBe("BAD_OWNER");
		expect(await rrsetId("pz.", "typerr.pz.")).toBeUndefined();
	});

	it("a wire error with a code OUTSIDE the name-parse allowlist also propagates — the default pinned", async () => {
		// A real wire error shape (the wire's own errors.is accepts the name-plus-code shape) whose code is not a
		// name-parse failure: BAD_PRESENTATION/RELATIVE_NAME/LABEL_TOO_LONG/NAME_TOO_LONG are the only codes a name
		// parse raises, so TRUNCATED means the wire broke some other way — fail closed.
		const wireBroke = Object.assign(new Error("probe: the wire failed with a non-parse code"), { name: "WireError", code: "TRUNCATED" });
		let armed = false;
		const off = t.fault("wire.domain.parse", { throw: wireBroke, when: () => armed });
		let faulted;
		try {
			armed = true;
			faulted = await outcome(t.api.zones.record.set({ zone: "pz.", name: "trunc.pz.", type: 1, records: [{ address: "10.1.0.3" }] }));
		} finally {
			armed = false;
			off();
		}
		expect(faulted).toMatchObject({ ok: false, name: "WireError", code: "TRUNCATED" });
		expect(await rrsetId("pz.", "trunc.pz.")).toBeUndefined();
	});
});

describe("the departing-group preview through the real leaf (the r4 review's M9 — priorRowsOf)", () => {
	it("a rename of a manual override out of its owner is refused CNAME_MULTIPLE — the group it leaves is previewed with the row gone", async () => {
		const mid = await writeHiddenOverride("leaving.pz.");
		// The rename takes the manual override out of the leaving.pz. group — the arriving group (elsewhere.pz.) is
		// fine, but the DEPARTING group loses the override that hid the two-record CNAME: refused at the write.
		const renamed = await outcome(t.api.zones.record.set({ id: mid, type: 5, name: "elsewhere.pz." }));
		expect(renamed).toMatchObject({ ok: false, code: "CNAME_MULTIPLE" });
		// Nothing moved: the override is still at its old owner with its old name.
		expect(await rrsetId("pz.", "leaving.pz.", "manual")).toBeTruthy();
		expect(await rrsetId("pz.", "elsewhere.pz.")).toBeUndefined();
	});

	it("a TypeError on the record's OLD owner name fails a rename out of the owner group — the departing read is never skipped (M1)", async () => {
		const mid = await writeHiddenOverride("m1.pz.");
		// Control: with no fault the rename out of the owner group is refused by the departing-group preview.
		const control = await outcome(t.api.zones.record.set({ id: mid, type: 5, name: "m1away.pz." }));
		expect(control).toMatchObject({ ok: false, code: "CNAME_MULTIPLE" });
		// The fault hits ONLY the record's old owner name — exactly the read the leaf's priorKey catch wraps. That
		// catch must swallow only a name-parse failure: a TypeError escaping it must fail the write, never fall back
		// to the arriving owner's rows and preview nothing.
		let armed = false;
		const off = t.fault("wire.domain.parse", { throw: new TypeError("M1 probe: wire leaf crashed on the old owner"), when: (args) => args?.[0] === "m1.pz." });
		let faulted;
		try {
			armed = true;
			faulted = await outcome(t.api.zones.record.set({ id: mid, type: 5, name: "m1away.pz." }));
		} finally {
			armed = false;
			off();
		}
		expect(faulted).toMatchObject({ ok: false, name: "TypeError" });
		// Nothing moved.
		expect(await rrsetId("pz.", "m1.pz.", "manual")).toBeTruthy();
		expect(await rrsetId("pz.", "m1away.pz.", "manual")).toBeUndefined();
	});

	it("a TypeError on the STORED zone name fails a zone move — ZONE_IMMUTABLE is never skipped (M2)", async () => {
		expect((await t.api.zones.record.set({ zone: "pz.", name: "m2.pz.", type: 1, records: [{ address: "10.5.0.1" }] })).status).toBe("applied");
		const id = await rrsetId("pz.", "m2.pz.");
		// Control: the move is refused ZONE_IMMUTABLE (an rrset is not moved between zones).
		const control = await outcome(t.api.zones.record.set({ id, type: 1, zone: "qz.", name: "m2.qz." }));
		expect(control).toMatchObject({ ok: false, code: "ZONE_IMMUTABLE" });
		// The fault hits ONLY the stored zone's name — the fold the ZONE_IMMUTABLE check wraps. That catch must
		// swallow only a name-parse failure: a TypeError escaping it must fail the write, never skip the rule and
		// move the record into a zone whose old copy would keep serving.
		let armed = false;
		const off = t.fault("wire.domain.parse", { throw: new TypeError("M2 probe: wire leaf crashed on the stored zone"), when: (args) => args?.[0] === "pz." });
		let faulted;
		try {
			armed = true;
			faulted = await outcome(t.api.zones.record.set({ id, type: 1, zone: "qz.", name: "m2.qz." }));
		} finally {
			armed = false;
			off();
		}
		expect(faulted).toMatchObject({ ok: false, name: "TypeError" });
		// The record never landed in qz.
		expect(await rrsetRow("qz.", "m2.qz.")).toBeNull();
	});
});

describe("the zone leaf and the set leaf's own resolution reads (S2, S3)", () => {
	it("a TypeError at wire.domain.parse fails a zone DELETE with it — the leaf's parse catch is pinned (S2)", async () => {
		expect((await t.api.zones.record.set({ name: "zdel.", kind: "primary", soa: SOA })).status).toBe("applied");
		const zid = (await t.api.zones.get("zdel.")).id;
		let armed = false;
		const off = t.fault("wire.domain.parse", { throw: new TypeError("S2 probe: wire leaf crashed on the zone name") });
		let faulted;
		try {
			armed = true;
			faulted = await outcome(t.api.zones.record.remove({ id: zid, type: "zone" }));
		} finally {
			armed = false;
			off();
		}
		expect(faulted).toMatchObject({ ok: false, name: "TypeError" });
		// The zone still stands — the write never landed.
		expect(await t.api.zones.get("zdel.")).toBeTruthy();
	});

	it("a store fault on record.set's resolution read surfaces as that fault — never as a create (S3)", async () => {
		expect((await t.api.zones.record.set({ zone: "pz.", name: "s3.pz.", type: 1, records: [{ address: "10.5.0.2" }] })).status).toBe("applied");
		// The fault hits ONLY the resolution's keyed read (find("rrset", { key })), and only ONCE: the create path's
		// own duplicate-key read would hit the same shape, and the pin must fail at the read it names — the
		// resolution's. (The validate leaves' own reads go by owner or by the zone key, so they are untouched.)
		let fired = false;
		const off = t.fault("host.records.find", {
			throw: new Error("S3 probe: the store is unavailable"),
			when: (args) => {
				if (!(args?.[0] === "rrset" && args?.[1]?.key !== undefined) || fired) return false;
				fired = true;
				return true;
			}
		});
		let faulted;
		try {
			faulted = await outcome(t.api.zones.record.set({ zone: "pz.", name: "s3.pz.", type: 1, records: [{ address: "10.5.0.3" }] }));
		} finally {
			off();
		}
		expect(faulted).toMatchObject({ ok: false });
		// The message is asserted separately: a RegExp inside toMatchObject is matched VACUOUSLY (an
		// instrumented run on the reverted set.mjs showed a non-matching message pass), so it pins nothing there.
		expect(faulted.message).toMatch(/S3 probe: the store is unavailable/);
		// The stored record is untouched — the write was never mistaken for a create.
		const row = await rrsetRow("pz.", "s3.pz.");
		expect(row.records).toEqual(["10.5.0.2"]); // the stored form is the canonical string (digby#61)
	});
});
