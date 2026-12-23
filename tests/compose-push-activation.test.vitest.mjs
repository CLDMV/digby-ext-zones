/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-push-activation.test.vitest.mjs
 *	@Date: 2026-12-23T00:00:00-08:00 (1798012800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T00:00:00-08:00 (1798012800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview One id per activation, and an old pass that ends after the new activation (CLDMV/digby#13, section 4.6;
 * clause 5 and row 9.14), composed with the REAL server. The server remembers the activation of the last push it accepted
 * (`inspect().pushed` of its holds module), so the id zones hands over is read from the server, not guessed.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { enqueue } from "../src/lib/compile-run.mjs";
import { complete } from "../src/lib/state.mjs";

const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");
const serverDir = path.dirname(req.resolve("@cldmv/digby-ext-server/package.json"));
const serverState = await import(pathToFileURL(path.join(serverDir, "src", "lib", "state.mjs")).href);
const serverHolds = await import(pathToFileURL(path.join(serverDir, "src", "lib", "holds.mjs")).href);

const BOOT_JOB = "digby-ext-zones.compile.boot";
const CHANGED_JOB = "digby-ext-zones.compile.changed";
const SOA = {
	mname: "ns1.example.com.",
	rname: "host.example.com.",
	serial: 2026120100,
	refresh: 7200,
	retry: 900,
	expire: 1209600,
	minimum: 3600
};

let t;
beforeAll(async () => {
	t = await composeTestHost({ ext: new URL("..", import.meta.url), packages: [storeDir, serverDir], store: "memory", app: "digby" });
	await t.api.zones.record.set({ name: "example.net.", kind: "primary", soa: SOA, defaultTtl: 3600 });
	await t.api.zones.record.set({ zone: "example.net.", name: "example.net.", type: 2, records: [{ target: "ns1.example.com." }] });
}, 300_000);
afterAll(() => t?.close());

const pushed = () => serverHolds.inspect().pushed;
const zonesId = () =>
	t.hostEvents
		.filter((e) => e.event === "ext:activated")
		.map((e) => e.payload?.id)
		.find((x) => /(^|\.)zones$/.test(x ?? ""));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run the boot pass, then fire the job until the server has accepted the push of this activation. */
async function pushOnce(before) {
	await t.scheduler.run(BOOT_JOB);
	const deadline = Date.now() + 15_000;
	while (pushed() === before) {
		if (Date.now() > deadline) throw new Error("no push was accepted");
		await t.scheduler.run(CHANGED_JOB);
		await pause(50);
	}
	await t.api.zones.recompile(); // behind the queued push in the one queue: when it returns, that push is done
}

describe("an id per activation, and the old pass (clause 5, row 9.14)", () => {
	let first;
	it("clause 5 the server holds the id of the activation that pushed: a non-empty string", async () => {
		await pushOnce(null);
		first = pushed();
		expect(typeof first).toBe("string");
		expect(first.length).toBeGreaterThan(0);
		expect([...serverState.current("zones").zones].filter(([, zone]) => zone.closed === null).map(([key]) => key)).toEqual([
			"example.net."
		]);
	});

	it("clause 5 and 9.14 a pass of the old activation, ended after the new one began, finishes nothing of the new one; the new push carries a new id", async () => {
		const id = zonesId();
		expect(id, "the ext-host activated zones under an id").toBeTruthy();
		// A real pass of the old activation, held in the queue: dirty a zone, then fire the job until its answer waits.
		let release;
		const held = new Promise((resolve) => (release = resolve));
		void enqueue(() => held);
		await t.api.zones.record.set({ zone: "example.net.", name: "www.example.net.", type: 1, records: [{ address: "203.0.113.9" }] });
		const deadline = Date.now() + 15_000;
		let oldPass = null;
		while (!oldPass) {
			if (Date.now() > deadline) throw new Error("the tick never queued a pass");
			const answer = t.scheduler.run(CHANGED_JOB);
			let settled = false;
			void answer.then(() => (settled = true));
			await new Promise((resolve) => setImmediate(resolve));
			if (!settled) oldPass = answer;
			else await pause(50);
		}
		// Switched off and on while that pass is held: the new activation has a new epoch.
		expect((await t.setEnabled(id, false)).ok).toBe(true);
		expect((await t.setEnabled(id, true)).ok).toBe(true);
		for (let i = 0; i < 5; i++) {
			await t.scheduler.run(CHANGED_JOB);
			await pause(50);
		}
		expect(complete()).toBe(false);
		expect(pushed()).toBe(first); // nothing went out for the new activation, and the old one's pass is still held
		release();
		await oldPass;
		// The old pass has ended after the new activation began: it did not finish the new activation's first pass.
		// The push of the new activation goes out only after its own full pass, and it carries its own id.
		await pushOnce(first);
		expect(complete()).toBe(true);
		expect(pushed()).not.toBe(first);
		expect(pushed().length).toBeGreaterThan(0);
		expect(Object.keys(serverState.current("zones").zones.get("example.net.").snapshot.variants.all.nodes)).toContain("www.example.net.");
	});
});
