/*
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/resolve.mjs
 */

/**
 * @fileoverview The view.resolve PLAN BUILDER (CLDMV/digby#15 §11.3): for every zone in the references of `view`, the
 * writes the view's resolution needs, the dry-run report, the conflicts (§11.4) and their choices, and the RS-6
 * post-state preview. Pure: the rows are injected (the leaf reads them), the writes are DESCRIBED here and applied by
 * the leaf — no store access, and no catch but the preview's, which only reports ZoneErrors (the leaf's single always-throws site wraps the applies, RS-8). M6 is built
 * in: a zone's view list is `forward.views` on a forward zone and `secondary.views` on a stub, REQUIRED (ZR-2); a
 * drop may empty it to `[]` (RS-4 is gone — nothing widens); a `["*"]` list never names `view`, so it is untouched.
 */

import { foldKey, storedKey, IMPLICIT_VIEW } from "./compiler.mjs";
import { safeText } from "./aside-state.mjs";
// The view-name grammar, duplicated here as everywhere in zones (views' names.mjs is the source; the regex is
// 1–32 characters, a lowercase letter first, no trailing hyphen — IMPLICIT_VIEW's "all" is never a view).
const VIEW_NAME = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const isViewName = (name) => typeof name === "string" && VIEW_NAME.test(name);
import { previewAside, previewRefusal, unreadNameError } from "./check.mjs";
import { judge, previewRemaining, rrsetKeyOf, rrsetValueOf, zoneValueOf } from "./records.mjs";
import { ZoneError, ZoneErrorCode } from "./errors.mjs";
// The builder's refusals go out as ANSWERS (an action that says no ran correctly — reverted with the reason, never
// parked): the same shape the record leaves and the resolve leaf answer with, browser-safe.
import { answer } from "@cldmv/rummage/answer";

/** RS-5: the plan moves or deletes at most this many rrsets in total. */
export const RESOLVE_RRSET_LIMIT = 2000;
/** RS-5: a third of the action's 15 s, and what a removal costs in ms: per stored rrset, per write, per write and stored rrset. */
const RESOLVE_COST = Object.freeze({ limit: 5000, stored: 0.02, write: 2, scan: 0.008 });
/** The most rrsets one removal may move or delete while `stored` of them exist. */
export const resolveLimit = (stored) => Math.min(RESOLVE_RRSET_LIMIT, Math.max(0, Math.floor((RESOLVE_COST.limit - RESOLVE_COST.stored * stored) / (RESOLVE_COST.write + RESOLVE_COST.scan * stored))));
/** The compiler's own default for a zone that sets none. */
const DEFAULT_TTL = 3600;
/** §11.5: one batch apply carries at most this many single-type writes (rummage's own BATCH_MAX). */
export const RESOLVE_BATCH_MAX = 200;

/** The types a `merge` choice is refused on (RS-3: only a type whose `choices` include it; the wire codec does not
 * declare choices yet, so the rule is the design's explicit pair). The numbers are the RFC type codes (5 = CNAME,
 * RFC 1035; 39 = DNAME, RFC 6672) — the wire constants, stated here rather than read through the codec seam, whose
 * live namespace is captured only after activate (a module-load read would be undefined). */
const TYPE_CNAME = 5;
const TYPE_DNAME = 39;
const noMergeTypes = () => new Set([TYPE_CNAME, TYPE_DNAME]);

/**
 * Validate one resolutions entry (RS-2): exactly `{ replace: <grammar name ≠ view> }`, or `{ drop: true }` with the
 * `rows` and `forward` the dry run showed for it (a real run needs `rows`; the leaf refuses a drop without them).
 * @param {string} view
 * @param {unknown} entry
 * @returns {{ action: "replace", to: string }|{ action: "drop", rows: object[]|null, forward: object|null }|null} null: the entry is malformed (the caller
 *   reports it as the zone's refusal — the dry run reports, the real run throws)
 */
