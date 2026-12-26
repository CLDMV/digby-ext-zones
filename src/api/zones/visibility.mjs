/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/visibility.mjs
 *	@Date: 2026-12-01T02:21:32-08:00 (1796120492)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:47-08:00 (1797808187)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Slothlet leaf — exposed at `self.zones.visibility({ zone, change })`: the editor's flip warning (CLDMV/digby#64
 * §10.6). The rrset preview is owner-local and content-blind, so it cannot see a zone-wide change: this leaf loads
 * the zone's stored rrsets, applies the draft, and derives visibility before and after — the address summary and
 * the §10.5 derivation, nothing compiled, nothing written. A zone that is not stored answers null. A draft whose
 * names do not parse faults (fail closed, digby#59 part 3 — the editor's drafts are its own rows).
 */

import { recordsOfZone } from "../../lib/state.mjs";
import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { foldKey, visibilityOf, zoneByKey } from "../../lib/compiler.mjs";
import { rrsetKeyOf, toAnswer } from "../../lib/records.mjs";

/**
 * @param {{ zone: string, change: { op: "set"|"delete", rrset: object } }} what - the zone's name and the draft:
 *   one rrset the editor is saving (`set`) or deleting (`delete`); matched by `id` when the draft carries one,
 *   else by its derived key (which names the source — a draft that omits `source` for a sourced row is appended,
 *   not replaced). A call whose `zone` is missing, not a string or empty is refused `invalid-request` on the
 *   `zone` field — a stale positional call or a null argument is a caller-shape error, never a silent null or a
 *   raw TypeError; `null` answers only a well-formed zone that is not stored.
 * @returns {Promise<{ zone: string, before: { effective: string, reason: string }, after: { effective: string, reason: string } }|null>}
 */
export default async function visibility(what) {
	const { zone, change } = what ?? {};
	if (typeof zone !== "string" || zone.length === 0) {
		throw answer("invalid-request", `zone is the zone's name, got ${JSON.stringify(zone)}`, { field: "zone" });
	}
	if (!change || (change.op !== "set" && change.op !== "delete") || !change.rrset || typeof change.rrset !== "object") {
		throw answer("invalid-request", `change is { op: "set" | "delete", rrset }, got ${JSON.stringify(change)}`, { field: "change" });
	}
	try {
		const key = foldKey(zone);
		const zoneRow = zoneByKey(await self.host.records.find("zone", { key }))?.zone ?? null;
		if (!zoneRow) return null;
		const rows = (await recordsOfZone(key, self.host.records)).readable;
		const privateRanges = await self.host.settings.get("privateRanges");
		const before = visibilityOf(zoneValue(zoneRow), rows, privateRanges);
		const applied = applyDraft(rows, change, key);
		const after = visibilityOf(zoneValue(zoneRow), applied, privateRanges);
		return { zone: zoneRow.name, before: pick(before), after: pick(after) };
	} catch (err) {
		// The read command's answer boundary: a ZoneError refusal becomes an answer (the draft broke a rule the
		// record preview would refuse at save); a store fault propagates as the fault it is.
		throw toAnswer(err);
	}
}

/** The zone value the derivation reads (the visibility field rides; the draft never changes it). */
function zoneValue(row) {
	return { name: row.name, kind: row.kind, soa: row.soa, defaultTtl: row.defaultTtl, forward: row.forward, secondary: row.secondary, disabled: row.disabled === true, privateAddresses: row.privateAddresses ?? "local", visibility: row.visibility ?? "auto" };
}

/** The report the answer carries: the effective value and its reason, not the detail the operator does not need here. */
function pick(report) {
	return { effective: report.effective, reason: report.reason };
}

/**
 * The draft applied to the stored rows: `set` replaces the row the draft names (by `id`, else by its derived key)
 * or appends it; `delete` removes it. The rows are the stored rows as they are — the derivation parses what it
 * reads.
 * @param {object[]} rows
 * @param {{ op: string, rrset: object }} change
 * @param {string} zoneKey
 * @returns {object[]}
 */
function applyDraft(rows, change, zoneKey) {
	const draft = change.rrset;
	const matches = (row) => {
		if (typeof draft.id === "string" && draft.id) return row.id === draft.id;
		const key = rrsetKeyOf({ zone: row.zone, name: row.name, type: row.type, view: row.view ?? null, source: row.source ?? "manual" });
		return key === draftKey();
	};
	const draftKey = () => rrsetKeyOf({ zone: zoneKey, name: draft.name, type: draft.type, view: draft.view ?? null, source: draft.source ?? "manual" });
	if (change.op === "delete") return rows.filter((row) => !matches(row));
	const kept = rows.filter((row) => !matches(row));
	kept.push(draft);
	return kept;
}
