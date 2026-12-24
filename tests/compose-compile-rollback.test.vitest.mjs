/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-compile-rollback.test.vitest.mjs
 *	@Date: 2026-12-23T16:12:44-08:00 (1798071164)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T16:12:44-08:00 (1798071164)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#90 in the app: a compile pass whose action is rolled back is repeated in full. The pass runs as the
 * scheduler's tick, an action on sqlite with transactions on and a 3 s deadline. Two zones change; the pass writes the first zone's
 * serial inside the action and is held right before the second zone's, until the action's deadline has passed. The action is rolled
 * back (the deadline is one rollback that is not the conflict restart), neither serial is stored, and the scheduler's own retry
 * (no recompile, no new record write) must store BOTH: before the fix the zone that went well was off the tick's list and kept its
 * old serial.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost, scratchDir } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import { cpSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const pkg = (name) => path.join(rummageDir, "packages", name);
const root = fileURLToPath(new URL("..", import.meta.url));
const SOA = { mname: "ns1.example.net.", rname: "host.example.net.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
const CHANGED = "digby-ext-zones.compile.changed";
const ALPHA = "alpha.example.com.";
const BRAVO = "bravo.example.com.";
/** The action's deadline in this host. */
const ACTION_MS = 3000;
const DEADLINE = 25_000;
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `done()` until it is true or the deadline passes; `step()` runs between the checks. */
async function until(done, step, what) {
	const end = Date.now() + DEADLINE;
	while (!(await done())) {
		if (Date.now() > end) throw new Error(`${what}: not reached within ${DEADLINE} ms`);
		await step();
		await nap(25);
	}
}

const lines = [];
let warn;
beforeAll(() => {
	warn = console.warn;
	console.warn = (message) => lines.push(String(message));
});
afterAll(() => {
	console.warn = warn;
});

/** A copy of this package's tree, so the caller's identity is this package. */
function writeFixture(base) {
	const dir = path.join(base, "zones");
	mkdirSync(dir, { recursive: true });
	for (const name of readdirSync(root)) if (!["tmp", "tests", ".git", "node_modules"].includes(name)) cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
	symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
	return dir;
}

describe("a compile pass rolled back with its action is repeated in the app (CLDMV/digby#90)", () => {
	it("an action rolled back at its deadline after the first zone's serial write: the retry stores both serials", async () => {
		const data = scratchDir("zones90-data-");
		const fixture = scratchDir("zones90-fixture-");
		const t = await composeTestHost({
			ext: writeFixture(fixture),
			packages: [pkg("rummage-ext-store"), pkg("rummage-ext-store-driver-sqlite")],
			store: "sqlite",
			app: "digby",
			storage: { dir: data },
			actions: { observe: true, transactions: true, effects: true, deadlineMs: ACTION_MS }
		});
		try {
			const act = (leaf, ...input) => t.actions.act(`zones.${leaf}`, input, ADMIN);
			const live = (type) =>
				t.storage.raw
					.prepare("SELECT id, data FROM store__records WHERE record_type = ? AND deleted_at IS NULL")
					.all(type)
					.map((r) => ({ ...JSON.parse(r.data), id: r.id }));
			const serial = (name) => live("zone").find((z) => z.name === name)?.serial;
			const tick = () => t.scheduler.run(CHANGED).catch(() => {});
			for (const name of [ALPHA, BRAVO]) {
				await act("record.set", { name, kind: "primary", soa: SOA, defaultTtl: 3600 });
				await act("record.set", { zone: name, name, type: 2, records: [{ target: "ns1.example.net." }] });
				await act("record.set", { zone: name, name: `www.${name}`, type: 1, records: [{ address: "10.0.10.1" }] });
			}
			await until(() => Number.isInteger(serial(ALPHA)) && Number.isInteger(serial(BRAVO)), tick, "both zones compiled");
			await t.api.zones.recompile(); // everything saved so far is compiled and stored, so no later pass moves the serials
			const before = { alpha: serial(ALPHA), bravo: serial(BRAVO) };

			// Hold the SECOND serial write of a pass. The first one is written by then, inside the action.
			const state = { armed: false, updates: 0, first: null, reached: Promise.withResolvers(), go: Promise.withResolvers() };
			const hold = (repository) =>
				new Proxy(repository, {
					get(target, key) {
						const member = Reflect.get(target, key, target);
						if (typeof member !== "function") return member;
						return (...args) => {
							const [mutation] = args;
							if (!state.armed || key !== "applyMutation" || mutation?.op !== "upsert" || mutation?.recordType !== "zone") return member.apply(target, args);
							state.updates++;
							if (state.updates === 1) return (state.first = member.apply(target, args));
							if (state.updates !== 2) return member.apply(target, args);
							state.reached.resolve();
							return state.go.promise.then(() => member.apply(target, args));
						};
					}
				});
			const off = t.fault("store.partition", { answer: (partition) => ({ ...partition, repository: hold(partition.repository) }) });
			try {
				// Both zones change, so the next pass compiles both and writes two serials.
				await Promise.all([
					act("record.set", { zone: ALPHA, name: `api.${ALPHA}`, type: 1, records: [{ address: "10.0.10.2" }] }),
					act("record.set", { zone: BRAVO, name: `api.${BRAVO}`, type: 1, records: [{ address: "10.0.10.3" }] })
				]);
				state.armed = true;
				lines.length = 0;
				let reached = false;
				state.reached.promise.then(() => (reached = true));
				const runs = [];
				const fire = () => runs.push(tick());
				fire();
				await until(() => reached, fire, "the pass held at its second serial write");
				// The first serial was written inside the action, not refused: otherwise there would be nothing to roll back.
				await expect(state.first).resolves.toBeDefined();
				expect(serial(ALPHA)).toBeGreaterThan(before.alpha);
				// The rollback itself is what is waited for: the written serial is gone again. The pass is still held then.
				await until(() => serial(ALPHA) === before.alpha, () => undefined, "the action's rollback");
				state.go.resolve();
				await Promise.all(runs);
			} finally {
				state.go.resolve();
				state.armed = false;
				off();
			}
			// Rolled back: neither serial is stored.
			expect({ alpha: serial(ALPHA), bravo: serial(BRAVO) }).toEqual(before);

			// The scheduler's own retry, with no new record write, stores both.
			await until(() => serial(ALPHA) > before.alpha && serial(BRAVO) > before.bravo, tick, "the retry stored both serials");
			expect(lines.filter((line) => line.includes("was rolled back with its action")).length).toBeGreaterThan(0);
		} finally {
			await t.close();
			rmSync(data, { recursive: true, force: true });
			rmSync(fixture, { recursive: true, force: true });
		}
	}, 120_000);
});
