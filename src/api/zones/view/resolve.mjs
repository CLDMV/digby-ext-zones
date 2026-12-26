/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/api/zones/view/resolve.mjs
 */

/**
 * @fileoverview Slothlet leaf — exposed at `ext.<app>.zones.view.resolve` (CLDMV/digby#15 §11.1): the resolve half
 * of Z1. views' `remove` calls it (dry runs included); the manifest opens it to `@cldmv/digby-ext-views` alone —
 * `callers: { "view.resolve": [...] }`, the entry relative to this package's own mount (the slug), so it opens
 * `zones.view.resolve` — and it is not in `public`. THE LEAF HAS NO CATCH except the single always-throws RS-8 site:
 * nested leaf calls get no savepoint (actions.md), so a caught failure would commit partial zone writes — every
 * refusal and fault propagates and ends the action.
 */

import { readZoneRows, readRecordRows } from "../../../lib/compiler.mjs";
import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { ZoneErrorCode } from "../../../lib/errors.mjs";
// The view-name grammar, duplicated here as everywhere in zones (views' names.mjs is the source).
const VIEW_NAME = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const isViewName = (name) => typeof name === "string" && VIEW_NAME.test(name);
import { buildPlan, RESOLVE_BATCH_MAX } from "../../../lib/resolve.mjs";

/**
 * Resolve a view's removal from every zone that references it (§11.3): the dry run answers the plan and writes
 * nothing; the real run answers the conflicts or writes, zone by zone, in plan order, and only inside one
 * transactional action.
 * @param {{ view: string, resolutions?: object, conflicts?: object[], strict?: boolean, dryRun?: boolean }} input
 * @returns {Promise<object>} the plan (`dryRun`), `{ status: "conflicts", conflicts, ignored }` or
 *   `{ status: "resolved", zones, ignored, skipped }` (the real run; `skipped` names the zones that no longer used
 *   the view, so an admin whose entry for one went unused is told)
 * @throws {import("../../../lib/errors.mjs").ZoneError} BAD_VIEW on a view that is not a name; NEEDS_TRANSACTION (a
 *   real run outside an action); BAD_RESOLUTION (RS-2, RS-3, a real drop without `rows`); RESOLVE_TOO_LARGE (RS-5); a preview refusal (RS-6); RESOLVE_STALE (RS-8); VIEW_CONFLICT under `strict`
 */
