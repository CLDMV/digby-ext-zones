/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/aside-page.test.vitest.mjs
 *	@Date: 2026-12-24T00:00:00-08:00 (1798099200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-24T00:00:00-08:00 (1798099200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77, slice 2b: the zones page over the composed host, looked at by an administrator. The row
 * numbers are the design's (section 14). Every row starts from an empty store and uses zone names of its own.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { render } from "../src/view/zones/main.mjs";
import manifest from "../rummage.manifest.mjs";
import { ADMIN, COMMAND, NOTE, REASON, TEXT, cardElements, cards, notices, shows, startRig, waitFor } from "./helpers/page-rig.mjs";
import { EXPECTED, twoBadRecords, withoutDetails } from "./helpers/page-fixture.mjs";

const A = 1;
const CNAME = 5;
const NS = 2;

let rig;
beforeAll(async () => {
	rig = await startRig();
}, 300_000);
beforeEach(async () => {
	await rig.wipe();
}, 120_000);
afterEach(() => rig.closeAll());
afterAll(() => rig?.stop());

const names = (page) => cards(page).map((card) => card.fields.Name);
const notesOf = (page) => cards(page).map((card) => [card.fields.Name, card.fields.For, card.fields.Note ?? ""]);
const listed = () => rig.h.t.api.zones.aside.list();

/** The page is open and shows the one bad record of `zone`. */
async function openOnOne(zone) {
	await rig.zone(zone);
	await rig.bad(zone);
	await rig.pass();
	const page = await rig.open();
	await shows(page, names, [`t.${zone}`], "the page shows the record");
	await shows(page, notices, [TEXT.broken(1)], "the page says one record is set aside");
	return page;
}

describe("what the page shows", () => {
	it("row P1: two bad records: two cards with reason, name, type, zone, view and message, and the text on top", async () => {
		const zone = "p1.example.com.";
		await rig.zone(zone);
		await rig.bad(zone, `a.${zone}`, { view: "lan" });
		const value = await rig.save(zone, `b.${zone}`, A, [{ address: "10.0.10.7" }]);
		rig.rewrite(value, { records: ["not-an-address"] });
		await rig.pass();
		const messages = new Map((await listed()).map((row) => [row.owner, row.message]));
		expect([...messages.keys()].sort(), "both records are set aside").toEqual([`a.${zone}`, `b.${zone}`]);
		const page = await rig.open();
		await shows(
			page,
			cards,
			[
				{ title: REASON.ttl, fields: { Name: `a.${zone}`, Type: "TXT", Zone: zone, For: "only: lan", Details: messages.get(`a.${zone}`) } },
				{ title: REASON.record, fields: { Name: `b.${zone}`, Type: "A", Zone: zone, For: "all devices", Details: messages.get(`b.${zone}`) } }
			],
			"P1 cards"
		);
		await shows(page, notices, [TEXT.broken(2), TEXT.heldZone("p1.example.com")], "P1 text on top");
		expect(page.querySelector('[role="list"]').getAttribute("aria-label"), "P1 the list's label").toBe(page.querySelector("h1").textContent);
		expect(page.querySelector(".zones-aside__later").textContent).toBe(TEXT.later);
	}, 120_000);

	it("row P2: no bad record: the page says so and shows no card", async () => {
		await rig.zone("p2.example.com.");
		await rig.pass();
		const page = await rig.open();
		await shows(page, notices, [TEXT.none], "P2 text on top");
		expect(cards(page), "P2 cards").toEqual([]);
		expect(page.querySelector('[role="list"]').hidden, "P2 the empty list is hidden").toBe(true);
	}, 120_000);

	it("row P3: one record repaired while the page is open: its card goes, the other stays the same element", async () => {
		const zone = "p3.example.com.";
		await rig.zone(zone);
		const first = await rig.bad(zone, `a.${zone}`);
		await rig.bad(zone, `b.${zone}`);
		await rig.pass();
		const page = await rig.open();
		await shows(page, names, [`a.${zone}`, `b.${zone}`], "P3 both cards");
		const kept = cardElements(page)[1];
		rig.rewrite(first, { ttl: 300 });
		await rig.pass();
		await shows(page, names, [`b.${zone}`], "P3 the repaired card is gone");
		await shows(page, notices, [TEXT.broken(1)], "P3 text on top");
		expect(cardElements(page)[0] === kept, "P3 the other card is the same element").toBe(true);
	}, 120_000);

	it("row P7: markup in a value, name, view or source is text on the page", async () => {
		const zone = "p7.example.com.";
		await rig.zone(zone);
		const name = `<img src=x onerror=a>.${zone}`;
		await rig.bad(zone, `n.${zone}`, { name });
		await rig.bad(zone, `v.${zone}`, { view: "<img src=x onerror=b>" });
		await rig.bad(zone, `s.${zone}`, { source: "<img src=x onerror=c>" });
		const value = await rig.save(zone, `w.${zone}`, A, [{ address: "10.0.10.7" }]);
		rig.rewrite(value, { records: ["<img src=x onerror=d>"] });
		await rig.pass();
		const page = await rig.open();
		await waitFor(() => cards(page).length === 4);
		expect(page.querySelector("img"), "P7 no element is made of a stored value").toBe(null);
		const shown = cards(page).map((card) => card.fields);
		expect(shown.map((fields) => fields.Name), "P7 the name as text").toContain(name);
		expect(shown.map((fields) => fields.For), "P7 the view as text").toContain("only: <img src=x onerror=b>");
		expect(shown.map((fields) => fields["Added by"] ?? ""), "P7 the source as text").toContain("<img src=x onerror=c>. Repair it there, or it comes back.");
	}, 120_000);

	it("row P8: a turning character and a written escape stay apart, and a long value is cut without half an escape", async () => {
		const zone = "p8.example.com.";
		await rig.zone(zone);
		await rig.bad(zone, `a.${zone}`, { source: "a\u202eb" });
		await rig.bad(zone, `b.${zone}`, { source: "a\\u{202e}b" });
		await rig.bad(zone, `c.${zone}`, { source: `x${"\u202e".repeat(5000)}` });
		await rig.pass();
		const page = await rig.open();
		await waitFor(() => cards(page).length === 3);
		const sources = cards(page).map((card) => (card.fields["Added by"] ?? "").replace(". Repair it there, or it comes back.", ""));
		expect(sources.slice(0, 2), "P8 escaped and told apart").toEqual(["a\\u{202e}b", "a\\\\u{202e}b"]);
		// The cut mark is Digby's own and stays readable.
		expect(sources[2], "P8 cut between two escapes").toBe(`x${"\\u{202e}".repeat(1999)}... (cut)`);
	}, 120_000);

	it("row P9: an administrator sees the cards and no button", async () => {
		await twoBadRecords(rig);
		const page = await rig.open();
		await shows(page, (at) => cards(at).map(withoutDetails), EXPECTED, "P9 cards");
		expect(page.querySelectorAll('button, [role="button"]').length, "P9 no button").toBe(0);
	}, 120_000);

	it("row P11: a switched-off zone, a sourced record, a hidden one, an alias and a name server each get their note", async () => {
		const zone = "p11.example.com.";
		const off = "off.p11.example.net.";
		await rig.zone(off);
		await rig.bad(off);
		await rig.h.set({ name: off, kind: "primary", soa: { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600, disabled: true });
		await rig.zone(zone);
		// An A record another source wrote, hidden by the one typed by hand.
		await rig.save(zone, `db.${zone}`, A, [{ address: "10.0.10.8" }]);
		const sourced = await rig.save(zone, `db2.${zone}`, A, [{ address: "10.0.10.9" }]);
		rig.rewrite(sourced, { name: `db.${zone}`, source: "machines", ttl: -1 });
		// An alias beside an address.
		await rig.save(zone, `web.${zone}`, A, [{ address: "10.0.10.10" }]);
		const alias = await rig.save(zone, `web2.${zone}`, CNAME, [{ target: "other.example.com." }]);
		rig.rewrite(alias, { name: `web.${zone}` });
		// A name server below the zone, and one of the zone's own for one group of devices.
		const below = await rig.save(zone, `sub.${zone}`, NS, [{ target: "ns1.example.com." }]);
		rig.rewrite(below, { ttl: -1 });
		const own = await rig.save(zone, `tmp.${zone}`, NS, [{ target: "ns1.example.com." }]);
		rig.rewrite(own, { name: zone, view: "lan", ttl: -1 });
		await rig.pass();
		const page = await rig.open();
		await shows(
			page,
			notesOf,
			[
				[`t.${off}`, "all devices", NOTE.off],
				[`db.${zone}`, "all devices", NOTE.instead],
				[zone, "only: lan", ""],
				[`sub.${zone}`, "all devices", NOTE.ns],
				[`web.${zone}`, "all devices", NOTE.cname]
			],
			"P11 notes"
		);
		expect(cards(page)[1].fields["Added by"], "P11 the source").toBe("machines. Repair it there, or it comes back.");
		await shows(page, notices, [TEXT.broken(3)], "P11 only records with an effect are counted");
	}, 120_000);

	it("row P13: a pass that changes nothing announces nothing", async () => {
		await rig.zone("p13.example.com.");
		await rig.bad("p13.example.com.");
		await rig.pass();
		// Without an announcement at all (the code before this change) there is nothing to wait for.
		await waitFor(() => rig.calls.length > 0);
		await rig.h.quiet();
		const before = rig.calls.length;
		await rig.pass();
		for (let i = 0; i < 3; i++) await rig.h.fire();
		expect(rig.calls.length, "P13 announcements after passes that changed nothing").toBe(before);
	}, 120_000);

	it("row P14: a long name and a long message stand whole on the page, as values of fields", async () => {
		const zone = "p14.example.com.";
		await rig.zone(zone);
		const name = "a".repeat(255);
		await rig.bad(zone, `n.${zone}`, { name });
		await rig.bad(zone, `m.${zone}`, { ttl: "t".repeat(1000) });
		await rig.pass();
		const messages = new Map((await listed()).map((row) => [row.owner, row.message]));
		expect(messages.get(`m.${zone}`).length, "the message is long").toBeGreaterThan(1000);
		const page = await rig.open();
		await shows(
			page,
			(at) => cards(at).map((card) => [card.title, card.fields.Name, card.fields.Details]),
			[
				[REASON.owner, name, messages.get(name)],
				[REASON.ttl, `m.${zone}`, messages.get(`m.${zone}`)]
			],
			"P14 titles, names and messages"
		);
	}, 120_000);

	it("row N4: a zone switched off while the page is open: the card says so", async () => {
		const zone = "n4.example.com.";
		const page = await openOnOne(zone);
		await rig.announced();
		await rig.h.set({ name: zone, kind: "primary", soa: { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 }, defaultTtl: 3600, disabled: true });
		await rig.pass();
		await shows(page, notesOf, [[`t.${zone}`, "all devices", NOTE.off]], "N4 the card says the zone is off");
		await shows(page, notices, [TEXT.quiet(1)], "N4 text on top");
	}, 120_000);

	it("row N5: a zone with set-aside records deleted: its cards go", async () => {
		const zone = "n5.example.com.";
		const id = await rig.zone(zone);
		await rig.bad(zone);
		await rig.pass();
		const page = await rig.open();
		await shows(page, names, [`t.${zone}`], "N5 the card");
		await rig.h.t.actions.act("zones.record.remove", [{ id, type: "zone" }], ADMIN);
		await rig.pass();
		await shows(page, names, [], "N5 the cards are gone");
		await shows(page, notices, [TEXT.none], "N5 text on top");
	}, 120_000);

	it("row N7: one zone can't be checked and no record is set aside: a line names it", async () => {
		const zone = "n7.example.com.";
		await rig.pass();
		const page = await rig.open();
		await shows(page, notices, [TEXT.none], "N7 before");
		rig.h.ctl.failWrite = rig.h.isServing;
		await rig.zone(zone);
		await rig.pass();
		await shows(page, notices, [TEXT.noneKnown, TEXT.unchecked("n7.example.com")], "N7 the zone that couldn't be checked");
		rig.h.ctl.failWrite = null;
	}, 120_000);

	it("row N9: the manifest declares the live state, and what reads it is a registered command", async () => {
		expect(manifest.state, "N9 the manifest's state").toEqual({ "zone-aside": { scope: "org", read: COMMAND } });
		const answer = await rig.h.t.as(ADMIN).invoke(manifest.state["zone-aside"].read);
		expect(answer, "N9 the command answers the state").toEqual({ id: "aside", ready: true, failing: false, unchecked: [], held: [], rows: [] });
	}, 120_000);

	it("row N3: the connection is lost with cards on the page: they stay, a line says so until it is back", async () => {
		const zone = "n3.example.com.";
		const page = await openOnOne(zone);
		rig.r.setOnline(false);
		await shows(page, notices, [TEXT.broken(1), TEXT.offline], "N3 offline");
		expect(names(page), "N3 the cards stay").toEqual([`t.${zone}`]);
		rig.r.setOnline(true);
		await shows(page, notices, [TEXT.broken(1)], "N3 back online");
	}, 120_000);

	it("row N15: a record outside the zone and a bad one of type SOA are not counted and take no other's place", async () => {
		const zone = "n15.example.com.";
		await rig.zone(zone);
		await rig.bad(zone, `o.${zone}`, { name: "host.example.net." });
		await rig.bad(zone, `s.${zone}`, { name: zone, type: 6 });
		await rig.pass();
		const page = await rig.open();
		await shows(
			page,
			(at) => cards(at).map((card) => [card.fields.Name, card.fields.Type, card.fields.Note]),
			[
				["host.example.net.", "TXT", NOTE.nothing],
				[zone, "SOA", NOTE.nothing]
			],
			"N15 notes"
		);
		await shows(page, notices, [TEXT.quiet(2)], "N15 neither is counted");
	}, 120_000);

	it("row P16: a public address outside the zone holds the zone for devices outside: the page says so, not that nothing is missing", async () => {
		const zone = "p16.example.com.";
		await rig.zone(zone);
		await rig.bad(zone, `o.${zone}`, { name: "host.example.net.", type: A, records: ["203.0.113.9"] });
		await rig.pass();
		const page = await rig.open();
		await shows(page, notices, [TEXT.held(1), TEXT.heldZone("p16.example.com")], "P16 text on top");
		expect(cards(page).map((card) => [card.fields.Name, card.fields.Note ?? ""]), "P16 the card doesn't say that nothing else is affected").toEqual([["host.example.net.", ""]]);
	}, 120_000);

	it("row Q1: the announcement names the state and no scope, nothing else", async () => {
		const zone = "q1.example.com.";
		await rig.zone(zone);
		await rig.pass();
		rig.calls.length = 0;
		await rig.bad(zone);
		await rig.pass();
		await waitFor(() => rig.calls.length > 0);
		expect(rig.calls.length, "Q1 the change was announced").toBeGreaterThan(0);
		expect(
			rig.calls.map((call) => call.args),
			"Q1 what was announced"
		).toEqual(rig.calls.map(() => ["zone-aside", { scopeId: "" }]));
	}, 120_000);

	it("row N12: a closed page leaves no watch and no listener behind", async () => {
		const zone = "n12.example.com.";
		const page = await openOnOne(zone);
		rig.close(page);
		await rig.bad(zone, `u.${zone}`);
		await rig.pass();
		// A page opened now shows the change once it has reached this device, so the closed one would have it too.
		await shows(await rig.open(), names, [`t.${zone}`, `u.${zone}`], "N12 an open page has the change");
		rig.r.setOnline(false);
		rig.r.setOnline(true);
		expect(names(page), "N12 the closed page was not written to").toEqual([`t.${zone}`]);
		// What the page took, and what its mount was handed to close it with.
		const open = new Set();
		const taken = (kind) => () => {
			const off = () => open.delete(off);
			off.kind = kind;
			open.add(off);
			return off;
		};
		const element = (tag = "div") => Object.assign(document.createElement(tag), { setText: () => {}, setTone: () => {}, setVisible: () => {} });
		const ctx = {
			ui: { pageHeader: () => element(), notice: () => element(), card: () => element(), fieldGrid: () => element() },
			data: { watch: taken("watch"), query: async () => [] },
			net: { isOnline: () => true, onChange: taken("onChange") },
			i18n: { t: (key) => key }
		};
		const subscriptions = [];
		render(element(), ctx, { subscriptions });
		expect([...open].map((off) => off.kind).sort(), "N12 the page watches and listens").toEqual(["onChange", "watch"]);
		for (const off of subscriptions) off();
		expect([...open].map((off) => off.kind), "N12 left after closing").toEqual([]);
	}, 120_000);

	// Last: the refusal drops the renderer's copy of the state.
	it("row N2: the read is refused while the page is open: the cards go and the list can't be read", async () => {
		const zone = "n2.example.com.";
		const page = await openOnOne(zone);
		const off = rig.r.stub(COMMAND, () => {
			throw Object.assign(new Error("refused"), { code: "PERMISSION_DENIED" });
		});
		await rig.bad(zone, `u.${zone}`);
		await rig.pass();
		await shows(page, notices, [TEXT.unread], "N2 text on top");
		expect(cards(page), "N2 the cards are gone").toEqual([]);
		off();
	}, 120_000);
});
