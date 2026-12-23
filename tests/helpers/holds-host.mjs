/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/holds-host.mjs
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
 * @fileoverview The composed host the privacy-switch rows share (CLDMV/digby#13, section 4.7): the real server, sqlite and
 * transactions, one store hook the rows steer (hold a write at the store, fail a write or a read), a spy on what zones pushes,
 * and the "query from outside" the rows ask at every point: the server's own index with the engine's `answer`.
 */

import { composeTestHost } from "@cldmv/rummage/testing";
import { UUID } from "@cldmv/rummage/uuid";
import { expect } from "vitest";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { enqueue } from "../../src/lib/compile-run.mjs";
import { complete, heldNow } from "../../src/lib/state.mjs";

const req = createRequire(import.meta.url);
const rummageDir = path.dirname(req.resolve("@cldmv/rummage/package.json"));
export const storeDir = path.join(rummageDir, "packages", "rummage-ext-store");
export const sqliteDir = path.join(rummageDir, "packages", "rummage-ext-store-driver-sqlite");
export const serverDir = path.dirname(req.resolve("@cldmv/digby-ext-server/package.json"));
export const serverState = await import(pathToFileURL(path.join(serverDir, "src", "lib", "state.mjs")).href);
export const serverHolds = await import(pathToFileURL(path.join(serverDir, "src", "lib", "holds.mjs")).href);
const engine = await import(pathToFileURL(path.join(serverDir, "src", "lib", "engine", "answer.mjs")).href);
const helpers = await import(pathToFileURL(path.join(serverDir, "tests", "helpers", "s3-zones.mjs")).href);

export const CHANGED_JOB = "digby-ext-zones.compile.changed";
export const ADMIN = { sub: "p_admin", email: "admin@example.com", deviceId: "d_admin", isAdmin: true, roles: [] };
export const SOA = {
	mname: "ns1.example.com.",
	rname: "host.example.com.",
	serial: 2026120100,
	refresh: 7200,
	retry: 900,
	expire: 1209600,
	minimum: 3600
};
export const RANGES = ["10.0.10.0/24"];
export const OK = 0;
export const SERVFAIL = 2;
export const REFUSED = 5;
export const uuid = () => UUID.TB().toString();

/**
 * Compose the host and the helpers bound to it.
 * @returns {Promise<object>} `{ t, ctl, pushes, ids, ... }`
 */
export async function startHost() {
	const t = await composeTestHost({
		ext: new URL("../..", import.meta.url),
		packages: [storeDir, sqliteDir, serverDir],
		store: "sqlite",
		app: "digby",
		// As the app runs it, no queue: two actions can read before either writes, which the restart rule is about.
		actions: { observe: true, transactions: true, effects: true },
		overrides: { "digby.zones": { settings: { privateRanges: { default: RANGES } } } }
	});
	/** What the rows steer at the store: `gates` hold a write, `reads` a keyed read, `failWrite` and `failRead` make one reject. */
	const ctl = { gates: [], reads: [], failWrite: null, failRead: null, writes: [] };
	t.fault("store.partition", {
		answer: (partition) => ({
			...partition,
			repository: new Proxy(partition.repository, {
				get(target, key) {
					const member = Reflect.get(target, key, target);
					if (typeof member !== "function") return member;
					return (...args) => {
						if (key === "applyMutation") {
							ctl.writes.push(args[0]);
							const gate = ctl.gates.find((g) => !g.used && g.match(args[0]));
							if (gate) {
								gate.used = true;
								gate.reached.resolve();
								return gate.go.promise.then(() => member.apply(target, args));
							}
							if (ctl.failWrite?.(args[0])) return Promise.reject(new Error("the store is down"));
						}
						const held = key === "findByFields" ? ctl.reads.find((g) => !g.used && g.match(args)) : undefined;
						if (held) {
							held.used = true;
							held.reached.resolve();
							return held.go.promise.then(() => member.apply(target, args));
						}
						if ((key === "query" || key === "findByFields") && ctl.failRead?.(args)) return Promise.reject(new Error("the store is down"));
						return member.apply(target, args);
					};
				}
			})
		})
	});
	/** Every container zones pushed, as the server received it; `refuse` makes the next ones answer a refusal. */
	const pushes = [];
	let lost = null;
	t.fault("server.snapshot.zones.set", {
		answer: (value, args) => {
			const sent = args.find((a) => a && Array.isArray(a.settled));
			if (sent) pushes.push({ settled: [...sent.settled], zones: Object.keys(sent.zones ?? {}) });
			// The server has taken the container, and zones gets an error instead of the answer.
			if (sent && lost?.when()) {
				const { resolve } = lost;
				lost = null;
				resolve();
				throw new Error("the push's answer is lost");
			}
			return value;
		}
	});

	/**
	 * The keyed rrset reads the compile passes make (`host.records.find`), recorded at the moment of the call (a `when` that answers false, so
	 * the read goes on untouched), so a row can say which zones a pass listed: all of a pass's keyed reads are issued in one go.
	 */
	const finds = [];
	t.fault("host.records.find", {
		when: (args) => {
			finds.push({ type: args[0], zone: args[1]?.zone ?? null });
			return false;
		},
		answer: (value) => value
	});

	const h = { t, ctl, pushes, finds, ids: {}, cleanups: [] };
	/**
	 * The zones on the list of the next pass, from its keyed rrset reads, or `"every zone"` when the pass reads all rrsets at once. It only watches:
	 * the hooks on `host.records` are synchronous, so a read can't be held there. A pass issues all its keyed reads in one synchronous go, so the
	 * list is closed one microtask after the first; what comes later belongs to another pass (also when the job's action restarts after a conflict
	 * and its handler runs again at once) or to the validation of the pass's own serial write, which reads that one zone's rrsets by key too.
	 */
	h.nextList = () => {
		const { promise, resolve } = Promise.withResolvers();
		const list = [];
		let closed = false;
		const watch = (path, seen) =>
			t.fault(path, {
				when: (args) => {
					if (!closed && args[0] === "rrset") seen(args);
					return false;
				},
				answer: (value) => value
			});
		watch("host.records.find", (args) => {
			if (list.length === 0)
				queueMicrotask(() => {
					closed = true;
					resolve(list);
				});
			list.push(args[1]?.zone ?? null);
		});
		watch("host.records.query", () => {
			if (list.length > 0) return;
			closed = true;
			resolve("every zone");
		});
		return promise;
	};
	/**
	 * Fire the job until no pass reads anything any more: three rounds in a row, each longer than the 250 ms debounce. A zone made a moment ago can
	 * still have a late change mark, and would be on the next pass's list for that reason alone.
	 */
	h.quiet = async (ms = 30_000) => {
		const deadline = Date.now() + ms;
		for (let calm = 0; calm < 3; ) {
			if (Date.now() > deadline) throw new Error(`the passes were still reading after ${ms} ms: ${JSON.stringify(finds.slice(-5))}`);
			const before = finds.length;
			await new Promise((resolve) => setTimeout(resolve, 300));
			await h.fire();
			calm = finds.length === before ? calm + 1 : 0;
		}
	};
	h.index = () => serverState.current("zones");
	h.heldOf = (zone) => h.index()?.zones.get(zone)?.held ?? null;
	h.opens = (zone) => serverHolds.inspect().holds.filter((hold) => hold.zone === zone);
	h.barrier = () => t.api.zones.recompile();
	/** The editor's save: `zones.record.set` run as an ACTION (a transaction), which is what a save that needs a hold requires. */
	h.set = (mutation) => t.actions.act("zones.record.set", [mutation], ADMIN);
	h.applyAs = (mutation) => t.as(ADMIN).invoke("records.apply", { opId: uuid(), ...mutation });
	/** `where` is `lan` or `outside`. */
	h.ask = (where, name, type = helpers.T.A) => {
		const who = where === "lan" ? helpers.client() : helpers.outside();
		const result = engine.answer({ zones: h.index() }, who, { name, type, class: 1 }, helpers.options({ recurse: false }));
		return { rcode: result.rcode, answers: helpers.lines(result.answers) };
	};
	h.hasAddress = (out, address) => out.answers.some((line) => line.endsWith(` A ${address}`));
	/** Ask as an outside client and assert the address is not in the reply, and say what the reply was. */
	h.outsideNever = (name, address) => {
		const out = h.ask("outside", name);
		expect(h.hasAddress(out, address), `outside got ${address} for ${name}`).toBe(false);
		return out;
	};
	/** Hold the pass queue; the returned function lets it go. */
	h.holdQueue = () => {
		let go;
		const gate = new Promise((resolve) => (go = resolve));
		void enqueue(() => gate);
		h.cleanups.push(go);
		return go;
	};
	/**
	 * Zones gets an error instead of the answer of the first push after which `when()` is true (the server has taken it by then); settles when that has
	 * happened. (The leaf is synchronous in the
	 * composed app, so nothing can land while a push is under way there; the unit rows of the push cover that with a push of their own.)
	 */
	h.loseAnswer = (when) => {
		lost = { ...Promise.withResolvers(), when };
		h.cleanups.push(() => (lost = null));
		return lost.promise;
	};
	/** Hold the first write that `match` names; `reached` settles when it is at the store, `go()` lets it through. */
	h.gateWrite = (match) => {
		const gate = { match, used: false, reached: Promise.withResolvers(), go: Promise.withResolvers() };
		ctl.gates.push(gate);
		h.cleanups.push(() => gate.go.resolve());
		return { reached: gate.reached.promise, go: () => gate.go.resolve(), drop: () => ctl.gates.splice(ctl.gates.indexOf(gate), 1) };
	};
	/** Hold the first keyed read AT THE STORE that `match(args)` names (it is asynchronous there); `reached` settles when it is held, `go()` lets it through. */
	h.gateRead = (match) => {
		const gate = { match, used: false, reached: Promise.withResolvers(), go: Promise.withResolvers() };
		ctl.reads.push(gate);
		h.cleanups.push(() => gate.go.resolve());
		return { reached: gate.reached.promise, go: () => gate.go.resolve() };
	};
	/** Poll `read` until it answers `want`, with a deadline; usable anywhere, also in a setup (`expect.poll` is for a test body only). */
	h.until = async (read, want, { timeout = 20_000, interval = 50 } = {}) => {
		const deadline = Date.now() + timeout;
		let seen;
		for (;;) {
			seen = await read();
			if (seen === want) return;
			if (Date.now() > deadline)
				throw new Error(`gave up after ${timeout} ms waiting for ${JSON.stringify(want)}; the last answer was ${JSON.stringify(seen)}`);
			await new Promise((resolve) => setTimeout(resolve, interval));
		}
	};
	/** After each row: everything held is let go, and no fault is left on. */
	h.reset = () => {
		for (const go of h.cleanups.splice(0)) go();
		ctl.gates.length = 0;
		ctl.reads.length = 0;
		ctl.failWrite = null;
		ctl.failRead = null;
		ctl.writes.length = 0;
		finds.length = 0;
	};
	h.isServing = (mutation) => mutation?.recordType === "zone" && mutation?.fields?.serial !== undefined;
	/**
	 * Wait for `promise` at most `ms`, and say what was waited for when it does not come: a row never hangs without a message.
	 * The timer is cleared the moment the wait ends.
	 */
	h.waitFor = (promise, what, ms = 30_000) => {
		let timer;
		const late = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`waited ${ms} ms for ${what}`)), ms);
		});
		return Promise.race([promise, late]).finally(() => clearTimeout(timer));
	};
	/**
	 * Fire the job until its pass is queued behind something that holds the queue, and answer `{ done }` AT THAT MOMENT: the pass is waiting,
	 * `done` settles when it has run. Await the call before the next step of a row, `done` after the queue is let go. A run that is still
	 * waiting after a turn of the event loop and again 300 ms later is in the queue (nothing else the job does takes that long). When no fire
	 * leaves a pass waiting for 15 s it fails with what it saw, for a diagnosis: `fires` and `quick` (how many of them ended within one turn
	 * of the event loop, that is, found nothing to compile), `queueHeld` (a full pass `recompile` is queued behind the gate too: false means
	 * the queue is NOT held), `holds` (the committed holds no pass has settled) and `pushes`. Many `quick` and `queueHeld: true` mean the tick
	 * had nothing dirty (the mark of the save never arrived, or the back-off holds it); `quick` 0 with fires done late mean passes ran through.
	 */
	h.queuePass = async () => {
		const deadline = Date.now() + 15_000;
		let fires = 0;
		let quick = 0;
		for (;;) {
			if (Date.now() > deadline) {
				let queueHeld = false;
				const probe = h.barrier();
				void probe.catch(() => {});
				queueHeld = await Promise.race([probe.then(() => false), new Promise((resolve) => setTimeout(() => resolve(true), 1500))]);
				throw new Error(
					`the tick never queued a pass: ${JSON.stringify({ fires, quick, queueHeld, holds: heldNow().length, pushes: pushes.length })}`
				);
			}
			fires++;
			const run = h.fire();
			let done = false;
			void run.then(
				() => (done = true),
				() => (done = true)
			);
			await new Promise((resolve) => setImmediate(resolve));
			if (!done) await new Promise((resolve) => setTimeout(resolve, 300));
			if (!done) {
				void run.catch(() => {}); // the caller reports a failure where it awaits `done`
				return { done: run };
			}
			quick++;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	/**
	 * Fire the job over and over until `promise` settles, and answer every run it made. For a row that needs a pass to be at a gate: the
	 * host's own timer may take the pass between two fires, which is why the row waits for the gate, not for a fire of its own. A run asked
	 * for while the job runs ticks once more when that one has finished, so the runs may include one more pass.
	 */
	h.fireUntil = async (promise, what, ms = 30_000) => {
		const runs = [];
		const deadline = Date.now() + ms;
		let reached = false;
		void promise.then(() => (reached = true));
		while (!reached) {
			if (Date.now() > deadline) throw new Error(`waited ${ms} ms for ${what}, firing the job meanwhile (${runs.length} runs)`);
			const run = h.fire();
			void run.catch(() => {});
			runs.push(run);
			const state = await Promise.race([
				promise.then(() => "reached"),
				run.then(() => "done"),
				new Promise((r) => setTimeout(() => r("pending"), 100))
			]);
			if (state === "reached") break;
			if (state === "done") await new Promise((resolve) => setTimeout(resolve, 50));
			else await h.waitFor(promise, what, Math.max(1, deadline - Date.now()));
		}
		return runs;
	};
	/** Fire the job until a client (`lan` or `outside`) is answered `address` for `name`, with a deadline. */
	h.untilServes = (where, name, address) =>
		h.until(
			async () => {
				await h.fire();
				return h.hasAddress(h.ask(where, name), address);
			},
			true,
			{ timeout: 30_000, interval: 100 }
		);
	/** The next push the server is asked for is refused; the one after it is sent as it is. */
	h.refuseNext = () => t.fault("server.snapshot.zones.set", { throw: "the server is away", times: 1 });
	h.fire = () => t.scheduler.run(CHANGED_JOB);
	h.tickUntilComplete = () =>
		h.until(async () => {
			await h.fire();
			return complete();
		}, true);
	/** Fire the job until a push has gone out beyond `before`, with a deadline. */
	h.nextPush = (before = pushes.length) =>
		h.until(
			async () => {
				await h.fire();
				return pushes.length > before;
			},
			true,
			{ timeout: 30_000, interval: 100 }
		);
	/** Fire the job and the barrier until the zone's hold has ended, with a deadline. */
	h.untilEnded = (zone, watch = []) =>
		h.until(
			async () => {
				await h.fire();
				for (const [name, address] of watch) h.outsideNever(name, address);
				await h.barrier();
				for (const [name, address] of watch) h.outsideNever(name, address);
				return h.opens(zone).length;
			},
			0,
			{ timeout: 30_000, interval: 100 }
		);
	/** A zone with one public host `www` and one private host `lan`, compiled and pushed: it returns when the LAN gets every address, not at the first version. */
	h.makeZone = async (zone, { extra = [] } = {}) => {
		const made = await h.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
		h.ids[zone] = made.record.id;
		await h.set({ zone, name: zone, type: 2, records: [{ target: "ns1.example.com." }] });
		const www = await h.set({ zone, name: `www.${zone}`, type: 1, records: [{ address: "203.0.113.9" }] });
		h.ids[`www.${zone}`] = www.record.id;
		const lan = await h.set({ zone, name: `lan.${zone}`, type: 1, records: [{ address: "10.0.10.5" }] });
		h.ids[`lan.${zone}`] = lan.record.id;
		for (const [name, address] of extra) {
			const row = await h.set({ zone, name: `${name}.${zone}`, type: 1, records: [{ address }] });
			h.ids[`${name}.${zone}`] = row.record.id;
		}
		await h.until(
			async () => {
				await h.fire();
				await h.barrier();
				if (h.index()?.zones.get(zone)?.closed !== null || h.opens(zone).length > 0) return false;
				const hosts = [["www", "203.0.113.9"], ["lan", "10.0.10.5"], ...extra];
				return hosts.every(([name, address]) => h.hasAddress(h.ask("lan", `${name}.${zone}`), address));
			},
			true,
			{ timeout: 30_000, interval: 100 }
		);
	};
	return h;
}