export function parseResolution(view, entry) {
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
	const keys = Object.keys(entry);
	if (Object.hasOwn(entry, "drop")) {
		if (entry.drop !== true || keys.some((k) => !["drop", "rows", "forward"].includes(k))) return null;
		if (entry.rows !== undefined && !(Array.isArray(entry.rows) && entry.rows.every(isSeen))) return null;
		return { action: "drop", rows: entry.rows ?? null, forward: entry.forward ?? null };
	}
	if (keys.length !== 1) return null;
	if (keys[0] === "replace") {
		const to = entry.replace;
		if (typeof to !== "string" || !isViewName(to) || to === IMPLICIT_VIEW || to === view) return null;
		return { action: "replace", to };
	}
	return null;
}

/**
 * Validate one conflict choice (§11.4): `{ zone, owner, type, source, choice, existing, moved }`, the two rows as the
 * dry run showed them, and `merge` for a merge. `choice` must be one of the conflict's own choices. Malformed → null
 * (BAD_RESOLUTION).
 * @param {unknown} choice
 * @returns {object|null}
 */
export function parseChoice(choice) {
	if (choice === null || typeof choice !== "object" || Array.isArray(choice)) return null;
	const { zone, owner, type, source, choice: pick, existing, moved, merge } = choice;
	if (typeof zone !== "string" || typeof owner !== "string" || !Number.isInteger(type) || typeof source !== "string") return null;
	if (pick !== "overwrite" && pick !== "keep" && pick !== "merge") return null;
	if (!isSeen(existing) || !isSeen(moved)) return null;
	return { zone, owner, type, source, choice: pick, existing, moved, ...(pick === "merge" ? { merge } : {}) };
}

const isSeen = (r) => r !== null && typeof r === "object" && typeof r.id === "string" && Number.isInteger(r.version);
/** What the admin is shown of a record: every field a choice can overwrite or delete. */
const shown = (row) => ({ id: row.id, version: row.rowVersion, ttl: row.ttl ?? null, records: [...(row.records ?? [])], comment: row.comment ?? null });
const shownIn = (rows) => rows.map((row) => ({ owner: row.name, type: row.type, source: row.source ?? "manual", ...shown(row) }));
/** A stored record's name for a refusal: as it is, and made safe when it can't be read (CLDMV/digby#151). */
const ownerOf = (row) => (storedKey(row.name) === null ? safeText(row.name) : row.name);
/** THE RULE: what a choice carries back is what would be shown for it now. Every shown field counts; absent reads as null. */
function sameShown(given, now) {
	if (now === null || typeof now !== "object") return (given ?? null) === (now ?? null);
	if (given === null || typeof given !== "object" || (Array.isArray(now) && given.length !== now.length)) return false;
	return Object.keys(now).every((key) => sameShown(given[key], now[key]));
}
const byId = (rows) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
/** A zone row's view list (M6): `forward.views` on a forward zone, `secondary.views` on a stub, nothing otherwise. */
export function viewListOf(zoneRow) {
	if (zoneRow?.kind === "forward") return Array.isArray(zoneRow.forward?.views) ? zoneRow.forward.views : null;
	if (zoneRow?.kind === "stub") return Array.isArray(zoneRow.secondary?.views) ? zoneRow.secondary.views : null;
	return null;
}

/** §11.3's `forward` for a zone whose list the plan does not touch: "a forward or stub zone's view list before
 * and after (M6); null when it doesn't name the view" — a forward or stub zone is referenced ONLY through its
 * list, so a planned one always names the view: before and after are the unchanged list (nothing planned changes
 * it). A primary zone has no list and stays null. (The "it" is read as the LIST; the shape is under design review
 * for this reading — flagged in the z1b r2 round's report.) */
function unchangedForwardOf(zoneRow) {
	const list = viewListOf(zoneRow);
	return Array.isArray(list) ? { before: [...list], after: [...list] } : null;
}

/** Does the zone reference `view`: an rrset tagged with it, or a list entry? (`*` is not a name.) */
function referencesOf(zoneRow, rrsetRows, view) {
	if (rrsetRows.some((row) => row?.zone === zoneRow.key && row?.view === view)) return true;
	const list = viewListOf(zoneRow);
	return Array.isArray(list) && list.includes(view);
}

