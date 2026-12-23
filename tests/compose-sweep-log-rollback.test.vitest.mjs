/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-sweep-log-rollback.test.vitest.mjs
 *	@Date: 2026-12-23T16:00:00-08:00 (1798070400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T16:00:00-08:00 (1798070400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview CLDMV/digby#86 in the app: the clean-up's summary line is written once the action COMMITS. The pass runs as
 * the scheduler's tick, an action on sqlite with transactions on and a 3 s deadline. The pass is held right before its
 * SECOND tombstone, so the first has been written inside the action; the hold is kept until the action's deadline has
 * passed and then let go. The action is rolled back (the deadline is one rollback that is not the conflict restart), both
 * left-overs are still stored, and the log must not name the record the first tombstone took. The zone stays dirty, the
 * scheduler's own retry removes both left-overs, and the line then names exactly those two ids, once.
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
const GONE = "gone.example.com.";
/** The action's deadline in this host. */
const ACTION_MS = 3000;
const DEADLINE = 20_000;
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

describe("the clean-up's line in the app: written when the action commits (CLDMV/digby#86)", () => {
	it("an action rolled back at its deadline after a delete names nothing; the scheduler's retry names the two records once", async () => {
		const data = scratchDir("zones86-data-");
		const fixture = scratchDir("zones86-fixture-");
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
			const rrsets = () => live("rrset").filter((r) => r.zone === GONE);
			const tick = () => t.scheduler.run(CHANGED).catch(() => {});
			await act("record.set", { name: GONE, kind: "primary", soa: SOA, defaultTtl: 3600 });
			await act("record.set", { zone: GONE, name: GONE, type: 2, records: [{ target: "ns1.example.net." }] });
			await act("record.set", { zone: GONE, name: `www.${GONE}`, type: 1, records: [{ address: "10.0.10.1" }] });
			await until(() => Number.isInteger(live("zone").find((z) => z.name === GONE)?.serial), tick, "the zone compiled");
			const ids = rrsets().map((r) => r.id).sort();
			expect(ids).toHaveLength(2);

			// Hold the SECOND tombstone of any pass. The first one is written by then, inside the action.
			const state = { deletes: 0, first: null, reached: Promise.withResolvers(), go: Promise.withResolvers() };
			const hold = (repository) =>
				new Proxy(repository, {
					get(target, key) {
						const member = Reflect.get(target, key, target);
						if (typeof member !== "function") return member;
						return (...args) => {
							const [mutation] = args;
							if (key !== "applyMutation" || mutation?.op !== "delete" || mutation?.recordType !== "rrset") return member.apply(target, args);
							state.deletes++;
							if (state.deletes === 1) return (state.first = member.apply(target, args));
							if (state.deletes !== 2) return member.apply(target, args);
							state.reached.resolve();
							return state.go.promise.then(() => member.apply(target, args));
						};
					}
				});
			const off = t.fault("store.partition", { answer: (partition) => ({ ...partition, repository: hold(partition.repository) }) });
			try {
				const zone = live("zone").find((z) => z.name === GONE);
				lines.length = 0;
				await act("record.remove", { id: zone.id, type: "zone" });
				let reached = false;
				state.reached.promise.then(() => (reached = true));
				const runs = [];
				const fire = () => runs.push(tick());
				fire();
				await until(() => reached, fire, "the pass held at its second tombstone");
				// The first tombstone was written inside the action, not refused: otherwise there would be nothing to roll back.
				expect(await state.first).toMatchObject({ status: "tombstoned" });
				// The action's deadline passes while the pass is held.
				const passed = Date.now() + ACTION_MS + 250;
				await until(() => Date.now() >= passed, () => undefined, "the action's deadline");
				state.go.resolve();
				await Promise.all(runs);
			} finally {
				state.go.resolve();
				off();
			}
			// Rolled back: both left-overs are stored, and no line names a record as deleted.
			expect(rrsets().map((r) => r.id).sort()).toEqual(ids);
			expect(lines.filter((line) => /: deleted /.test(line))).toEqual([]);

			// The zone stays dirty and the scheduler's own retry (no recompile) removes both; the line names them once.
			await until(() => lines.some((line) => /: deleted /.test(line)), tick, "the retry's summary line");
			expect(rrsets()).toEqual([]);
			const named = lines.filter((line) => /: deleted /.test(line));
			expect(named).toHaveLength(1);
			for (const id of ids) expect(named[0]).toContain(id);
			expect(named[0]).toMatch(/^\[digby-ext-zones\] 2 orphaned rrset records tombstoned /);
		} finally {
			await t.close();
			rmSync(data, { recursive: true, force: true });
			rmSync(fixture, { recursive: true, force: true });
		}
	}, 120_000);
});
