/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/compile-run.mjs
 *	@Date: 2026-11-29T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	@Last modified time: 2026-11-29T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The persisted compile pass (CLDMV/digby#55): every stored zone record, compiled from the rrset records
 * stored with it, into the snapshot state — with the serial the compiler computed (`nextSerial`, src/lib/compiler.mjs)
 * AND the content fingerprint beside it (the r2 review's M5) written back onto the zone record. The plan's §6.4: the
 * zone's `serial` is server-written, and a compile that changes a view's content bumps it; the fingerprint is what the
 * NEXT compile — a restart among them — compares against, so an unchanged zone keeps its serial across boots. The pass
 * runs from the root leaf's pinned scheduler jobs (the debounce tick, the boot compile) and from
 * `self.zones.recompile`; it is pure over injected `query` / `apply` so the unit suite runs it with no host.
 *
 * A zone that refuses to compile (an incomplete one — no apex NS yet, or a half-built import) does not fail the pass:
 * it is reported `{ ok: false, code }` and its last good snapshot (if any) stands — and the failure is LOGGED (the r2
 * review's M1: a serial write that does not land used to be swallowed silently, the stored serial left behind). Passes
 * run one after another (the r2 review's S6): a second pass — a recompile, a scheduler tick — queues behind the one in
 * flight, and a zone's snapshot is recorded only after its serial write succeeded.
 */

import { compileZone, foldKey } from "./compiler.mjs";
import { ZoneError, ZoneErrorCode } from "./errors.mjs";
import { zoneValueOf } from "./records.mjs";
import { snapshotOf, setSnapshot, snapshotNames, dropSnapshot } from "./state.mjs";

/** The lib state's snapshot store, as {@link compileAll}'s `snapshots` shape. */
const libSnapshots = { get: snapshotOf, set: setSnapshot, names: snapshotNames, forget: dropSnapshot };

/**
 * The default sink for the pass's operational lines (an `ok:false` write, orphaned rrsets): the host's console, best
 * effort — a throwing logger must not fail the pass. Injectable as {@link compileAll}'s `log` for the suite.
 * @param {string} message
 */
function defaultLog(message) {
	try {
		(console.warn ?? console.error ?? console.log).call(console, `[digby-ext-zones] ${message}`);
	} catch {
		/* a throwing logger must not take the pass down */
	}
}

/** The pass in flight, so passes run one after another (the r2 review's S6) — a recompile and a scheduler tick queue. */
let _queue = Promise.resolve();

/**
 * Run the persisted compile pass over every stored zone. One pass at a time: a call made while another pass is
 * running queues behind it (the r2 review's S6 — overlapping passes shared one `ifRevision` and reported a false
 * `ok:false`).
 *
 * @param {object} opts
 * @param {(type: "zone" | "rrset") => Promise<object[]>} opts.query - the record reads (the declaring extension's own
 *   `self.host.records.query`)
 * @param {(mutation: object) => Promise<object>} opts.apply - the record write (the serial and fingerprint land through
 *   it, so the zone record's `serial`/`fingerprint` stay server-written)
 * @param {{ now?: Date|number }} [opts.options] - pinned clock for the `date` serial policy (tests)
 * @param {{ get(name: string): object|null, set(name: string, snapshot: object): void, names?: () => string[],
 *   forget?: (name: string) => void }} [opts.snapshots] - the snapshot store (default: the lib state); `names` and
 *   `forget` turn on the deleted-zone snapshot sweep (the r2 review's S7)
 * @param {(message: string) => void} [opts.log] - the operational-line sink (default: console.warn)
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, message?: string }>>}
 *   one entry per zone record, in store order
 */
export async function compileAll({ query, apply, options = {}, snapshots = libSnapshots, log = defaultLog } = {}) {
	const run = () => compileAllOnce({ query, apply, options, snapshots, log });
	// The previous pass's failure must not poison the queue: the next pass runs whatever happened to the last one.
	const gated = _queue.then(run, run);
	_queue = gated.then(
		() => {},
		() => {}
	);
	return gated;
}

/**
 * The pass itself, serialized by {@link compileAll}.
 * @param {object} opts - as {@link compileAll}
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, message?: string }>>}
 */
async function compileAllOnce({ query, apply, options, snapshots, log }) {
	const zones = await query("zone");
	const rrsets = await query("rrset");
	// The rrsets are grouped by zone ONCE (the r2 review's S5): a zone's records come out of the map, not out of a
	// filter over the whole table per zone.
	const byZone = new Map();
	for (const rr of rrsets) {
		const key = foldKey(rr.zone);
		let list = byZone.get(key);
		if (!list) byZone.set(key, (list = []));
		list.push(rr);
	}
	const results = [];
	for (const zone of zones) {
		const mine = byZone.get(foldKey(zone.name)) ?? [];
		// The serial's base: the last compiled snapshot when there is one, else the record's stored serial AND its
		// stored content fingerprint (the r2 review's M5) — so a restart compares against what was persisted, and an
		// unchanged zone keeps its serial across boots.
		const previous =
			snapshots.get(zone.name) ??
			(Number.isInteger(zone.serial) ? { serial: zone.serial, ...(typeof zone.fingerprint === "string" ? { fingerprint: zone.fingerprint } : {}) } : null);
		try {
			const snap = compileZone(zoneValueOf(zone), mine, previous, options);
			// Changed: the serial moved, or the fingerprint did (a first compile stores the fingerprint; a disabled
			// zone's content is the empty one, fingerprint "").
			const changed = snap.serial !== zone.serial || snap.fingerprint !== zone.fingerprint;
			if (changed) {
				const res = await apply({
					recordType: "zone",
					op: "update",
					id: zone.id,
					fields: { serial: snap.serial, fingerprint: snap.fingerprint },
					ifRevision: zone.rowVersion
				});
				// The write must LAND: a refused, held or reviewed serial write is the r2 review's M1 shape — the
				// failure used to be swallowed and the stored serial left behind the compiled content. A throw here
				// leaves the zone's last good snapshot standing and reports the zone not compiled.
				if (!res || (res.status !== "applied" && res.status !== "noop")) {
					throw new ZoneError(
						ZoneErrorCode.SERIAL_SERVER_WRITTEN,
						`the serial write for zone "${zone.name}" did not land (status ${JSON.stringify(res?.status ?? null)})`,
						{ zone: zone.name }
					);
				}
			}
			// The snapshot is recorded only after the write succeeded (the r2 review's S6): a serial write that did not
			// land must not leave a snapshot ahead of the record.
			snapshots.set(zone.name, snap);
			results.push({ zone: zone.name, ok: true, serial: snap.serial, changed });
		} catch (err) {
			// LOGGED, not silent (the r2 review's M1): a zone that refuses to compile is reported and its last good
			// snapshot stands; a serial write that did not land is an operational fault someone has to see.
			log(`the compile pass could not persist zone "${zone.name}"${err instanceof ZoneError ? ` (${err.code})` : ""}: ${err?.message ?? String(err)}`);
			results.push({ zone: zone.name, ok: false, code: err instanceof ZoneError ? err.code : null, message: err?.message ?? String(err) });
		}
	}
	// A zone that is no longer stored (its record was tombstoned) loses its snapshot (the r2 review's S7). Its
	// orphaned rrsets stay — a zone remove does not cascade (the plan puts a zone delete behind a request) — and are
	// named here: an orphan can be deleted, never updated (the zone-existence rule).
	const stored = new Set(zones.map((z) => foldKey(z.name)));
	const orphans = rrsets.filter((rr) => !stored.has(foldKey(rr.zone)));
	if (orphans.length > 0) {
		log(`${orphans.length} rrset record${orphans.length === 1 ? " names" : "s name"} no stored zone (orphaned by a zone remove — they stay until their own removes)`);
	}
	if (typeof snapshots.names === "function" && typeof snapshots.forget === "function") {
		for (const key of snapshots.names()) {
			if (!stored.has(key)) snapshots.forget(key);
		}
	}
	return results;
}
