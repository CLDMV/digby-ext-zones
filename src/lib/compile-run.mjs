/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/compile-run.mjs
 *	@Date: 2026-11-29T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The persisted compile pass (CLDMV/digby#55): every stored zone record, compiled from the rrset records
 * stored with it, into the snapshot state — with the serial the compiler computed (`nextSerial`, src/lib/compiler.mjs)
 * written back onto the zone record. The plan's §6.4: the zone's `serial` is server-written, and a compile that changes
 * a view's content bumps it. The pass runs from the root leaf's debounce (on `data:changed`) and from
 * `self.zones.recompile`; it is pure over injected `query` / `apply` so the unit suite runs it with no host.
 *
 * A zone that refuses to compile (an incomplete one — no apex NS yet, or a half-built import) does not fail the pass:
 * it is reported `{ ok: false, code }` and its last good snapshot (if any) stands. A zone whose compiled serial equals
 * the stored one is left alone — no write, no `data:changed`, the pass converges after the one bump that a change
 * earns.
 */

import { compileZone, foldKey } from "./compiler.mjs";
import { ZoneError } from "./errors.mjs";
import { zoneValueOf } from "./records.mjs";
import { snapshotOf, setSnapshot } from "./state.mjs";

/** The lib state's snapshot store, as {@link compileAll}'s `snapshots` shape. */
const libSnapshots = { get: snapshotOf, set: setSnapshot };

/**
 * Run the persisted compile pass over every stored zone.
 *
 * @param {object} opts
 * @param {(type: "zone" | "rrset") => Promise<object[]>} opts.query - the record reads (the declaring extension's own
 *   `self.host.records.query`)
 * @param {(mutation: object) => Promise<object>} opts.apply - the record write (the serial bump lands through it, so
 *   the zone record's `serial` stays server-written)
 * @param {{ now?: Date|number }} [opts.options] - pinned clock for the `date` serial policy (tests)
 * @param {{ get(name: string): object|null, set(name: string, snapshot: object): void }} [opts.snapshots] - the
 *   snapshot store (default: the lib state)
 * @returns {Promise<Array<{ zone: string, ok: boolean, serial?: number, changed?: boolean, code?: string|null, message?: string }>>}
 *   one entry per zone record, in store order
 */
export async function compileAll({ query, apply, options = {}, snapshots = libSnapshots } = {}) {
	const zones = await query("zone");
	const rrsets = await query("rrset");
	const results = [];
	for (const zone of zones) {
		const mine = rrsets.filter((r) => foldKey(r.zone) === foldKey(zone.name));
		// The serial's base: the last compiled snapshot when there is one, else the record's stored serial — so a first
		// compile after a boot continues from the serial already persisted, never regresses below it.
		const previous = snapshots.get(zone.name) ?? (Number.isInteger(zone.serial) ? { serial: zone.serial } : null);
		try {
			const snap = compileZone(zoneValueOf(zone), mine, previous, options);
			snapshots.set(zone.name, snap);
			const changed = snap.serial !== zone.serial;
			if (changed) {
				await apply({ recordType: "zone", op: "update", id: zone.id, fields: { serial: snap.serial }, ifRevision: zone.rowVersion });
			}
			results.push({ zone: zone.name, ok: true, serial: snap.serial, changed });
		} catch (err) {
			// A zone that refuses to compile is reported, not thrown: the pass serves the zones that do compile, and an
			// incomplete zone (built record by record) stays skipped until its records complete it.
			results.push({ zone: zone.name, ok: false, code: err instanceof ZoneError ? err.code : null, message: err?.message ?? String(err) });
		}
	}
	return results;
}