/** The list after the action: a replace swaps `view` for `to` (de-duplicated when `to` is already listed); a drop
 * removes `view`, possibly leaving `[]` (M6: nothing widens). */
export function listAfter(list, view, action, to) {
	const out = [];
	for (const name of list) {
		if (action === "drop" && name === view) continue; // the entry goes; the list may empty to [] (M6: nothing widens)
		const next = action === "replace" && name === view ? to : name;
		if (!out.includes(next)) out.push(next); // de-duplicated when `to` is already listed
	}
	return out;
}

/**
 * Build the plan (§11.3). Nothing is thrown for a zone's own refusal — the dry run reports everything; the caller
 * throws on the real run — in RS TABLE order across all zones (RS-1's missing first, then RS-2/RS-3's
 * BAD_RESOLUTION, then RS-5, then RS-6's previews). RS-2's malformed entries become the zone's refusals with
 * `action: null`; the RS-5 cap and a malformed choice are PLAN refusals (no zone slot carries them).
 * @param {{ view: string, resolutions: object, conflicts: object[], zones: object[], rrsets: object[], unread?: Map<string, unknown> }} input -
 *   `unread` are the damaged ones among the rrsets, by `id`
 * @returns {{ zones: object[], missing: string[], skipped: string[], ignored: object[], refusals: object[] }}
 */
