/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-push.test.vitest.mjs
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
 * @fileoverview The push, composed with the REAL server (CLDMV/digby#13, section 4.6; rows 9.6, 9.7, 9.17, 9.41): the real
 * ext-host boots zones, wire and the server, the compile jobs are fired by name, and what zones pushed is read back from the
 * server's own pointer. The server's intake is the real one, so a container it would refuse fails here. The tests run in
 * order and share the host. A push that is queued is waited for by a recompile that comes behind it in the same queue.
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
// The server's own pointer; this package's own queue and state come in by the static imports the other composed suites use.
const serverState = await import(pathToFileURL(path.join(serverDir, "src", "lib", "state.mjs")).href);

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
const RANGES = ["192.0.2.0/24"];

let t;
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir, serverDir],
		store: "memory",
		app: "digby",
		overrides: { "digby.zones": { settings: { privateRanges: { default: RANGES } } } }
	});
	for (const [name, address] of [
		["lan.example.com.", "192.0.2.5"],
		["example.net.", "203.0.113.9"]
	]) {
		await t.api.zones.record.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600 });
		await t.api.zones.record.set({ zone: name, name, type: 2, records: [{ target: "ns1.example.com." }] });
		await t.api.zones.record.set({ zone: name, name: `www.${name}`, type: 1, records: [{ address }] });
	}
}, 300_000);
afterAll(() => t?.close());

const index = () => serverState.current("zones");
/** The names the server serves: its index also holds the failed zones, closed. */
const served = () =>
	[...index().zones]
		.filter(([, zone]) => zone.closed === null)
		.map(([key]) => key)
		.sort();
/** A recompile queues behind a push that is queued already, so when it returns that push is done. */
const barrier = () => t.api.zones.recompile();

/** Fire the job until its pass has run to its end: the debounce window is real time, so poll with a deadline. */
async function tickUntilComplete() {
	const deadline = Date.now() + 15_000;
	while (!complete()) {
		if (Date.now() > deadline) throw new Error("the tick never finished a full pass");
		await t.scheduler.run(CHANGED_JOB);
		if (!complete()) await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

describe("the push over the composed host", () => {
	it("9.17 the job answers a promise that settles when its pass does, and nothing goes out before that pass has ended", async () => {
		let release;
		const held = new Promise((resolve) => (release = resolve));
		void enqueue(() => held);
		// The tick enqueues its pass only once its debounce window has passed: fire it until the answer is a promise that waits.
		const deadline = Date.now() + 15_000;
		let waiting = null;
		while (!waiting) {
			if (Date.now() > deadline) throw new Error("the tick never queued a pass");
			const answer = t.scheduler.run(CHANGED_JOB);
			let settled = false;
			void answer.then(() => (settled = true));
			await new Promise((resolve) => setImmediate(resolve));
			if (!settled) waiting = answer;
			else await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(complete()).toBe(false);
		expect(index()).toBe(null);
		release();
		await waiting;
		expect(complete()).toBe(true);
	});

	it("9.6 the push goes out on the run after the one whose pass finished: the server holds the pushed zones", async () => {
		await tickUntilComplete();
		await t.scheduler.run(CHANGED_JOB);
		await barrier();
		const pushed = index();
		expect(pushed).not.toBe(null);
		expect(served()).toEqual(["example.net.", "lan.example.com."]);
	});

	it("9.7 a recompile with private ranges set: the private zone stays private in the pushed set", async () => {
		await barrier();
		await t.scheduler.run(CHANGED_JOB);
		await barrier();
		const pushed = index();
		expect(pushed.zones.get("lan.example.com.").hidden).toBe(true);
		expect(pushed.zones.get("example.net.").hidden).toBe(false);
	});

	it("9.41 a zone stored as `my home.` beside a good one: both are in the server's zones", async () => {
		await t.api.zones.record.set({ name: "my home.", kind: "primary", soa: SOA, defaultTtl: 3600 });
		await t.api.zones.record.set({ zone: "my\\032home.", name: "my home.", type: 2, records: [{ target: "ns1.example.com." }] });
		await barrier();
		await t.scheduler.run(CHANGED_JOB);
		await barrier();
		expect(served()).toEqual(["example.net.", "lan.example.com.", "my\\032home."]);
	});
});