export default async function resolve({ view, resolutions = {}, conflicts = [], strict = false, dryRun = false } = {}) {
	if (typeof view !== "string" || !isViewName(view)) {
		// Refusals go out as ANSWERS (the record leaves' pattern): an action that says no ran correctly — it is
		// reverted with the reason, never parked as a code fault.
		throw answer(ZoneErrorCode.BAD_VIEW, `view ${JSON.stringify(view)} is not a view name (the grammar views' names.mjs defines)`, { field: "view" });
	}
	// A failure partway through the writes can only be undone by the action's rollback: outside one transactional
	// action a real run is refused before it reads anything. `afterCommit` answers false when there is none.
	if (!dryRun && !self.host.actions.afterCommit(() => {})) throw answer(ZoneErrorCode.NEEDS_TRANSACTION, "a view is removed from its zones only inside one transaction, so a failure leaves nothing half changed — nothing was written");
	const zones = readZoneRows(await self.host.records.query("zone"));
	const records = readRecordRows(await self.host.records.query("rrset"));
	const zoneRows = zones.readable;
	const rrsetRows = records.readable;

	const plan = buildPlan({ view, resolutions, conflicts, zones: zoneRows, rrsets: rrsetRows, unread: records.damaged, zoneless: records.unreadable });

	if (dryRun) {
		// The dry run REPORTS everything and never throws a plan refusal (§11.3): the zone refusals and the plan
		// ones (RS-5, a malformed choice) ride the plan, and the internals are stripped to the §11.3/§11.4 shapes
		// (the z1b r2 review's should-fix 7) — no writes, no zoneWrite, no conflict rows.
		return {
			...plan,
			zones: plan.zones.map(({ writes, zoneWrite, unseen, ...entry }) => ({ ...entry, conflicts: entry.conflicts.map(({ movedRow, existingRow, ...c }) => c) }))
		};
	}

	// RS-1 is the RS table's head: a referencing zone with no entry refuses the run before anything else, with
	// the zone names in `fields` (the z1b r2 review's must-fix 4 — a zone that starts using the view between the
	// dry run and the real run can never slip through silently).
	if (plan.missing.length > 0) {
		throw answer(ZoneErrorCode.RESOLUTION_MISSING, `the plan is missing a resolution for ${plan.missing.length} referencing zone${plan.missing.length === 1 ? "" : "s"} (${plan.missing.join(", ")}) — every referencing zone needs an entry`, { field: "resolutions", fields: { zones: plan.missing.join(",") } });
	}

	// The remaining refusals, in RS TABLE ORDER across all zones (the z1b r2 review's should-fix 2): RS-2/RS-3's
	// BAD_RESOLUTION first, then RS-5's plan refusals, then RS-6's previews — a zone's early position does not
	// outrank an earlier rule. Every zone's refusals travel in the answer's `fields` (zone name → its refusal
	// codes, in table order), the plan refusals under `plan`, and the owner under `owner` (should-fix 4 — the
	// answer mechanism copies only field/fields/cause, so the owner rides `fields`).
	const rank = (code) => (code === ZoneErrorCode.BAD_RESOLUTION ? 1 : code === ZoneErrorCode.RESOLVE_TOO_LARGE ? 2 : 3);
	const refusals = [];
	for (const zone of plan.zones) for (const r of zone.refusals) refusals.push({ ...r, zone: zone.zone });
	for (const zone of plan.zones) if (zone.unseen) { zone.refusals.push({ code: ZoneErrorCode.BAD_RESOLUTION, message: `the drop for zone "${zone.zone}" does not say which records were shown (rows, from the dry run)` }); refusals.push({ ...zone.refusals.at(-1), zone: zone.zone }); }
	for (const r of plan.refusals) refusals.push({ ...r, zone: null });
	if (refusals.length > 0) {
		refusals.sort((a, b) => rank(a.code) - rank(b.code)); // stable: zone order within a rank
		const first = refusals[0];
		const perZone = Object.fromEntries(plan.zones.filter((zone) => zone.refusals.length > 0).map((zone) => [zone.zone, zone.refusals.map((r) => r.code).join(",")]));
		if (plan.refusals.length > 0) perZone.plan = plan.refusals.map((r) => r.code).join(",");
		throw answer(first.code, first.message, { field: "resolutions", fields: { ...perZone, ...(first.owner ? { owner: first.owner } : {}) } });
	}

	// RS-7: an unresolved conflict answers `{ status: "conflicts" }` — or VIEW_CONFLICT with `strict: true` — and
	// nothing is written. Nothing is staged: the caller holds the choices and every submit recomputes the plan.
	const unresolved = plan.zones.flatMap((zone) => zone.conflicts);
	if (unresolved.length > 0) {
		if (strict === true) {
			// The list itself rides the non-strict `{ status: "conflicts" }` answer (the dialog's shape); under
			// `strict` the answer names the field and counts, and the client re-runs the dry run for the list.
			throw answer(ZoneErrorCode.VIEW_CONFLICT, `the view's removal has ${unresolved.length} unresolved conflict${unresolved.length === 1 ? "" : "s"} — choose overwrite, keep or merge for each`, { field: "resolutions", fields: { unresolved: String(unresolved.length) } });
		}
		// The conflicts answer carries the §11.4 shape only (no movedRow/existingRow — the z1b r2 review's
		// should-fix 7).
		return { status: "conflicts", conflicts: unresolved.map(({ movedRow, existingRow, ...c }) => c), ignored: plan.ignored };
	}

	// Every write also sends the row as this run read it, so a record a backup restore has rewound is still written.
	const rowOf = new Map([...zones.stored, ...records.stored].map(([id, row]) => [id, { ...row }]));
	const withBase = (write) => ({ ...write, base: rowOf.get(write.id) });
	// The writes (§11.5): per zone in plan order — each choice's head as a SINGLE apply first, then the rrset
	// batch(es) (the choice tails, then the moves or the tagged deletes), then the zone update. Batches hold at most
	// 200 writes of one type. Every write carries ifRevision, and a failure anywhere rolls the whole action back.
	try {
		for (const zone of plan.zones) {
			for (const write of zone.writes.filter((w) => w.single)) {
				const { owner, type, single, ...item } = write;
				const res = await self.host.records.apply({ recordType: "rrset", ...withBase(item) });
				assertLanded(res, item);
			}
			const items = zone.writes.filter((w) => !w.single).map(({ owner, type, single, ...item }) => withBase(item));
			for (let at = 0; at < items.length; at += RESOLVE_BATCH_MAX) {
				const res = await self.host.records.apply({ recordType: "rrset", op: "batch", items: items.slice(at, at + RESOLVE_BATCH_MAX) });
				assertBatch(res, items.slice(at, at + RESOLVE_BATCH_MAX));
			}
			if (zone.zoneWrite) {
				const { recordType, ...mutation } = zone.zoneWrite;
				const res = await self.host.records.apply({ recordType, ...withBase(mutation) });
				assertLanded(res, mutation);
			}
		}
	// catch-exempt: always throws — the store answered `conflict` (the data changed after the plan's read) or `not-found` (a record was deleted after it), or hit the unique key on a retag (`invalid-request` with `field: "key"`), and the refusal is rethrown as RESOLVE_STALE; anything else rethrows unchanged, and with transactions on the whole action rolls back
	} catch (err) {
		if (err?.code === "conflict" || err?.code === "not-found" || (err?.code === "invalid-request" && err?.field === "key")) {
			throw answer(ZoneErrorCode.RESOLVE_STALE, "the zones changed while the plan was being applied — re-run the dry run and review again", { cause: err?.message });
		}
		throw err;
	}

	return { status: "resolved", zones: plan.zones.map(({ writes, zoneWrite, unseen, ...entry }) => entry), ignored: plan.ignored, skipped: plan.skipped };
}

