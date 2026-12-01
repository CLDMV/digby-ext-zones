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

import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { ZoneErrorCode } from "../../../lib/errors.mjs";
// The view-name grammar, duplicated here as everywhere in zones (views' names.mjs is the source).
const VIEW_NAME = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const isViewName = (name) => typeof name === "string" && VIEW_NAME.test(name);
import { buildPlan, RESOLVE_BATCH_MAX } from "../../../lib/resolve.mjs";

/**
 * Resolve a view's removal from every zone that references it (§11.3): the dry run answers the plan and writes
 * nothing; the real run answers the conflicts or writes, zone by zone, in plan order.
 * @param {{ view: string, resolutions?: object, conflicts?: object[], strict?: boolean, dryRun?: boolean }} input
 * @returns {Promise<object>} the plan (`dryRun`), `{ status: "conflicts", conflicts, ignored }` or
 *   `{ status: "resolved", zones }` (the real run)
 * @throws {import("../../../lib/errors.mjs").ZoneError} BAD_VIEW on a view that is not a name; BAD_RESOLUTION (RS-2,
 *   RS-3); RESOLVE_TOO_LARGE (RS-5); a preview refusal (RS-6); RESOLVE_STALE (RS-8); VIEW_CONFLICT under `strict`
 */
export default async function resolve({ view, resolutions = {}, conflicts = [], strict = false, dryRun = false } = {}) {
	if (typeof view !== "string" || !isViewName(view)) {
		// Refusals go out as ANSWERS (the record leaves' pattern): an action that says no ran correctly — it is
		// reverted with the reason, never parked as a code fault.
		throw answer("BAD_VIEW", `view ${JSON.stringify(view)} is not a view name (the grammar views' names.mjs defines)`, { field: "view" });
	}
	const zoneRows = await self.host.records.query("zone");
	const rrsetRows = await self.host.records.query("rrset");

	const plan = buildPlan({ view, resolutions, conflicts, zones: zoneRows, rrsets: rrsetRows });

	if (dryRun) return plan;

	// The plan's refusals: the real run throws the first refusal in table order (RS-2's entries, then RS-6's
	// previews — RS-5 already threw at build), with every zone's refusals in the details, and writes nothing.
	const refused = plan.zones.filter((zone) => zone.refusals.length > 0);
	if (refused.length > 0) {
		const first = refused[0].refusals[0];
		// Every zone's refusals travel in the answer's `fields` (the answer mechanism's detail channel — a string
		// map): zone name → its refusal codes, in table order.
		throw answer(first.code, first.message, { field: "resolutions", fields: Object.fromEntries(refused.map((zone) => [zone.zone, zone.refusals.map((r) => r.code).join(",")])), ...(first.owner ? { owner: first.owner } : {}) });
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
		return { status: "conflicts", conflicts: unresolved, ignored: plan.ignored };
	}

	// The writes (§11.5): per zone in plan order — the rrset batch(es) (choices first, then the moves or the tagged
	// deletes), then the zone update. Single-type batches of at most 200. Every write carries ifRevision.
	try {
		for (const zone of plan.zones) {
			const items = zone.writes.map(({ owner, type, ...item }) => item);
			for (let at = 0; at < items.length; at += RESOLVE_BATCH_MAX) {
				const res = await self.host.records.apply({ recordType: "rrset", op: "batch", items: items.slice(at, at + RESOLVE_BATCH_MAX) });
				assertBatch(res, items.slice(at, at + RESOLVE_BATCH_MAX));
			}
			if (zone.zoneWrite) {
				const { recordType, ...mutation } = zone.zoneWrite;
				await self.host.records.apply({ recordType, ...mutation });
			}
		}
	// catch-exempt: RS-8's single always-throws site (§11.3) — the store answered `conflict` (the data changed after the preflight read) and the refusal is rethrown as RESOLVE_STALE; anything else rethrows unchanged, and with transactions on the whole action rolls back
	} catch (err) {
		if (err?.code === "conflict") {
			throw answer(ZoneErrorCode.RESOLVE_STALE, "the zones changed while the plan was being applied — re-run the dry run and review again", { cause: err?.message });
		}
		throw err;
	}

	return { status: "resolved", zones: plan.zones.map(({ writes, zoneWrite, ...entry }) => entry) };
}

/**
 * Assert a batch's result item for item: the status must be `applied` with one result per item and each landed. A
 * `conflict` result is the RS-8 race and is rethrown as RESOLVE_STALE by the leaf's catch; any other refusal
 * rethrows as itself.
 * @param {object|null} res - the batch's apply outcome
 * @param {object[]} chunk - the batch's items, in order
 */
function assertBatch(res, chunk) {
	if (!res || res.status !== "applied" || !Array.isArray(res.results) || res.results.length !== chunk.length) {
		throw answer(ZoneErrorCode.RESOLVE_STALE, "a batch did not land as planned — re-run the dry run and review again", { cause: res });
	}
	for (const result of res.results) {
		// The landed statuses: applied (the write landed), tombstoned (a delete wrote its tombstone), noop (already
		// gone — idempotent), rebased (the store rebased the write). A `review` result is set aside, not landed: the
		// item must be re-run, so the whole plan is stale.
		if (!["applied", "tombstoned", "noop", "rebased"].includes(result?.status)) {
			throw answer(ZoneErrorCode.RESOLVE_STALE, `a batch item did not land (${result?.status ?? "no status"}) — re-run the dry run and review again`, { cause: result });
		}
	}
}
