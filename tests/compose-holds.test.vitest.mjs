/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-holds.test.vitest.mjs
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
 * @fileoverview The privacy switch over the composed host, with the real server and transactions (CLDMV/digby#13, section 4.7;
 * rows 9.22, 9.23, 9.27 and the record write of 9.32). There is no listener yet, so "a query from outside" is the server's own
 * index with the engine's `answer`. The pass queue is held before each save, so the host's own 250 ms timer can't compile and
 * push before the state right after the save is read; the gate is let go afterwards and the pass and push are waited for.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { UUID } from "@cldmv/rummage/uuid";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { enqueue } from "../src/lib/compile-run.mjs";
import { complete } from "../src/lib/state.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
const serverDir = path.dirname(req.resolve("@cldmv/digby-ext-server/package.json"));
const serverState = await import(pathToFileURL(path.join(serverDir, "src", "lib", "state.mjs")).href);
const engine = await import(pathToFileURL(path.join(serverDir, "src", "lib", "engine", "answer.mjs")).href);
const helpers = await import(pathToFileURL(path.join(serverDir, "tests", "helpers", "s3-zones.mjs")).href);

const CHANGED_JOB = "digby-ext-zones.compile.changed";
const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
const SOA = {
	mname: "ns1.example.com.",
	rname: "host.example.com.",
	serial: 2026120100,
	refresh: 7200,
	retry: 900,
	expire: 1209600,
	minimum: 3600
};
const RANGES = ["10.0.10.0/24"];
const uuid = () => UUID.TB().toString();

const SWITCH = "priv.example.com.";
const AUTO = "auto.example.net.";

let t;
const ids = {};
beforeAll(async () => {
	t = await composeTestHost({
		ext: new URL("..", import.meta.url),
		packages: [storeDir, sqliteDir, serverDir],
		store: "sqlite",
		app: "digby",
		actions: { transactions: true, effects: true, queue: true },
		overrides: { "digby.zones": { settings: { privateRanges: { default: RANGES } } } }
	});
	for (const zone of [SWITCH, AUTO]) {
		const made = await t.api.zones.record.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
		ids[zone] = made.record.id;
		await t.api.zones.record.set({ zone, name: zone, type: 2, records: [{ target: "ns1.example.com." }] });
		const www = await t.api.zones.record.set({ zone, name: `www.${zone}`, type: 1, records: [{ address: "203.0.113.9" }] });
		ids[`www.${zone}`] = www.record.id;
		await t.api.zones.record.set({ zone, name: `lan.${zone}`, type: 1, records: [{ address: "10.0.10.5" }] });
	}
	await tickUntilComplete();
	await pushed();
}, 300_000);
afterAll(() => t?.close());

const index = () => serverState.current("zones");
const heldOf = (zone) => index()?.zones.get(zone)?.held ?? null;
const barrier = () => t.api.zones.recompile();
const applyAs = (mutation) => t.as(ADMIN).invoke("records.apply", { opId: uuid(), ...mutation });

async function tickUntilComplete() {
	await expect
		.poll(
			async () => {
				await t.scheduler.run(CHANGED_JOB);
				return complete();
			},
			{ timeout: 20_000, interval: 50 }
		)
		.toBe(true);
}

/** The pass and the push that follows it, both done: the server holds what zones compiled last. */
async function pushed() {
	await t.scheduler.run(CHANGED_JOB);
	await barrier();
}

/** What a client asks the engine's `answer` for: `where` is `lan` or `outside`. */
function ask(where, name, type = helpers.T.A) {
	const who = where === "lan" ? helpers.client() : helpers.outside();
	const result = engine.answer({ zones: index() }, who, { name, type, class: 1 }, helpers.options({ recurse: false }));
	return { rcode: result.rcode, answers: helpers.lines(result.answers) };
}
const OK = 0;
const SERVFAIL = 2;
const REFUSED = 5;
const hasAddress = (out, address) => out.answers.some((line) => line.endsWith(` A ${address}`));