/**
 * Assert a batch's result item for item: the status must be `applied` with one result per item and each landed. A
 * result that did not land (a `conflict`, the RS-8 race, or a `review`) throws RESOLVE_STALE here. `rebased` is refused (the parent-mandated nit): rrset declares no mergeable fields today, so
 * a rebase cannot happen — and if one ever could, silently accepting a rebased write would weaken the
 * compare-and-swap the plan's ifRevision guard promises.
 * @param {object|null} res - the batch's apply outcome
 * @param {object[]} chunk - the batch's items, in order
 */
function assertBatch(res, chunk) {
	if (!res || res.status !== "applied" || !Array.isArray(res.results) || res.results.length !== chunk.length) {
		throw answer(ZoneErrorCode.RESOLVE_STALE, "a batch did not land as planned — re-run the dry run and review again", { cause: res });
	}
	for (const result of res.results) {
		// The landed statuses: applied (the write landed), tombstoned (a delete wrote its tombstone), noop (already
		// gone — idempotent). A result carrying a `review` isn't what was planned: the write was set aside, or a
		// delete landed on a row that changed after the read. The whole plan is stale. A `rebased` result is refused outright (see above).
		if (!["applied", "tombstoned", "noop"].includes(result?.status) || result.review) {
			throw answer(ZoneErrorCode.RESOLVE_STALE, `a batch item did not land (${result?.status ?? "no status"}) — re-run the dry run and review again`, { cause: result });
		}
	}
}

/**
 * Assert a SINGLE apply (a choice's head, the zone update) landed: the store answered one of the LANDED statuses —
 * `applied` for an update, `tombstoned` for a delete, `noop` when the row was already gone. A `review` or a
 * `conflict` means the data changed after the preflight read — the leaf's catch turns it into RESOLVE_STALE (the
 * z1b r2 review's should-fix 10: the zone write's result is checked like a batch's, not trusted).
 * @param {object|null} res - the apply outcome
 * @param {object} item - the write that was applied
 */
function assertLanded(res, item) {
	if (!res || !["applied", "tombstoned", "noop"].includes(res.status) || res.review) {
		throw answer(ZoneErrorCode.RESOLVE_STALE, `a write did not land (${res?.status ?? "no result"}) — re-run the dry run and review again`, { cause: res ?? item });
	}
}
