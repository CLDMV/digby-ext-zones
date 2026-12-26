/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones-join.test.vitest.mjs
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
 * @fileoverview Where the joined zones branches meet: the zone save, the switched-off warning and the import pre-check read
 * damaged rows (CLDMV/digby#120) as every other reader does, and a write is judged beside them as the next pass will (CLDMV/digby#77).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ADMIN, SOA, startHost } from "./helpers/holds-host.mjs";

const GOOD = "good.example.com.";
const CHILD = `sub.${GOOD}`;
const OTHER = "other.example.com.";
const LONG = `${"a".repeat(64)}.example.com.`;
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

/** Change a stored row past the validate leaf. */
function rewrite(type, id, patch) {
	const db = h.t.storage.raw;
	const found = db.prepare("SELECT data FROM store__records WHERE record_type = ? AND id = ?").get(type, id);
	db.prepare("UPDATE store__records SET data = ? WHERE record_type = ? AND id = ?").run(JSON.stringify({ ...JSON.parse(found.data), ...patch }), type, id);
}
const stored = (type, id) => JSON.parse(h.t.storage.raw.prepare("SELECT data FROM store__records WHERE record_type = ? AND id = ?").get(type, id).data);
const zone = async (name) => {
	const made = await h.set({ name, ...PRIMARY });
	await h.set({ zone: name, name, type: 2, records: [{ target: "ns1.example.com." }] });
	return made.record.id;
};
const save = async (name, host, extra = {}) => (await h.set({ zone: name, name: `${host}.${name}`, type: 16, records: ['"text"'], ...extra })).record.id;

describe("the joined zones branches", () => {
	it("row J1: a zone whose key is damaged, with a record set aside, is repaired by saving it under its name", async () => {
		const id = await zone(GOOD);
		const bad = await save(GOOD, "bad");
		rewrite("rrset", bad, { ttl: -1 });
		rewrite("zone", id, { key: OTHER });
		await h.barrier();
		await h.set({ id, name: GOOD, ...PRIMARY });
		await h.barrier();
		expect(stored("zone", id).key, "J1 repaired").toBe(GOOD);
		expect((await h.t.api.zones.aside.list({ zone: GOOD })).map((row) => [row.id, row.code]), "J1 the record stays set aside").toEqual([[bad, "BAD_TTL"]]);
	}, 120_000);

	it("row J2: the zone above with a damaged name is named by its key in the switched-off warning", async () => {
		const id = await zone(GOOD);
		await zone(CHILD);
		await h.barrier();
		rewrite("zone", id, { name: LONG });
		await h.barrier();
		const found = await h.t.api.zones.off.preview({ zone: CHILD });
		expect([found.warnings[0].reason, found.warnings[0].above], "J2").toEqual(["HOSTED", GOOD]);
	}, 120_000);

	it("row J3: a damaged NS record of the zone above still delegates in the switched-off warning", async () => {
		await zone(GOOD);
		const ns = await save(GOOD, "sub", { type: 2, records: [{ target: "ns1.example.net." }] });
		await zone(CHILD);
		// The pass remembers which records the zone above has: a read by zone misses the damaged one.
		await h.barrier();
		rewrite("rrset", ns, { zone: 5 });
		await h.barrier();
		const found = await h.t.api.zones.off.preview({ zone: CHILD });
		expect([found.warnings[0].reason, found.warnings[0].above], "J3").toEqual(["DELEGATED", GOOD]);
	}, 120_000);

	it("row J4: an import warns for a damaged record that it leaves, and for one that it removes", async () => {
		await zone(GOOD);
		const damaged = await save(GOOD, "u1");
		await h.barrier();
		const whole = await h.t.actions.act("zones.export.file", [GOOD], ADMIN);
		rewrite("rrset", damaged, { zone: 5 });
		await h.barrier();
		const without = await h.t.actions.act("zones.export.file", [GOOD], ADMIN);
		expect(without, "J4 the export leaves it out").not.toContain('"text"');
		const codes = async (text) => {
			const result = await h.t.actions.act("zones.import.file", [text, { name: GOOD, mode: "replace", dryRun: true }], ADMIN);
			expect(result.check.errors, "J4 no error").toEqual([]);
			return result.warnings.filter((warning) => warning.owner === `u1.${GOOD}`).map((warning) => warning.code);
		};
		expect(await codes(whole), "J4 the file has it").toEqual(["SET_ASIDE"]);
		expect(await codes(without), "J4 the file lacks it").toEqual(["REMOVES_SET_ASIDE"]);
	}, 120_000);

	/** What a call says: "accepted", or the code it is refused with. */
	const said = (call) =>
		call.then(
			() => "accepted",
			(err) => err?.code ?? String(err)
		);
	const draft = (op, rrset) => said(h.t.api.zones.visibility({ zone: GOOD, change: { op, rrset: { zone: GOOD, ...rrset } } }));

	it("row J6: a record that a damaged one would keep from being served is refused, and the damaged one can be repaired", async () => {
		await zone(GOOD);
		const ns = await save(GOOD, "sub", { type: 2, records: [{ target: "ns1.example.net." }] });
		const text = await save(GOOD, "u1");
		await h.barrier();
		rewrite("rrset", ns, { zone: 5 });
		// Its key is damaged too, so a save of the same name and type doesn't find it and makes a second record.
		rewrite("rrset", text, { zone: 5, key: "x" });
		await h.barrier();
		expect(await said(save(GOOD, "u1")), "J6 same name and type").toBe("BAD_ZONE");
		expect(await said(save(GOOD, "sub")), "J6 beside the NS").toBe("BAD_ZONE");
		expect(await draft("set", { name: CHILD, type: 16, records: ['"text"'] }), "J6 the draft").toBe("BAD_ZONE");
		expect(await said(h.set({ id: text, zone: GOOD, name: `u1.${GOOD}`, type: 16, records: ['"text"'] })), "J6 the repair").toBe("accepted");
		await h.barrier();
		expect((await h.t.api.zones.aside.list({ zone: GOOD })).map((row) => row.id), "J6 only the NS is left").toEqual([ns]);
	}, 120_000);

	it("row J7: a damaged CNAME stops neither another type at its name nor its own removal", async () => {
		await zone(GOOD);
		// A CNAME with two targets from another extension, under a good one that hides it.
		const under = await save(GOOD, "c");
		const { owner } = stored("rrset", under);
		rewrite("rrset", under, { type: 5, source: "machines", records: ["one.example.net.", "two.example.net."], key: `${owner}|5|null|machines` });
		const alias = await save(GOOD, "c", { type: 5, records: ["other.example.net."] });
		const alone = await save(GOOD, "d", { type: 5, records: ["other.example.net."] });
		await h.barrier();
		rewrite("rrset", alias, { zone: 5 });
		rewrite("rrset", alone, { zone: 5 });
		await h.barrier();
		expect(await said(save(GOOD, "d")), "J7 another type").toBe("accepted");
		const repair = h.set({ id: alone, zone: GOOD, name: `d.${GOOD}`, type: 5, records: ["other.example.net."] });
		expect(await said(repair), "J7 the repair is judged like any save").toBe("CNAME_COEXISTENCE");
		expect(await draft("delete", { id: alias, name: `c.${GOOD}`, type: 5 }), "J7 the draft").toBe("accepted");
		expect(await said(h.t.actions.act("zones.record.remove", [{ id: alias, type: "rrset" }], ADMIN)), "J7 the removal").toBe("accepted");
	}, 120_000);

	it("row J8: a view removal doesn't move a record to where a damaged one keeps it from being served", async () => {
		await zone(GOOD);
		const moved = await save(GOOD, "sub", { type: 1, records: ["203.0.113.9"], view: "office" });
		const ns = await save(GOOD, "sub", { type: 2, records: [{ target: "ns1.example.net." }] });
		await h.barrier();
		rewrite("rrset", ns, { zone: 5 });
		const input = { view: "office", resolutions: { [GOOD]: { replace: "guest" } } };
		const plan = await h.t.api.zones.view.resolve({ ...input, dryRun: true });
		expect(plan.zones.find((entry) => entry.zone === GOOD).refusals.map((refusal) => refusal.code), "J8 the dry run").toEqual(["BAD_ZONE"]);
		expect(await said(h.t.actions.act("zones.view.resolve", [input], ADMIN)), "J8 the real run").toBe("BAD_ZONE");
		expect(stored("rrset", moved).view, "J8 it stays").toBe("office");
	}, 120_000);

	it("row J9: a record whose zone is stored in capitals counts as a use of its view and is moved (CLDMV/digby#152)", async () => {
		await zone(GOOD);
		const moved = await save(GOOD, "t", { view: "office" });
		await h.barrier();
		rewrite("rrset", moved, { zone: GOOD.toUpperCase() });
		expect(await h.t.api.zones.view.references(), "J9 view.references").toEqual([{ view: "office", zones: [GOOD], forwards: [] }]);
		const input = { view: "office", resolutions: { [GOOD]: { replace: "guest" } } };
		const plan = await h.t.api.zones.view.resolve({ ...input, dryRun: true });
		expect(plan.zones.map((entry) => [entry.zone, entry.rrsets, entry.refusals]), "J9 the dry run").toEqual([[GOOD, 1, []]]);
		expect(await said(h.t.actions.act("zones.view.resolve", [input], ADMIN)), "J9 the real run").toBe("accepted");
		expect(stored("rrset", moved).view, "J9 it is moved").toBe("guest");
	}, 120_000);
});
