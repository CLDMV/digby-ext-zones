/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones-unreadable-name.test.vitest.mjs
 *	@Date: 2026-12-25T00:00:00-08:00 (1798185600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T00:00:00-08:00 (1798185600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A stored record whose name can't be read concerns only itself (CLDMV/digby#151): a view removal, `zones.check`,
 * the visibility preview and the import go on beside it. Only a write past the rules leaves such a name.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ADMIN, SOA, startHost } from "./helpers/holds-host.mjs";

const GOOD = "good.example.com.";
const OTHER = "other.example.com.";
/** A label over 63 octets can't be read; the first character shows whether a message carries the raw name. */
const UNREADABLE = `é${"a".repeat(64)}.${GOOD}`;
const SHOWN = `\\u{e9}${"a".repeat(64)}`;
const PRIMARY = { kind: "primary", soa: SOA, defaultTtl: 3600 };

let h;
beforeAll(async () => {
	h = await startHost();
}, 300_000);
afterAll(() => h?.t.close());
beforeEach(async () => {
	h.reset();
	h.t.storage.raw.prepare("DELETE FROM store__records WHERE record_type IN ('rrset', 'zone')").run();
	await h.barrier();
}, 120_000);

/** Change a stored rrset row past the validate leaf. */
function rewrite(id, patch) {
	const db = h.t.storage.raw;
	const found = db.prepare("SELECT data FROM store__records WHERE record_type = 'rrset' AND id = ?").get(id);
	db.prepare("UPDATE store__records SET data = ? WHERE record_type = 'rrset' AND id = ?").run(JSON.stringify({ ...JSON.parse(found.data), ...patch }), id);
}
/** The live stored row, or undefined once it is deleted. */
const stored = (id) => {
	const found = h.t.storage.raw.prepare("SELECT data FROM store__records WHERE record_type = 'rrset' AND id = ? AND deleted_at IS NULL").get(id);
	// The SQLite engine answers null for no row.
	return found ? JSON.parse(found.data) : undefined;
};
const zone = async (name) => {
	await h.set({ name, ...PRIMARY });
	await h.set({ zone: name, name, type: 2, records: [{ target: "ns1.example.com." }] });
};
const save = async (name, host, extra = {}) => (await h.set({ zone: name, name: `${host}.${name}`, type: 16, records: ['"text"'], ...extra })).record.id;
/** A record of GOOD whose name can't be read. */
const unreadable = async (extra = {}, name = UNREADABLE) => {
	const id = await save(GOOD, "bad", extra);
	rewrite(id, { name });
	await h.barrier();
	return id;
};
const said = (call) =>
	call.then(
		() => "accepted",
		(err) => err?.code ?? String(err)
	);
const resolveDry = (input) => h.t.api.zones.view.resolve({ ...input, dryRun: true });
const resolve = (input) => said(h.t.actions.act("zones.view.resolve", [input], ADMIN));
const outcome = (plan) => plan.zones.map((entry) => [entry.zone, entry.refusals.map((refusal) => refusal.code)]).sort();
const replaceBoth = { view: "office", resolutions: { [GOOD]: { replace: "guest" }, [OTHER]: { replace: "guest" } } };
/** Both zones with one record of the view each. */
const twoZones = async () => {
	await zone(GOOD);
	await zone(OTHER);
	const good = await save(GOOD, "t", { view: "office" });
	const other = await save(OTHER, "t", { view: "office" });
	await h.barrier();
	return { good, other };
};

describe("a stored record with a name that can't be read", () => {
	it("row U1: a view removal that doesn't carry it goes on and leaves it", async () => {
		const { good, other } = await twoZones();
		const bad = await unreadable();
		expect(outcome(await resolveDry(replaceBoth)), "U1 the dry run").toEqual([
			[GOOD, []],
			[OTHER, []]
		]);
		expect(await resolve(replaceBoth), "U1 the real run").toBe("accepted");
		expect([stored(good).view, stored(other).view], "U1 moved").toEqual(["guest", "guest"]);
		expect([stored(bad).name, stored(bad).view], "U1 untouched").toEqual([UNREADABLE, null]);
	}, 120_000);

	it("row U2: in the view it is moved to, it stops nothing", async () => {
		const { good } = await twoZones();
		const bad = await unreadable({ view: "guest" });
		expect(await resolve(replaceBoth), "U2 the real run").toBe("accepted");
		expect(stored(good).view, "U2 moved").toBe("guest");
		expect(stored(bad).view, "U2 untouched").toBe("guest");
	}, 120_000);

	it("row U3: a replace that would write it is refused before anything is written", async () => {
		const { good, other } = await twoZones();
		const bad = await unreadable({ view: "office" });
		const plan = await resolveDry(replaceBoth);
		expect(outcome(plan), "U3 the dry run").toEqual([
			[GOOD, ["BAD_ZONE"]],
			[OTHER, []]
		]);
		const refusal = plan.zones.find((entry) => entry.zone === GOOD).refusals[0];
		expect(refusal.message, "U3 the zone and the record").toContain(`record ${bad} in zone "${GOOD}"`);
		expect(refusal.message, "U3 the name made safe").toContain(SHOWN);
		expect(refusal.message, "U3 never the raw name").not.toContain("é");
		expect(refusal.owner, "U3 the owner made safe").not.toContain("é");
		expect(await resolve(replaceBoth), "U3 the real run").toBe("BAD_ZONE");
		expect([stored(good).view, stored(other).view, stored(bad).view], "U3 nothing written").toEqual(["office", "office", "office"]);
	}, 120_000);

	it("row U4: a drop deletes it like any other", async () => {
		const { good, other } = await twoZones();
		const bad = await unreadable({ view: "office" });
		const first = await resolveDry({ view: "office", resolutions: { [GOOD]: { drop: true }, [OTHER]: { drop: true } } });
		expect(outcome(first), "U4 the dry run").toEqual([
			[GOOD, []],
			[OTHER, []]
		]);
		const resolutions = Object.fromEntries(first.zones.map((entry) => [entry.zone, { drop: true, rows: entry.rows, forward: entry.forward }]));
		expect(await resolve({ view: "office", resolutions }), "U4 the real run").toBe("accepted");
		expect([stored(good), stored(other), stored(bad)], "U4 deleted").toEqual([undefined, undefined, undefined]);
	}, 120_000);

	it("row U5: a record another extension wrote is named without its raw name", async () => {
		await twoZones();
		const bad = await unreadable({ view: "office" });
		rewrite(bad, { source: "machines" });
		await h.barrier();
		const plan = await resolveDry({ view: "office", resolutions: { [GOOD]: { drop: true }, [OTHER]: { drop: true } } });
		const refusals = plan.zones.find((entry) => entry.zone === GOOD).refusals;
		expect(refusals.map((refusal) => refusal.code), "U5 the dry run").toEqual(["BAD_SOURCE"]);
		expect(`${refusals[0].message} ${refusals[0].owner}`, "U5 never the raw name").not.toContain("é");
	}, 120_000);

	it("row U6: zones.check lists it and checks the rest", async () => {
		await twoZones();
		const bad = await unreadable();
		const ttl = await save(GOOD, "low");
		rewrite(ttl, { ttl: -1 });
		await h.barrier();
		const result = await h.t.api.zones.check(GOOD);
		expect(result.errors.map((error) => error.code).sort(), "U6 both are listed").toEqual(["BAD_TTL", "BAD_ZONE"]);
		const error = result.errors.find((entry) => entry.code === "BAD_ZONE");
		expect(error.message, "U6 which record").toContain(`record ${bad} in zone "${GOOD}"`);
		expect(error.message, "U6 never the raw name").not.toContain("é");
		expect((await h.t.api.zones.check(OTHER)).ok, "U6 the other zone").toBe(true);
	}, 120_000);

	it("row U7: a name that isn't text is such a name", async () => {
		const { good } = await twoZones();
		const bad = await unreadable({}, 5);
		expect((await h.t.api.zones.check(GOOD)).errors.map((error) => error.code), "U7 check").toEqual(["BAD_ZONE"]);
		expect(await resolve(replaceBoth), "U7 the view removal").toBe("accepted");
		expect(stored(good).view, "U7 moved").toBe("guest");
		expect(stored(bad).name, "U7 untouched").toBe(5);
	}, 120_000);

	it("row U8: the visibility preview goes on beside it, and drafts its removal", async () => {
		await twoZones();
		const bad = await unreadable();
		const draft = (op, rrset) => said(h.t.api.zones.visibility({ zone: GOOD, change: { op, rrset: { zone: GOOD, ...rrset } } }));
		expect(await draft("set", { name: `new.${GOOD}`, type: 16, records: ['"text"'] }), "U8 a new record").toBe("accepted");
		expect(await draft("delete", { id: bad, name: UNREADABLE, type: 16 }), "U8 its removal").toBe("accepted");
	}, 120_000);

	it("row U9: a replace import goes on beside it and leaves it", async () => {
		await zone(GOOD);
		const bad = await unreadable();
		const text = [`$ORIGIN ${GOOD}`, "$TTL 3600", `@ SOA ${SOA.mname} ${SOA.rname} 1 ${SOA.refresh} ${SOA.retry} ${SOA.expire} ${SOA.minimum}`, "@ NS ns1.example.com.", "new A 203.0.113.9"].join("\n") + "\n";
		const run = (dryRun) => h.t.actions.act("zones.import.file", [text, { name: GOOD, mode: "replace", dryRun }], ADMIN);
		expect((await run(true)).check.errors, "U9 the pre-check").toEqual([]);
		expect(await said(run(false)), "U9 the import").toBe("accepted");
		expect(stored(bad).name, "U9 untouched").toBe(UNREADABLE);
	}, 120_000);

	it("row U10: zones.check lists it in a forward zone too", async () => {
		const forward = "fwd.example.net.";
		await zone(GOOD);
		await h.set({ name: forward, kind: "forward", forward: { to: ["10.0.10.53:5353"], views: ["*"] } });
		const bad = await save(GOOD, "bad");
		rewrite(bad, { name: UNREADABLE, zone: forward, owner: `${forward}|bad.${GOOD}` });
		await h.barrier();
		expect((await h.t.api.zones.check(forward)).errors.map((error) => error.code), "U10 it is listed").toEqual(["BAD_ZONE"]);
	}, 120_000);

	it("row U11: a move onto the place it still holds is refused by the dry run and the real run", async () => {
		const { good, other } = await twoZones();
		const bad = await save(GOOD, "t", { view: "guest" });
		rewrite(bad, { name: 5 });
		await h.barrier();
		const plan = await resolveDry(replaceBoth);
		expect(outcome(plan), "U11 the dry run").toEqual([
			[GOOD, ["BAD_ZONE"]],
			[OTHER, []]
		]);
		expect(plan.zones.find((entry) => entry.zone === GOOD).refusals[0].message, "U11 which record").toContain(`record ${bad} in zone "${GOOD}"`);
		expect(await resolve(replaceBoth), "U11 the real run").toBe("BAD_ZONE");
		expect([stored(good).view, stored(other).view], "U11 nothing written").toEqual(["office", "office"]);
	}, 120_000);

	it("row U12: a drop deletes a record that has no name at all", async () => {
		await twoZones();
		const bad = await unreadable({ view: "office" });
		// The name is taken out altogether.
		rewrite(bad, { name: undefined });
		await h.barrier();
		const first = await resolveDry({ view: "office", resolutions: { [GOOD]: { drop: true }, [OTHER]: { drop: true } } });
		const resolutions = Object.fromEntries(first.zones.map((entry) => [entry.zone, { drop: true, rows: entry.rows, forward: entry.forward }]));
		expect(await resolve({ view: "office", resolutions }), "U12 the real run").toBe("accepted");
		expect(stored(bad), "U12 deleted").toBeUndefined();
	}, 120_000);

	it("row U13: what stays behind at the name it had is judged without it", async () => {
		await zone(GOOD);
		// A CNAME with two targets from another extension, under a good one that hides it.
		const under = await save(GOOD, "c");
		const { owner } = stored(under);
		rewrite(under, { type: 5, source: "machines", records: ["one.example.net.", "two.example.net."], key: `${owner}|5|null|machines` });
		const alias = await save(GOOD, "c", { type: 5, records: ["other.example.net."] });
		const bad = await save(GOOD, "bad");
		rewrite(bad, { name: UNREADABLE, owner });
		await h.barrier();
		const change = { op: "delete", rrset: { zone: GOOD, id: alias, name: `c.${GOOD}`, type: 5 } };
		expect(await said(h.t.api.zones.visibility({ zone: GOOD, change })), "U13 the draft").toBe("CNAME_MULTIPLE");
		expect(await said(h.t.actions.act("zones.record.remove", [{ id: alias, type: "rrset" }], ADMIN)), "U13 the removal").toBe("CNAME_MULTIPLE");
	}, 120_000);

	it("row U14: it holds its place too when its zone can't be read either", async () => {
		const { good } = await twoZones();
		const bad = await save(GOOD, "t", { view: "guest" });
		rewrite(bad, { name: 5, zone: 5 });
		await h.barrier();
		expect(outcome(await resolveDry(replaceBoth)), "U14 the dry run").toEqual([
			[GOOD, ["BAD_ZONE"]],
			[OTHER, []]
		]);
		expect(await resolve(replaceBoth), "U14 the real run").toBe("BAD_ZONE");
		expect(stored(good).view, "U14 nothing written").toBe("office");
	}, 120_000);

	it("row U15: an import that would create a record in its place is refused by the dry run too, and a save there repairs it", async () => {
		await zone(GOOD);
		const bad = await unreadable();
		const text = [`$ORIGIN ${GOOD}`, "$TTL 3600", `@ SOA ${SOA.mname} ${SOA.rname} 1 ${SOA.refresh} ${SOA.retry} ${SOA.expire} ${SOA.minimum}`, "@ NS ns1.example.com.", 'bad TXT "new"'].join("\n") + "\n";
		const run = (dryRun) => h.t.actions.act("zones.import.file", [text, { name: GOOD, mode: "replace", dryRun }], ADMIN);
		const { errors } = (await run(true)).check;
		expect(errors.map((error) => [error.code, error.owner, error.type]), "U15 the dry run").toEqual([["BAD_ZONE", `bad.${GOOD}`, 16]]);
		expect(errors[0].message, "U15 which record").toContain(`record ${bad} in zone "${GOOD}"`);
		expect(await said(run(false)), "U15 the import").toBe("IMPORT_REFUSED");
		expect(await save(GOOD, "bad"), "U15 the save takes the same record").toBe(bad);
		expect(stored(bad).name, "U15 repaired").toBe(`bad.${GOOD}`);
	}, 120_000);
});
