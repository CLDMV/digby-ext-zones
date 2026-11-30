/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/state.mjs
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
 * @fileoverview The compiled snapshots' in-memory state: what the persisted compile pass produces per zone, keyed by
 * the zone's name in the codec's canonical folded form. Lib state is SHARED module state (slothlet composes leaves per
 * instance; `src/lib/` is imported once per process), so the root leaf's `activate()` clears it — a fresh host starts
 * with no snapshots and the first compile builds them from the store. The snapshot is what a consumer (the server's
 * authoritative lookup, later) reads; the durable part of the compile is the zone record's `serial` field, which the
 * compile pass writes back (the plan's §6.4: `serial` is server-written).
 */

import { foldKey } from "./compiler.mjs";

/** zone name (folded) → the frozen compiled snapshot of its last successful compile. */
const snapshots = new Map();

/**
 * The last compiled snapshot of a zone, or null when it never compiled on this host.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @returns {object|null}
 */
export function snapshotOf(name) {
	return snapshots.get(foldKey(name)) ?? null;
}

/**
 * Record a zone's freshly compiled snapshot.
 * @param {string} name - the zone's name (any spelling; folded internally)
 * @param {object} snapshot - the frozen compiled snapshot
 * @returns {void}
 */
export function setSnapshot(name, snapshot) {
	snapshots.set(foldKey(name), snapshot);
}

/**
 * Drop every snapshot — the root leaf's `activate()` runs it, so a composed host never sees a previous host's state
 * (lib state carries over between sequential hosts in one process; the test harness documents the limit).
 * @returns {void}
 */
export function clearSnapshots() {
	snapshots.clear();
}
