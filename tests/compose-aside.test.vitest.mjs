/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-aside.test.vitest.mjs
 *	@Date: 2026-12-23T21:57:51-08:00 (1798091871)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T21:57:51-08:00 (1798091871)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#77 in the app, with the real server, sqlite and transactions: what a client is answered for a
 * record set aside, switching zones off and on while a pass runs, and the API. A stored record becomes a refused one the way
 * a stricter rule leaves it: a record that is fine today is saved, then its stored row is rewritten straight in the store.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SERVFAIL, SOA, startHost } from "./helpers/holds-host.mjs";
import { enqueue } from "../src/lib/compile-run.mjs";
import { asideRows, asideStatus } from "../src/lib/aside-state.mjs";

const A = 1;
const NS = 2;
const NXDOMAIN = 3;

let h;
beforeAll(async () => {
	h = await startHost();
}, 300_000);
afterEach(() => h.reset());
afterAll(() => h?.t.close());

/** Save one rrset the ordinary way; returns its id. */
const save = async (zone, name, type, records) => (await h.set({ zone, name, type, records })).record.id;

/** Rewrite a stored rrset past the validate leaf. */
const rewrite = (id, patch) => {
	const db = h.t.storage.raw;
	const found = db.prepare("SELECT data FROM store__records WHERE record_type = 'rrset' AND id = ?").get(id);
	db.prepare("UPDATE store__records SET data = ? WHERE record_type = 'rrset' AND id = ?").run(JSON.stringify({ ...JSON.parse(found.data), ...patch }), id);
};

describe("what the server answers (the server relies on zones to leave private marks out)", () => {
	const zone = "served.example.com.";
	const names = [`pub.${zone}`, `priv.${zone}`, `unread.${zone}`, `x.sub.${zone}`];

	it("row 25: outside, a closed public address and a closed name server are errors, a private or unreadable address is no name", async () => {
		// www is public and lan private, so the zone is visible.
		await h.makeZone(zone);
		rewrite(await save(zone, `pub.${zone}`, A, [{ address: "198.51.100.7" }]), { ttl: -1 });
		rewrite(await save(zone, `priv.${zone}`, A, [{ address: "10.0.10.6" }]), { ttl: -1 });
		rewrite(await save(zone, `unread.${zone}`, A, [{ address: "10.0.10.7" }]), { records: ["not-an-address"] });
		rewrite(await save(zone, `sub.${zone}`, NS, [{ target: "ns1.example.com." }]), { ttl: -1 });
		await h.barrier();
		await h.until(
			async () => {
				await h.fire();
				return h.ask("lan", `unread.${zone}`).rcode;
			},
			SERVFAIL,
			{ timeout: 30_000, interval: 100 }
		);
		expect(names.map((name) => [name, h.ask("outside", name).rcode])).toEqual([
			[`pub.${zone}`, SERVFAIL],
			[`priv.${zone}`, NXDOMAIN],
			[`unread.${zone}`, NXDOMAIN],
			[`x.sub.${zone}`, SERVFAIL]
		]);
		expect(names.map((name) => [name, h.ask("lan", name).rcode])).toEqual(names.map((name) => [name, SERVFAIL]));
	}, 120_000);
});

describe("the API", () => {
	const zone = "api.example.com.";
	const clean = "clean.example.com.";

	it("row 51: the list, and the count on a zone's row, left out without a bad record", async () => {
		await h.makeZone(zone);
		await h.makeZone(clean);
		const id = await save(zone, `t.${zone}`, A, [{ address: "10.0.10.9" }]);
		rewrite(id, { ttl: -1 });
		await h.barrier();
		const listed = await h.t.api.zones.aside.list({ zone });
		expect(listed.map((row) => [row.zone, row.id, row.code])).toEqual([[zone, id, "BAD_TTL"]]);
		const all = await h.t.api.zones.aside.list();
		expect(all.filter((row) => row.zone === zone)).toEqual(listed);
		expect(await h.t.api.zones.aside.list({ zone: "unknown.example.com." })).toEqual([]);
		const rows = await h.t.api.zones.list();
		const of = (name) => rows.find((row) => row.name === name);
		expect([of(zone).aside, "aside" in of(clean)]).toEqual([1, false]);
		expect([(await h.t.api.zones.get(zone)).aside, "aside" in (await h.t.api.zones.get(clean))]).toEqual([1, false]);
	}, 120_000);
});

describe("zones switched off and on while a pass runs", () => {
	const zonesId = () =>
		h.t.hostEvents
			.filter((e) => e.event === "ext:activated")
			.map((e) => e.payload?.id)
			.find((x) => /(^|\.)zones$/.test(x ?? ""));

	/** A zone with a bad record, a pass of this activation waiting in the queue, and zones switched off and on behind it. */
	async function heldPass(zone) {
		await h.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
		await save(zone, zone, NS, [{ target: "ns1.example.com." }]);
		const id = await save(zone, `t.${zone}`, A, [{ address: "10.0.10.9" }]);
		rewrite(id, { ttl: -1 });
		await h.barrier();
		expect(asideRows(zone).map((row) => row.id)).toEqual([id]);
		// The saves above made the zone due now, and `recompile` leaves that on the tick's list. Let it run out first, so the pass that
		// waits below is a regular one: the pass of the due zones never says `failing`.
		await h.quiet();
		const first = h.holdQueue();
		await save(zone, `www.${zone}`, A, [{ address: "203.0.113.9" }]);
		const { done } = await h.queuePass();
		const ext = zonesId();
		expect(ext, "the ext-host activated zones under an id").toBeTruthy();
		expect((await h.t.setEnabled(ext, false)).ok).toBe(true);
		// Behind the old pass, ahead of anything the new activation asks for.
		const second = h.holdQueue();
		expect((await h.t.setEnabled(ext, true)).ok).toBe(true);
		// The new activation can take no hold until the server has accepted its first push, so a row ends only then.
		const started = async () => {
			const before = h.pushes.length;
			second();
			await h.nextPush(before);
		};
		return { first, started, done };
	}

	it("row 44: that pass writes nothing", async () => {
		const { first, started, done } = await heldPass("switched.example.com.");
		first();
		await done;
		expect([asideStatus().ready, asideRows()]).toEqual([false, []]);
		await started();
	}, 120_000);

	it("row 44: its rejection doesn't say the new activation is failing", async () => {
		const { first, started, done } = await heldPass("rejected.example.com.");
		h.ctl.failRead = () => true;
		first();
		await done.catch(() => {});
		expect([asideStatus().ready, asideStatus().failing]).toEqual([false, false]);
		h.ctl.failRead = null;
		await started();
	}, 120_000);
});
