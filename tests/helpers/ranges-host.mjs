/**
 * @fileoverview The composed host of the private-range rows (CLDMV/digby#103): the real server, sqlite, transactions and a
 * `machines` stand-in, with the app's range list or with none, the holds zones asks for, and the "query from outside".
 */

import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { enqueue } from "../../src/lib/compile-run.mjs";
import { snapshotOf } from "../../src/lib/state.mjs";
import { ADMIN, SOA, serverDir, serverHolds, serverState, sqliteDir, storeDir, uuid } from "./holds-host.mjs";
import { removeMachinesStandin, writeMachinesStandin } from "./machines-standin.mjs";

const load = (file) => import(pathToFileURL(path.join(serverDir, file)).href);
const engine = await load("src/lib/engine/answer.mjs");
const helpers = await load("tests/helpers/s3-zones.mjs");

export const NS = 2;
export const A = 1;
export const REFUSED = 5;

/**
 * @param {string[]} [ranges] - the list the app pins; without it the app pins none
 * @returns {Promise<object>} the host and what the rows do with it
 */
export async function startRangesHost(ranges) {
	const machines = writeMachinesStandin();
	const t = await composeTestHost({
		ext: new URL("../..", import.meta.url),
		packages: [storeDir, sqliteDir, serverDir, machines],
		store: "sqlite",
		app: "digby",
		actions: { observe: true, transactions: true, effects: true },
		...(ranges ? { overrides: { "digby.zones": { settings: { privateRanges: { default: ranges } } } } } : {})
	});
	/** The zones a hold was asked for, in order. */
	const holds = [];
	t.fault("server.snapshot.zones.hold", {
		answer: (value, args) => {
			const asked = args.find((arg) => arg && typeof arg.zone === "string");
			if (asked) holds.push(asked.zone);
			return value;
		}
	});

	const h = { t, holds, snapshot: (zone) => snapshotOf(zone), visibility: (zone) => snapshotOf(zone)?.visibility };
	/** A save as the editor makes it: an action, so a save that needs a hold can have one. */
	h.set = (mutation) => t.actions.act("zones.record.set", [mutation], ADMIN);
	h.remove = (id) => t.actions.act("zones.record.remove", [{ id, type: "rrset" }], ADMIN);
	/** An A record written by the machines stand-in. */
	h.device = (zone, label, address) =>
		t.actions.act(
			"machines.apply",
			[
				{
					opId: uuid(),
					recordType: "rrset",
					op: "create",
					id: uuid(),
					fields: { zone, name: `${label}.${zone}`, type: A, view: null, ttl: null, records: [{ address }], comment: null, source: "machines" }
				}
			],
			ADMIN
		);
	/** Compile twice and wait out the queue: a push asked for by the first pass runs before the second, one asked for by the second before this returns. */
	h.pushed = async () => {
		await t.api.zones.recompile();
		await t.api.zones.recompile();
		await enqueue(() => {});
	};
	/** Push until no hold is left, so the server serves what was compiled last. */
	h.settled = async () => {
		const deadline = Date.now() + 30_000;
		do {
			if (Date.now() > deadline) throw new Error("the holds never ended");
			await h.pushed();
		} while (serverHolds.inspect().holds.length > 0);
	};
	/** A primary zone with its NS and one A record per `label: address`. Answers the records' ids by label. */
	h.zone = async (zone, hosts = {}) => {
		await h.set({ name: zone, kind: "primary", soa: SOA, defaultTtl: 3600 });
		await h.set({ zone, name: zone, type: NS, records: [{ target: "ns1.example.net." }] });
		const ids = {};
		for (const [label, address] of Object.entries(hosts)) ids[label] = (await h.set({ zone, name: `${label}.${zone}`, type: A, records: [{ address }] })).record.id;
		await h.settled();
		return ids;
	};
	/** What the server answers for an A question; `where` is `lan` or `outside`. */
	h.ask = (where, name) => {
		const who = where === "lan" ? helpers.client() : helpers.outside();
		const result = engine.answer({ zones: serverState.current("zones") }, who, { name, type: A, class: 1 }, helpers.options({ recurse: false }));
		return { rcode: result.rcode, addresses: helpers.lines(result.answers).map((line) => line.slice(line.lastIndexOf(" ") + 1)) };
	};
	h.close = async () => {
		await t.close();
		removeMachinesStandin(machines);
	};
	return h;
}