export function buildPlan({ view, resolutions = {}, conflicts = [], zones, rrsets, unread }) {
	const zoneRows = Array.isArray(zones) ? zones : [];
	const rrsetRows = Array.isArray(rrsets) ? rrsets : [];
	if (resolutions === null || typeof resolutions !== "object" || Array.isArray(resolutions)) {
		throw answer(ZoneErrorCode.BAD_RESOLUTION, "resolutions is an object keyed by zone name", { field: "resolutions" });
	}
	if (!Array.isArray(conflicts)) {
		throw answer(ZoneErrorCode.BAD_RESOLUTION, "conflicts is an array of choices", { field: "conflicts" });
	}

	const missing = [];
	const skipped = [];
	const ignored = [];
	const planRefusals = [];
	const planZones = [];
	let total = 0;

	// The choices by zone: keyed by foldKey(owner)|type|source for the match, in given order. A zone's entry is
	// consumed when the zone is processed; whatever is left after the loop belongs to skipped, missing or
	// unplanned zones and is reported in `ignored` (§11.4 — the z1b r2 review's should-fix 6).
	const choicesByZone = new Map();
	for (const raw of conflicts) {
		const choice = parseChoice(raw);
		if (!choice) {
			// RS-3's malformed shape is a PLAN refusal: the dry run reports it, the real run throws it.
			planRefusals.push({ code: ZoneErrorCode.BAD_RESOLUTION, message: "every conflict choice is { zone, owner, type, source, choice, existing, moved } (and merge for a merge), the rows as the dry run showed them" });
			continue;
		}
		if (!choicesByZone.has(choice.zone)) choicesByZone.set(choice.zone, []);
		choicesByZone.get(choice.zone).push(choice);
	}

	for (const zoneRow of zoneRows) {
		const zoneName = zoneRow?.name;
		const referenced = referencesOf(zoneRow, rrsetRows, view);
		const tagged = rrsetRows.filter((row) => row?.zone === zoneRow.key && row?.view === view);
		const zoneChoices = choicesByZone.get(zoneName) ?? [];
		const given = Object.hasOwn(resolutions, zoneName);
		const entry = given ? parseResolution(view, resolutions[zoneName]) : null;
		if (given && entry === null) {
			// A malformed entry: the zone is planned with no action and the refusal reported (thrown on the real run).
			// The zone's rrsets count is its TAGGED count, not zero (the z1b r2 review's nit).
			planZones.push({ zone: zoneName, kind: zoneRow.kind, action: null, to: null, rrsets: tagged.length, forward: unchangedForwardOf(zoneRow), conflicts: [], refusals: [{ code: ZoneErrorCode.BAD_RESOLUTION, message: `the resolution for zone "${zoneName}" is neither { replace: <view name> } nor { drop: true, rows, forward }` }], rows: shownIn(tagged), writes: [], zoneWrite: null });
			continue;
		}
		if (!referenced) {
			if (given) skipped.push(zoneName); // the zone no longer references the view: a retry is safe (§11.3)
			continue;
		}
		if (!given) {
			// RS-1: the zone references the view with no entry. It is reported in `missing` AND planned with
			// `action: null` — the §11.3 shape's zones entry (kind, rrsets, forward) so the dialog has something
			// to show for every zone (the z1b r2 review's should-fix 1).
			missing.push(zoneName);
			total += tagged.length;
			planZones.push({ zone: zoneName, kind: zoneRow.kind, action: null, to: null, rrsets: tagged.length, forward: unchangedForwardOf(zoneRow), conflicts: [], refusals: [], rows: shownIn(tagged), writes: [], zoneWrite: null });
			continue;
		}

		// The zone is FULLY planned here: its choices are consumed (matched, re-asked, refused or ignored). A
		// skipped, missing or malformed-entry zone's choices stay in the map and are reported in `ignored`.
		choicesByZone.delete(zoneName);
		const moving = tagged;
		total += moving.length;
		const action = entry.action;
		const to = action === "replace" ? entry.to : null;
		const refusals = []; // the zone's refusals: RS-3's out-of-choices choice, and RS-6's preview (reported here, thrown on the real run)

		// The conflicts (§11.4): a moving rrset whose (owner, type, source) already exists tagged `to` in the same
		// zone. An untagged rrset there is not a conflict — the override (§10.3) is the intended result.
		const list = viewListOf(zoneRow);
		const conflictsHere = [];
		const unresolved = [];
		if (action === "replace") {
			// A record whose name can't be read can't be written, so it can't be moved (CLDMV/digby#151).
			for (const row of moving.filter((row) => storedKey(row.name) === null)) {
				const { code, message } = unreadNameError(zoneName, row);
				refusals.push({ code, message: `${message}; it can't be moved to another view`, owner: ownerOf(row) });
			}
			// The target view's rows, looked up once: a row's slot is its owner, type and source. A name that can't be read
			// has none.
			const slot = (row) => {
				const name = storedKey(row.name);
				return name === null ? null : `${name}|${row.type}|${row.source}`;
			};
			const targets = new Map(rrsetRows.filter((row) => row?.zone === zoneRow.key && row?.view === to && slot(row) !== null).map((row) => [slot(row), row]));
			// The store holds one record per key, and a record whose name can't be read still holds its own: a move onto it
			// would be refused at the write.
			const held = new Map(rrsetRows.filter((row) => storedKey(row?.name) === null).map((row) => [row.key, row]));
			for (const moved of moving.filter((row) => storedKey(row.name) !== null)) {
				const blocker = held.get(rrsetKeyOf({ ...moved, view: to }));
				if (!blocker) continue;
				const { code, message } = unreadNameError(zoneName, blocker);
				refusals.push({ code, message: `${message}; it still holds the place "${moved.name}" would be moved to`, owner: ownerOf(blocker) });
			}
			for (const moved of moving) {
				const existing = targets.get(slot(moved));
				if (!existing) continue;
				const choices = noMergeTypes().has(moved.type) ? ["overwrite", "keep"] : ["overwrite", "keep", "merge"];
				conflictsHere.push({
					movedRow: moved,
					existingRow: existing,
					zone: zoneName,
					owner: moved.name,
					type: moved.type,
					source: moved.source ?? "manual",
					moved: shown(moved),
					existing: shown(existing),
					merge: choices.includes("merge") ? { ttl: minTtl(existing.ttl, moved.ttl, zoneRow) } : null,
					choices,
					changed: false
				});
			}
		}

		// Apply the given choices to the conflicts (§11.4): what the choice carries must still match what is shown now; a mismatched choice is
		// unresolved and re-asked flagged `changed`; a choice for a conflict that is gone is reported in `ignored`.
		const givenChoices = zoneChoices;
		total += conflictsHere.length; // a conflict can write both rows
		const applied = new Map(); // moved.id → { choice, existingRow, movedRow }
		const same = (c, given) => foldKey(c.owner) === foldKey(given.owner) && c.type === given.type && c.source === given.source;
		const refused = new Set(); // conflicts given two choices: refused, whichever came first
		for (const conflict of conflictsHere) {
			if (givenChoices.filter((given) => same(conflict, given)).length < 2) continue;
			refused.add(conflict);
			refusals.push({ code: ZoneErrorCode.BAD_RESOLUTION, message: `the conflict at "${conflict.owner}" was given more than one choice — send one`, owner: conflict.owner });
		}
		for (const givenChoice of givenChoices) {
			const conflict = conflictsHere.find((c) => same(c, givenChoice));
			if (refused.has(conflict)) continue;
			if (!conflict) {
				const left = action === "replace" ? moving.find((row) => storedKey(row.name) === foldKey(givenChoice.owner) && row.type === givenChoice.type && (row.source ?? "manual") === givenChoice.source) : null;
				if (left) {
					if (!unresolved.some((u) => u.existing === null && same(u, givenChoice))) unresolved.push({ zone: zoneName, owner: left.name, type: left.type, source: left.source ?? "manual", moved: shown(left), existing: null, choices: [], changed: true });
				} else ignored.push(givenChoice);
				continue;
			}
			if (!conflict.choices.includes(givenChoice.choice)) {
				// RS-3: a choice outside the conflict's own choices is the zone's refusal (reported on the dry run,
				// thrown on the real run in table order) — the conflict itself stays unresolved and is re-asked.
				refusals.push({ code: ZoneErrorCode.BAD_RESOLUTION, message: `a ${givenChoice.choice} choice is not among the conflict's choices (${conflict.choices.join(", ")})`, owner: conflict.owner });
				continue;
			}
			if (!sameShown(givenChoice.existing, conflict.existing) || !sameShown(givenChoice.moved, conflict.moved) || (givenChoice.choice === "merge" && !sameShown(givenChoice.merge, conflict.merge))) {
				conflict.changed = true; // re-ask with the current rows (§11.4)
				unresolved.push(conflict);
				continue;
			}
			applied.set(conflict.moved.id, { choice: givenChoice.choice, conflict, existingRow: conflict.existingRow, movedRow: conflict.movedRow });
		}
		for (const conflict of conflictsHere) {
			if (!applied.has(conflict.moved.id) && !unresolved.includes(conflict)) unresolved.push(conflict);
		}

		if (action === "drop" && entry.rows) {
			const now = { rows: shownIn(moving), forward: list?.includes(view) ? { before: [...list], after: listAfter(list, view, action, to) } : null };
			// Only the list as it was is compared: what the drop leaves behind follows from it, and the first preview
			// of a forward zone, made before any action was picked, shows the list unchanged as `after`.
			const compared = { rows: byId(now.rows), forward: now.forward && { before: now.forward.before } };
			if (!sameShown({ rows: byId(entry.rows), forward: entry.forward }, compared)) unresolved.push({ zone: zoneName, action: "drop", changed: true, ...now });
		}
		const touched = [...moving, ...[...applied.values()].filter((a) => a.choice !== "keep").map((a) => a.existingRow)];
		for (const row of touched) if ((row.source ?? "manual") !== "manual") refusals.push({ code: ZoneErrorCode.BAD_SOURCE, message: `"${ownerOf(row)}" is written by another extension (source "${row.source}"); change it there`, owner: ownerOf(row) });
		// The rrset writes (§11.5's order): the conflict choices first, then the moves or the tagged deletes. Every
		// write carries ifRevision from the preflight read.
		const writes = [];
		for (const appliedRow of applied.values()) {
			const { choice, conflict } = appliedRow;
			if (choice === "overwrite") {
				// The head (the staying row's update) is a SINGLE apply before the batch, with the moved row's delete after it.
				const { records, ttl, comment } = conflict.movedRow;
				writes.push({ op: "update", id: conflict.existing.id, fields: { records: [...records], ttl: ttl ?? null, comment: comment ?? null }, ifRevision: conflict.existing.version, owner: conflict.owner, type: conflict.type, single: true });
				writes.push({ op: "delete", id: conflict.moved.id, ifRevision: conflict.moved.version, owner: conflict.owner, type: conflict.type });
			} else if (choice === "keep") {
				writes.push({ op: "delete", id: conflict.moved.id, ifRevision: conflict.moved.version, owner: conflict.owner, type: conflict.type });
			} else {
				const records = [...new Set([...(conflict.existing.records ?? []), ...(conflict.moved.records ?? [])])];
				const { ttl } = conflict.merge;
				// The merge's update is the pair's head, single like the overwrite's, with the moved row's delete after it.
				writes.push({ op: "update", id: conflict.existing.id, fields: { records, ttl, comment: appliedRow.existingRow.comment ?? null }, ifRevision: conflict.existing.version, owner: conflict.owner, type: conflict.type, single: true });
				writes.push({ op: "delete", id: conflict.moved.id, ifRevision: conflict.moved.version, owner: conflict.owner, type: conflict.type });
			}
		}
		for (const moved of moving) {
			if (applied.has(moved.id)) continue; // its choice wrote it already
			if (action === "replace") writes.push(retagOf(moved, to));
			else writes.push({ op: "delete", id: moved.id, ifRevision: moved.rowVersion, owner: moved.name, type: moved.type });
		}

		// The zone's view list (M6) and the zone write when it changes.
		const namesView = Array.isArray(list) && list.includes(view);
		let forward = null;
		let zoneWrite = null;
		if (namesView) {
			const after = listAfter(list, view, action, to);
			forward = { before: [...list], after };
			if (action === "replace" || after.length !== list.length || after.some((name, i) => name !== list[i])) {
				const blockKey = zoneRow.kind === "forward" ? "forward" : "secondary";
				zoneWrite = { recordType: "zone", op: "update", id: zoneRow.id, fields: { [blockKey]: { ...zoneRow[blockKey], views: after } }, ifRevision: zoneRow.rowVersion };
			}
		}

		// RS-6: the post-state passes the preview — the moves, deletes and choices applied, the list swapped — of the
		// names the removal touches, as the record writes preview only the name they change (a fault at another name
		// of the zone isn't this removal's). A zone with UNRESOLVED conflicts has no decided post-state: the preview waits for the choices
		// (the real run re-plans with them; the dry run reports the conflicts instead). The preview's refusal is
		// the zone's refusal, with its owner when the compiler named one.
		if (unresolved.length === 0) try {
			// The rows the choices DELETE leave the post state: the moved row on keep and merge, and the EXISTING
			// row on overwrite (the z1b r2 review's must-fix 1 — without it the compiler joins the two rows and
			// every CNAME overwrite is refused CNAME_MULTIPLE).
			const overwritten = new Map([...applied.values()].filter((a) => a.choice === "overwrite").map((a) => [a.existingRow.id, a.movedRow]));
			// A record whose name can't be read is under no name, so no preview holds it (CLDMV/digby#151).
			const names = new Set(moving.map((row) => storedKey(row.name)).filter((name) => name !== null));
			const atNames = rrsetRows.filter((row) => row?.zone === zoneRow.key && names.has(storedKey(row.name)));
			const postRows = atNames
				.map((row) => {
					if (overwritten.has(row.id)) return { ...row, records: overwritten.get(row.id).records, ttl: overwritten.get(row.id).ttl, comment: overwritten.get(row.id).comment };
					if (applied.get(row.id)?.choice === "overwrite") return null;
					if (row.view !== view) return row;
					const appliedChoice = applied.get(row.id);
					if (appliedChoice?.choice === "keep") return null; // the moved row is deleted
					if (appliedChoice?.choice === "merge") return null; // the moved row is deleted; the existing row was updated
					if (action === "drop") return null;
					return { ...row, view: to };
				})
				.filter((row) => row !== null);
			// A merge updated the existing row's records/ttl: fold those into the post rows.
			for (const appliedRow of applied.values()) {
				if (appliedRow.choice !== "merge") continue;
				const idx = postRows.findIndex((row) => row.id === appliedRow.conflict.existing.id);
				if (idx >= 0) {
					const records = [...new Set([...(appliedRow.conflict.existing.records ?? []), ...(appliedRow.conflict.moved.records ?? [])])];
					postRows[idx] = { ...postRows[idx], records, ttl: appliedRow.conflict.merge.ttl };
				}
			}
			const zoneValue = { ...zoneValueOf(zoneRow) };
			if (namesView && zoneValue.kind === "forward") zoneValue.forward = { ...zoneValue.forward, views: forward.after };
			if (namesView && zoneValue.kind === "stub") zoneValue.secondary = { ...zoneValue.secondary, views: forward.after };
			// The values keep the row's `id`: by it a row is the same one before and after.
			const valueOf = (row) => ({ ...rrsetValueOf(row), id: row.id });
			const post = postRows.map(valueOf);
			const stored = atNames.map(valueOf);
			// A drop only takes away, so it is judged as what stays behind the touched names (CLDMV/digby#77); a replace is
			// judged as a save, by what it makes worse. It writes the rows it moves and the ones a choice changes.
			if (action === "drop") previewRemaining(zoneValue, stored, post, previewRefusal, unread);
			else {
				const changed = new Set(moving.map((row) => row.id));
				for (const { choice, existingRow } of applied.values()) if (choice !== "keep") changed.add(existingRow.id);
				const written = post.filter((row) => changed.has(row.id));
				// Nothing here is newly typed: every value is a stored one, and each is tried. No write here names a record's zone,
				// so a damaged record stays set aside where it is moved to.
				judge(zoneValue, stored, post, { written, was: zoneValueOf(zoneRow), parse: () => true, unread, lookOf: previewAside });
			}
		// catch-exempt: the plan's preview — a zone that would be refused afterwards is REPORTED here (the dry run reports everything, the real run throws it before any write); the zone's other planning continues. Anything that is not a ZoneError is a code fault and propagates
		} catch (err) {
			// WIRE_NOT_READY is this package's own wiring and says nothing about the zone, so it is no refusal (CLDMV/digby#97).
			if (!(err instanceof ZoneError) || err.code === ZoneErrorCode.WIRE_NOT_READY) throw err;
			refusals.push({ code: err.code, message: err.message, ...(err.owner ? { owner: err.owner } : {}) });
		}

		planZones.push({
			zone: zoneName,
			kind: zoneRow.kind,
			action,
			to,
			rrsets: moving.length,
			forward,
			conflicts: unresolved,
			refusals,
			rows: shownIn(moving),
			unseen: action === "drop" && !entry.rows,
			writes,
			zoneWrite
		});
	}

	const most = resolveLimit(rrsetRows.length);
	if (total > most) {
		// RS-5 is a PLAN refusal: the dry run reports it (the §11.3 shape's `refusals`), the real run throws it
		// in table order (the z1b r2 review's should-fix 2).
		planRefusals.push({ code: ZoneErrorCode.RESOLVE_TOO_LARGE, message: `removing "${view}" changes ${total} records; with ${rrsetRows.length} records stored, one removal can change at most ${most}` });
	}

	// The choices left in the map belong to zones that were never processed — skipped, missing or unplanned —
	// and are reported in `ignored` (§11.4).
	for (const rest of choicesByZone.values()) ignored.push(...rest);

	return { zones: planZones, missing, skipped, ignored, refusals: planRefusals };
}

/** The retag write: update by id, so history is kept (§11.3). */
function retagOf(row, to) {
	return { op: "update", id: row.id, fields: { view: to }, ifRevision: row.rowVersion, owner: row.name, type: row.type };
}

/** The lower of two EFFECTIVE TTLs: a null ttl inherits the zone's defaultTtl, so the comparison is between the
 * ttls the rows will actually serve (the z1b r2 review's should-fix 5 — a null existing ttl against a 7200 moved
 * ttl takes the zone default, not the higher value). Two nulls stay null: both inherit. */
function minTtl(a, b, zoneRow) {
	const inherit = zoneRow?.defaultTtl ?? DEFAULT_TTL;
	if (typeof a !== "number" && typeof b !== "number") return null; // both inherit: the merge stays inheriting
	const ea = typeof a === "number" ? a : inherit;
	const eb = typeof b === "number" ? b : inherit;
	return Math.min(ea, eb);
}