/** Hold the pass queue; the returned function lets it go. */
function holdQueue() {
	let go;
	const gate = new Promise((resolve) => (go = resolve));
	void enqueue(() => gate);
	return go;
}

/** Fire the job and the barrier until the zone's hold has ended, with a deadline. */
const untilEnded = (zone) =>
	expect
		.poll(
			async () => {
				await t.scheduler.run(CHANGED_JOB);
				await barrier();
				return heldOf(zone);
			},
			{ timeout: 30_000, interval: 100 }
		)
		.toBe(null);

describe("the privacy switch over the composed host (rows 9.22, 9.23, 9.32)", () => {
	it("9.22 before the save the address goes out; right after the save outside gets SERVFAIL and the LAN the address; after the next pass and push the zone is absent outside", async () => {
		const name = `www.${SWITCH}`;
		expect(hasAddress(ask("outside", name), "203.0.113.9")).toBe(true);
		const go = holdQueue();
		try {
			const saved = await applyAs({ recordType: "zone", op: "update", id: ids[SWITCH], fields: { visibility: "private" } });
			expect(saved).toBeTruthy();
			// The save has returned: nothing has compiled yet, and the old address must not go outside.
			expect(heldOf(SWITCH)).toBe("outside");
			const outside = ask("outside", name);
			expect(outside.rcode).toBe(SERVFAIL);
			expect(outside.answers).toEqual([]);
			expect(hasAddress(ask("lan", name), "203.0.113.9")).toBe(true);
		} finally {
			go();
		}
		await untilEnded(SWITCH);
		const after = ask("outside", name);
		expect(after.rcode).toBe(REFUSED);
		expect(after.answers).toEqual([]);
		expect(hasAddress(ask("lan", name), "203.0.113.9")).toBe(true);
	});

	it("9.23 the same save in a batch that is refused later rolls back: the old version is there for everyone again", async () => {
		const name = `www.${AUTO}`;
		const go = holdQueue();
		try {
			const out = await applyAs({
				recordType: "zone",
				op: "batch",
				items: [
					{ op: "update", id: ids[AUTO], fields: { visibility: "private" } },
					{ op: "update", id: ids[AUTO], fields: { defaultTtl: -1 } }
				]
			}).then(
				() => "applied",
				(err) => err?.code ?? "refused"
			);
			expect(out).not.toBe("applied");
		} finally {
			go();
		}
		await expect.poll(() => heldOf(AUTO), { timeout: 30_000, interval: 50 }).toBe(null);
		expect(hasAddress(ask("outside", name), "203.0.113.9")).toBe(true);
		expect(hasAddress(ask("lan", name), "203.0.113.9")).toBe(true);
	});

	it("9.32 the last public address of an automatic zone is deleted: outside gets SERVFAIL right after the save, then the zone is absent; the LAN is served throughout", async () => {
		const name = `www.${AUTO}`;
		const go = holdQueue();
		try {
			await applyAs({ recordType: "rrset", op: "delete", id: ids[name] });
			expect(heldOf(AUTO)).toBe("outside");
			expect(ask("outside", `lan.${AUTO}`).rcode).toBe(SERVFAIL);
			expect(ask("lan", `lan.${AUTO}`).rcode).toBe(OK);
		} finally {
			go();
		}
		await untilEnded(AUTO);
		expect(ask("outside", `lan.${AUTO}`).rcode).toBe(REFUSED);
		expect(hasAddress(ask("lan", `lan.${AUTO}`), "10.0.10.5")).toBe(true);
	});
});

describe("the app's own configuration (row 9.27)", () => {
	it("9.27 digby's rummage.config.mjs has actions.transactions on", () => {
		const text = readFileSync(path.resolve(path.dirname(serverDir), "digby", "src", "rummage.config.mjs"), "utf8");
		expect(text).toMatch(/actions:\s*\{[^}]*transactions:\s*true/);
	});
});
