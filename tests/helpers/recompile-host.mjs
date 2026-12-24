/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/recompile-host.mjs
 *	@Date: 2026-12-23T12:00:00-08:00 (1798056000)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T12:00:00-08:00 (1798056000)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A composed host for the rows of `recompile` (CLDMV/digby#85, #73, #92): sqlite, transactions on, and a copy of this
 * package's tree with a few seams cut into it. The copy's 250 ms job has no timer (12 h), so only a row and `recompile` itself start
 * it, and no pass runs that a row did not ask for. The other seams only watch or fail a call: every pass the root leaf starts, every
 * push, a settings read that rejects, and a request for a pass arriving. Each seam must match exactly once.
 *
 * Rows wait on gates at the store. The one real wait is the tick's debounce (250 ms of quiet), which is wall-clock time.
 */

import { composeTestHost, scratchDir } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";
import path from "node:path";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
const pkg = (name) => path.join(rummageDir, "packages", name);
const root = fileURLToPath(new URL("../..", import.meta.url));

export const SOA = { mname: "ns1.example.net.", rname: "host.example.net.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
export const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
export const CHANGED = "digby-ext-zones.compile.changed";
/** Longer than the tick's 250 ms quiet window. */
const QUIET = 400;
const DEADLINE = 25_000;
export const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A turn of the event loop. */
export const turn = () => new Promise((resolve) => setImmediate(resolve));
/** A call's outcome as data, so a rejection is never left without a handler while a row holds something. */
export const outcome = (promise) =>
	promise.then(
		(value) => ({ value }),
		(error) => ({ error })
	);

/** Replace `from` (which must be there exactly once) in a file of the copy. */
function seam(dir, file, from, to) {
	const full = path.join(dir, file);
	const before = readFileSync(full, "utf8");
	if (before.split(from).length !== 2) throw new Error(`the seam in ${file} is not there exactly once: ${from}`);
	writeFileSync(full, before.replace(from, () => to));
}

const PROBES = {
	// A save, then a recompile in the same action, then the action fails.
	undo: `await self.zones.record.set(arg);
	try {
		await self.zones.recompile();
		globalThis.__zonesRefused = "answered";
	} catch (err) {
		globalThis.__zonesRefused = err.code;
	}
	throw new Error("the caller fails after its recompile");`,
	// A recompile, then a save in the same action: the codes along the refusal's causes.
	sealed: `await self.zones.recompile();
	try {
		await self.zones.record.set(arg);
		return { saved: true, codes: [] };
	} catch (err) {
		const codes = [];
		for (let at = err, depth = 0; at && depth < 8; at = at.cause, depth++) codes.push(at.code ?? null);
		return { saved: false, codes };
	}`,
	// A write of the zone record by this package's own module, under whoever called.
	apply: `return self.host.records.apply(arg);`,
	snapshot: `return self.store.backup.partition.run({ destDir: arg });`,
	restore: `return self.store.backup.partition.restore(arg);`
};

/** The compile pass with the zones' record functions, started outside every action; `arg` says whether it gets an `item`. */
const CLEANUP = `import { self } from "@cldmv/rummage/runtime";
import { compileAll } from "../../../lib/compile-run.mjs";
export default async function cleanup(withItem) {
	const run = self.host.actions.run;
	return compileAll({
		query: (type) => self.host.records.query(type),
		apply: (mutation) => self.host.records.apply(mutation),
		...(withItem ? { item: (fn) => run("digby-ext-zones.compile", fn) } : {})
	});
}
`;

function writeFixture(base) {
	const dir = path.join(base, "zones");
	mkdirSync(dir, { recursive: true });
	for (const name of readdirSync(root)) if (!["tmp", "tests", ".git", "node_modules"].includes(name)) cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
	symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");

	const zones = "src/api/zones/zones.mjs";
	seam(dir, zones, "_changedJob = schedulerEvery(QUIET_MS,", '_changedJob = schedulerEvery("12h",');
	seam(
		dir,
		zones,
		"const run = (zones, extra = {}) =>",
		`const writingNow = self.host.storage.writing;
	const run = (zones, extra = {}) => {
		globalThis.__zonesPass?.({ request: typeof extra.item === "function", writing: writingNow() });
		return start(zones, extra);
	};
	const start = (zones, extra) =>`
	);
	seam(
		dir,
		zones,
		"const settingsGet = context.storage.settings.get;",
		'const settingsGet = (name) => (globalThis.__zonesSettingsFault ? Promise.reject(new Error("settings store not ready")) : context.storage.settings.get(name));'
	);
	seam(dir, zones, "createPush({ push: serverSet,", "createPush({ push: (container) => (globalThis.__zonesPush?.(container), serverSet(container)),");
	seam(
		dir,
		"src/api/zones/recompile.mjs",
		"readSetting: (name) => self.host.settings.get(name),",
		'readSetting: (name) => (globalThis.__zonesSettingsFault ? Promise.reject(new Error("settings store not ready")) : self.host.settings.get(name)),'
	);
	// Absent in the tree from before the requests; a row that needs it fails on what it asserts, not here.
	const requests = "src/lib/requests.mjs";
	if (existsSync(path.join(dir, requests))) seam(dir, requests, "waiting.push(request);", "waiting.push(request);\n\t\t\tglobalThis.__zonesAsked?.();");

	mkdirSync(path.join(dir, "src/api/zones/probe"), { recursive: true });
	for (const [name, body] of Object.entries(PROBES))
		writeFileSync(path.join(dir, `src/api/zones/probe/${name}.mjs`), `import { self } from "@cldmv/rummage/runtime";\nexport default async function ${name}(arg) {\n\t${body}\n}\n`);
	writeFileSync(path.join(dir, "src/api/zones/probe/cleanup.mjs"), CLEANUP);
	return dir;
}

/**
 * Run `body` against a host of its own, torn down afterwards.
 * @param {object} actions - more `actions` options for the host (a short `deadlineMs`)
 * @param {(h: object) => Promise<unknown>} body
 */
export async function withHost(actions, body) {
	const data = scratchDir("zones85-data-");
	const fixture = scratchDir("zones85-fixture-");
	const lines = [];
	const warn = console.warn;
	console.warn = (...args) => lines.push(args.map(String).join(" "));
	const asked = Promise.withResolvers();
	const passes = [];
	const pushes = [];
	const releases = [];
	let t;
	try {
		const dir = writeFixture(fixture);
		globalThis.__zonesPass = (pass) => passes.push(pass);
		globalThis.__zonesPush = (container) => pushes.push(container);
		globalThis.__zonesAsked = () => asked.resolve();
		t = await composeTestHost({
			ext: dir,
			packages: [pkg("rummage-ext-store"), pkg("rummage-ext-store-driver-sqlite")],
			store: "sqlite",
			app: "digby",
			storage: { dir: data },
			surfaces: { store: { backup: ["@cldmv/digby-ext-zones"] } },
			actions: { observe: true, transactions: true, effects: true, ...actions }
		});
		const load = (file) => import(pathToFileURL(path.join(dir, file)).href);
		const state = await load("src/lib/state.mjs");
		const { enqueue } = await load("src/lib/compile-run.mjs");

		const h = { t, lines, passes, pushes, state };
		/** Settles when a request for a pass arrives; at once in a tree that has no requests. */
		h.asked = existsSync(path.join(dir, "src/lib/requests.mjs")) ? asked.promise : Promise.resolve();
		h.act = (leaf, input = [], who = ADMIN) => t.actions.act(`zones.${leaf}`, input, who);
		h.set = (mutation, who) => h.act("record.set", [mutation], who);
		h.live = (type) =>
			t.storage.raw
				.prepare("SELECT id, row_version, data FROM store__records WHERE record_type = ? AND deleted_at IS NULL")
				.all(type)
				.map((r) => ({ ...JSON.parse(r.data), id: r.id, rowVersion: r.row_version }));
		h.zone = (name) => h.live("zone").find((z) => z.name === name);
		h.serial = (name) => h.zone(name)?.serial;
		h.rrsets = (name) => h.live("rrset").filter((r) => r.zone === name);
		h.stored = (zone, label) => h.rrsets(zone).some((r) => r.name === `${label}.${zone}`);
		h.inMemory = (zone, label) =>
			inspect(state.snapshotOf(zone), { depth: null, maxArrayLength: null, maxStringLength: null }).includes(`${label}.${zone}`);
		h.host = (zone, label) => ({ zone, name: `${label}.${zone}`, type: 1, records: [{ address: "10.0.10.7" }] });
		h.addHost = (zone, label) => h.set(h.host(zone, label));
		h.create = async (name, extra = {}) => {
			await h.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600, ...extra });
			await h.set({ zone: name, name, type: 2, records: [{ target: "ns1.example.net." }] });
		};
		h.drop = (name) => h.act("record.remove", [{ id: h.zone(name).id, type: "zone" }]);
		/** Start the job. Its run never rejects for a failed pass; a failed start would. */
		h.tick = () => t.scheduler.run(CHANGED);
		h.quiet = () => nap(QUIET);
		/** Wait until everything already in the pass queue (passes and pushes) has run. */
		h.drain = () => enqueue(() => {});
		/** Poll `done()`, running `step()` between the checks. */
		h.until = async (done, step, what) => {
			const end = Date.now() + DEADLINE;
			while (!(await done())) {
				if (Date.now() > end) throw new Error(`${what}: not reached within ${DEADLINE} ms`);
				await step();
				await nap(50);
			}
		};
		/** Zones with one address each, compiled, and nothing left for a later tick. */
		h.ready = async (...names) => {
			for (const name of names) {
				await h.create(name);
				await h.addHost(name, "www");
			}
			await h.until(() => names.every((name) => Number.isInteger(h.serial(name)) && h.inMemory(name, "www")), h.tick, `the compile of ${names.join(", ")}`);
			// The serial writes are changes too: one more quiet tick takes them.
			await h.quiet();
			await h.tick();
			await h.tick();
			await h.drain();
			passes.length = 0;
			pushes.length = 0;
			lines.length = 0;
		};
		/**
		 * Hold the first call of the repository's `method` that `match(args)` names: before it is made, or with `after` once it has
		 * been made. `reached` settles when it is held, `go()` lets it through.
		 */
		h.hold = (method, match, { after = false } = {}) => {
			const gate = { used: false, reached: Promise.withResolvers(), go: Promise.withResolvers() };
			releases.push(t.fault("store.partition", {
				answer: (partition) => ({
					...partition,
					repository: new Proxy(partition.repository, {
						get(target, key) {
							const member = Reflect.get(target, key, target);
							if (typeof member !== "function") return member;
							return (...args) => {
								if (gate.used || key !== method || !match(args)) return member.apply(target, args);
								gate.used = true;
								if (!after) {
									gate.reached.resolve();
									return gate.go.promise.then(() => member.apply(target, args));
								}
								return Promise.resolve(member.apply(target, args)).then(async (value) => {
									gate.reached.resolve();
									await gate.go.promise;
									return value;
								});
							};
						}
					})
				})
			}));
			releases.push(() => gate.go.resolve());
			return { reached: gate.reached.promise, go: () => gate.go.resolve() };
		};
		h.firstDelete = () => h.hold("applyMutation", ([m]) => m?.op === "delete" && m?.recordType === "rrset");
		/** How often the zone list is read from the store from now on. */
		h.countZoneReads = () => {
			const seen = { n: 0 };
			h.hold("query", ([type]) => {
				if (type === "zone") seen.n++;
				return false;
			});
			return seen;
		};
		h.snapshot = () => t.api.zones.probe.snapshot(path.join(data, "default", "backups"));
		h.restore = (snap) => t.api.zones.probe.restore(snap.path);
		return await body(h);
	} finally {
		// The holds are let go first (newest first), then the faults come off.
		for (const release of releases.reverse()) release();
		for (const name of ["__zonesPass", "__zonesPush", "__zonesAsked", "__zonesSettingsFault", "__zonesRefused"]) delete globalThis[name];
		await t?.close();
		console.warn = warn;
		rmSync(data, { recursive: true, force: true });
		rmSync(fixture, { recursive: true, force: true });
	}
}
