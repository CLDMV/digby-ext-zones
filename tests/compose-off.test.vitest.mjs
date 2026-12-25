/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-off.test.vitest.mjs
 *	@Date: 2026-12-25T12:30:13-08:00 (1798230613)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T12:30:13-08:00 (1798230613)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#13, digby#66 in the app: `zones.off.preview` and the check's warning for a switched-off zone, on sqlite.
 * A stored record the rules refuse is made the way compose-bad-record does it: saved fine, then rewritten in the store.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";
import { heldNow } from "../src/lib/state.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const pkg = (name) => path.join(rummageDir, "packages", name);
const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const A = 1;
const NS = 2;
const TXT = 16;

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [pkg("rummage-ext-store"), pkg("rummage-ext-store-driver-sqlite")],
		store: "sqlite",
		app: "digby",
		actions: { transactions: true, effects: true, queue: true },
		overrides: { "digby.zones": { settings: { privateRanges: { default: ["10.0.0.0/8"] } } } }
	});
}, 300_000);
afterAll(() => t?.close());

const save = async (zone, name, type, records) => {
	const res = await t.api.zones.record.set({ zone, name, type, records });
	expect(res.status).toBe("applied");
	return res.record.id;
};

/** A primary zone with its apex NS. */
const primary = async (zone) => {
	const res = await t.api.zones.record.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
	expect(res.status).toBe("applied");
	await save(zone, zone, NS, ["ns1.example.com."]);
};

const switchOff = async (zone) => expect((await t.api.zones.record.set({ name: zone, disabled: true })).status).toBe("applied");

/** Rewrite a stored rrset past the validate leaf, its derived key with it. */
const rewrite = (id, patch) => {
	const found = t.storage.raw.prepare("SELECT data FROM store__records WHERE record_type = 'rrset' AND id = ?").get(id);
	const next = { ...JSON.parse(found.data), ...patch };
	next.key = `${next.owner}|${next.type}|${JSON.stringify(next.view ?? null)}|${next.source}`;
	t.storage.raw.prepare("UPDATE store__records SET data = ? WHERE record_type = 'rrset' AND id = ?").run(JSON.stringify(next), id);
};

const off = (zone) => t.api.zones.off.preview({ zone });
const warnings = async (zone) => (await t.api.zones.check(zone)).warnings.filter((warning) => warning.code === "ZONE_SWITCHED_OFF");

describe("zones.off.preview", () => {
	it("row H1: answers the warning, writes nothing and places no hold", async () => {
		const zone = "lan.example.org.";
		await primary(zone);
		await save(zone, `nas.${zone}`, A, ["10.0.10.1"]);
		const stored = await t.api.zones.get(zone);
		const holds = heldNow().map((hold) => hold.number);
		const out = await off("LAN.example.org.");
		expect(out, "H1: the warning").toEqual({
			zone,
			warnings: [
				{
					code: "ZONE_SWITCHED_OFF",
					reason: "PRIVATE",
					above: null,
					seconds: 3600,
					message:
						"These names are then looked up on the internet. Names that only exist at home, like nas.lan.example.org, leave your network that way, and your devices are usually told that they don't exist. Devices keep the addresses they already have, for up to 1 hour. After you switch the zone on again, they can take about a minute to notice."
				}
			]
		});
		expect(await t.api.zones.get(zone), "H1: nothing written").toEqual(stored);
		expect(
			heldNow().filter((hold) => !holds.includes(hold.number)),
			"H1: no hold"
		).toEqual([]);
	});

	it("row H2: reads what the zone above delegates from the store", async () => {
		await primary("example.com.");
		await save("example.com.", "sub.lan.example.com.", NS, ["ns1.example.net."]);
		await primary("lan.example.com.");
		const [warning] = (await off("lan.example.com.")).warnings;
		expect([warning.reason, warning.above], "H2: delegated").toEqual(["DELEGATED", "example.com."]);
		expect(warning.message).toContain("All others are answered from your zone example.com. Devices keep");
	});

	it("row H3: null for a zone that isn't stored, and a malformed argument is refused", async () => {
		expect(await off("ghost.example.net."), "H3: not stored").toBeNull();
		for (const what of [undefined, {}, { zone: "" }, { zone: 5 }]) {
			await expect(t.api.zones.off.preview(what), `H3: ${JSON.stringify(what)}`).rejects.toMatchObject({ code: "invalid-request", field: "zone" });
		}
	});
});

describe("zones.check", () => {
	it("row H4: a switched-off zone carries the warning, last, beside the same ok and errors", async () => {
		const zone = "off.example.net.";
		await primary(zone);
		await save(zone, `www.${zone}`, A, ["203.0.113.9"]);
		await save(zone, `alias.${zone}`, 5, [`missing.${zone}`]);
		const before = await t.api.zones.check(zone);
		await switchOff(zone);
		const after = await t.api.zones.check(zone);
		const [warning] = (await off(zone)).warnings;
		expect(after.warnings, "H4: last").toEqual([...before.warnings, warning]);
		expect([warning.reason, after.ok, after.errors]).toEqual(["PUBLIC", before.ok, before.errors]);
	});

	it("row H5: a zone that is on carries none", async () => {
		const zone = "on.example.net.";
		await primary(zone);
		expect(await warnings(zone), "H5: on").toEqual([]);
	});

	it("row H6: a switched-off zone the compiler refuses keeps its errors and is warned about, as private", async () => {
		const zone = "refused.example.net.";
		await primary(zone);
		await save(zone, `nas.${zone}`, A, ["10.0.10.1"]);
		const bad = await save(zone, `*.${zone}`, TXT, ['"seed"']);
		// Switched off first: the save refuses any write over records the rules refuse.
		await switchOff(zone);
		rewrite(bad, { type: NS, records: ["ns1.example.com."] });
		const report = await t.api.zones.check(zone);
		expect([report.ok, report.errors.map((error) => error.code)]).toEqual([false, ["BAD_WILDCARD"]]);
		const [warning] = (await off(zone)).warnings;
		expect(warning.reason, "H6: private").toBe("PRIVATE");
		expect(report.warnings.at(-1), "H6: in check").toEqual(warning);
	});

	it("row H7: a stored record that can't be read stops neither leaf", async () => {
		const zone = "unread.example.net.";
		await primary(zone);
		const bad = await save(zone, `www.${zone}`, A, ["203.0.113.9"]);
		await save(zone, `mail.${zone}`, A, ["203.0.113.10"]);
		await switchOff(zone);
		rewrite(bad, { records: ["not-an-address"] });
		const report = await t.api.zones.check(zone);
		expect(report.errors.map((error) => error.code)).toEqual(["BAD_RECORD"]);
		const [warning] = (await off(zone)).warnings;
		// The other address can be read, and it is public.
		expect(warning.reason).toBe("PUBLIC");
		expect(report.warnings.at(-1), "H7: in check").toEqual(warning);
	});
});
