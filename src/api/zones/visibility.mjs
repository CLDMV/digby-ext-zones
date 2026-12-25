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
 * the §10.5 derivation, nothing served, nothing written. A zone that is not stored answers null. A draft whose
 * names do not parse faults (fail closed, digby#59 part 3 — the editor's drafts are its own rows). A draft of a `set`
 * is judged as its save would be; records that are set aside already don't stop the answer (CLDMV/digby#77).
 */

import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { previewAside } from "../../lib/check.mjs";
import { foldKey } from "../../lib/compiler.mjs";
import { visibilityNow } from "../../lib/privacy.mjs";
import { judge, rowOwnerKey, rrsetKeyOf, toAnswer, zoneValueOf } from "../../lib/records.mjs";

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
		const zoneRow = (await self.host.records.find("zone", { key }))[0] ?? null;
		if (!zoneRow) return null;
		const rows = await self.host.records.find("rrset", { zone: key });
		const privateRanges = await self.host.settings.get("privateRanges");
		const value = zoneValueOf(zoneRow);
		const applied = applyDraft(rows, change, key);
		if (change.op === "set") judgeDraft(value, rows, applied, change.rrset, key);
		return { zone: zoneRow.name, before: report(value, rows, privateRanges), after: report(value, applied, privateRanges) };
	} catch (err) {
		// The read command's answer boundary: a ZoneError refusal becomes an answer (the draft broke a rule the
		// record preview would refuse at save); a store fault propagates as the fault it is.
		throw toAnswer(err);
	}
}

/**
 * The draft of a `set`, judged as its save: by the rows of its name. A name that can't be read has none, and the draft
 * is then refused by itself.
 */
function judgeDraft(value, rows, applied, draft, zoneKey) {
	const name = rowOwnerKey({ zone: zoneKey, name: draft.name });
	const atName = (list) => list.filter((row) => row === draft || (name !== null && rowOwnerKey(row) === name));
	judge(value, atName(rows), atName(applied), { written: [draft], parse: (row) => row !== draft, lookOf: previewAside });
}

/** The report the answer carries: the effective value and its reason, not the detail the operator does not need here. */
function report(value, rows, privateRanges) {
	const found = visibilityNow(value, rows, privateRanges, true);
	// Nobody can say: a disabled zone stays unseen outside.
	if (found === null) return { effective: value.disabled ? "private" : "all", reason: "AUTO_UNKNOWN" };
	return { effective: found.visibility.effective, reason: found.visibility.reason };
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
		// A stored row whose name can't be read is set aside and is no draft's: it has no key to compare.
		if (rowOwnerKey({ zone: row.zone, name: row.name }) === null) return false;
		const key = rrsetKeyOf({ zone: row.zone, name: row.name, type: row.type, view: row.view ?? null, source: row.source ?? "manual" });
		return key === draftKey();
	};
	const draftKey = () => rrsetKeyOf({ zone: zoneKey, name: draft.name, type: draft.type, view: draft.view ?? null, source: draft.source ?? "manual" });
	if (change.op === "delete") return rows.filter((row) => !matches(row));
	const kept = rows.filter((row) => !matches(row));
	kept.push(draft);
	return kept;
}
