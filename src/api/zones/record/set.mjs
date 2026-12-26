/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/record/set.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
 * Slothlet leaf — exposed at `self.zones.record.set(mutation, { revision })`: create or update one record of the validated zone/rrset
 * store, resolving the record the way the UI names it. The write rules are the validate leaves'
 * (`src/api/records/<type>/validate.mjs`) — the framework's record apply runs them inside the write; this leaf only
 * resolves WHICH record the mutation names and hands the apply the merged fields.
 *
 * The mutation is either an rrset value — `type` a number, with `zone`, `name`, `view`, `ttl`, `records`, `comment`,
 * `source` — or a zone value — `name`, `kind`, `soa`, `serialPolicy`, `defaultTtl`, `disabled` (no `type`).
 * An existing record is matched by `id`, or (without one) by its natural key — the derived unique `key`, through
 * `self.host.records.find` (the r3 review's M7.5; never a query over the table): (zone, name, type, view, source) for
 * an rrset (the r2 review's M2 — the source is part of what one record IS, so a manual override resolves to the manual
 * row, not to the sourced row it overrides), the folded name for a zone. A set to the same key UPDATES the record — a set to
 * a key that is not stored CREATES one, and the derived unique `key` fields (the folded forms) refuse a duplicate, so
 * `EXAMPLE.` and `example.` are one zone and one rrset. A zone write never carries `serial` or `fingerprint` — the
 * fields are server-written; only the compile pass writes them.
 *
 * `revision` (CLDMV/digby#125) is optional and beside the value, never part of it: the `rowVersion` the caller got with
 * the record. A number above 0 names the record by `mutation.id` and writes only if nobody has changed it since; 0 writes
 * only if there is no such record yet, by key or id. A refusal is `conflict` (field `revision`) with `current`, the
 * record as it is now or null. What counts as changed is `src/lib/revision.mjs`. Without it nothing is compared. Any other
 * second argument, and a `revision` inside the value, is refused.
 *
 * The write carries `ifRevision` and `base` from the record as it was read: a concurrent change answers `conflict`
 * instead of silently overwriting it, and after a backup restore (which marks the revisions it removed superseded) the
 * store accepts the update only with `base`, so without it every later edit would be answered `conflict`.
 */

import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { UUID } from "@cldmv/rummage/uuid";
import { isNameParseFailure } from "../../../lib/codec.mjs";
import { foldKey, zoneKeysOfRow, zoneByKey } from "../../../lib/compiler.mjs";
import { COMPILE_FIELDS, rrsetKeyOf } from "../../../lib/records.mjs";
import { changed, given, requireKnown, requireUnchanged } from "../../../lib/revision.mjs";

/**
 * @param {object} mutation - the rrset or zone value to write
 * @param {{ revision?: number }} [options] - the version of the record the write is based on; 0 for "there is none yet"
 * @returns {Promise<{ status: string, record: object|null }>} the framework's apply outcome (`record` flattened)
 */
export default async function set(mutation, options = {}) {
	if (!mutation || typeof mutation !== "object" || Array.isArray(mutation)) {
		throw answer("invalid-request", "a record write is an object", { field: "mutation" });
	}
	const rrset = typeof mutation.type === "number";
	const type = rrset ? "rrset" : "zone";

	requireKnown(options, ["revision"]);
	if (mutation.revision !== undefined) {
		throw answer("invalid-request", "revision goes beside the value, in the second argument", { field: "revision" });
	}
	const revision = given(options.revision, { least: 0 });
	const named = typeof mutation.id === "string" && mutation.id ? mutation.id : null;
	if (revision > 0 && named === null) {
		throw answer("invalid-request", "a write with a revision names the record's id", { field: "id" });
	}

	// The record the write names, resolved BY KEY (the r3 review's M7.5 — never a query over the table): by its id
	// when the mutation names one, else by its derived unique key — (zone, name, type, view, source) for an rrset,
	// the folded name for a zone. A name that does not parse resolves to nothing: the validate leaf refuses the write
	// with the same code the derivation would carry (BAD_OWNER), as an answer. The derivation's catch swallows ONLY a
	// name-parse failure (the `isNameParseFailure` allowlist, digby#59 part 3) — the STORE READ sits OUTSIDE it
	// (the r2 review's S3): a store fault on the resolution surfaces as that fault, never as `current = null` turning
	// an update into a create.
	const byId = async () => {
		const row = await self.host.records.get(type, named);
		return row && row.deletedAt == null ? row : null;
	};
	const byKey = async () => {
		if (rrset) {
			if (typeof mutation.zone !== "string" || !mutation.zone || typeof mutation.name !== "string" || !mutation.name) return null;
			try {
				foldKey(mutation.zone);
				foldKey(mutation.name);
			} catch (err) {
				if (!isNameParseFailure(err)) throw err;
				return null; // an unparseable zone or owner name — the validate leaf refuses it
			}
			return (await self.host.records.find("rrset", { key: rrsetKeyOf(mutation) }))[0] ?? null;
		}
		if (typeof mutation.name !== "string" || mutation.name.length === 0) {
			throw answer("invalid-request", "a zone write names its zone (name)", { field: "name" });
		}
		let key = null;
		try {
			key = foldKey(mutation.name);
		} catch (err) {
			if (!isNameParseFailure(err)) throw err;
			key = null; // an unparseable zone name — the validate leaf refuses it
		}
		const found = key === null ? null : (zoneByKey(await self.host.records.find("zone", { key }))?.stored ?? null);
		if (found !== null || named === null) return found;
		// A stored zone that isn't found by this name's key is found by its id (CLDMV/digby#120), so it can be repaired: one with
		// neither a readable name nor key, and one whose key is missing or says another zone than this name.
		const row = await byId();
		const keys = zoneKeysOfRow(row);
		return row && (keys.length === 0 || keys.includes(key)) ? row : null;
	};
	const current = rrset && named !== null ? await byId() : await byKey();

	// The caller's version, compared here, in the action the write runs in.
	if (revision === 0) {
		// "Only if there is none yet": a record with this key, or with this id.
		const there = current ?? (named === null ? null : await (rrset ? byKey : byId)());
		if (there) throw changed(there);
	} else if (revision > 0) {
		if (current === null) throw changed(null);
		// A zone is found by its name: under another id it is another record, whose numbers say nothing about the one read.
		if (!rrset && current.id !== named) throw changed(null);
		await requireUnchanged(type, current, revision, (kind, id, filter) => self.host.records.history.list(kind, id, filter));
	}

	// The write's fields: the mutation IS the value — what the caller named, merged onto the record as it stands (the
	// leaf owns the shape; the validate leaf normalizes and rules on the merge). The framework's own columns and the
	// server-written serial and fingerprint are never part of a caller's write.
	const fields = { ...(current ?? {}), ...mutation };
	delete fields.id;
	delete fields.rowVersion;
	delete fields.deletedAt;
	if (type === "zone") for (const key of COMPILE_FIELDS) delete fields[key];

	const id = current?.id ?? UUID.TB().toString();
	return self.host.records.apply({
		recordType: type,
		op: current ? "update" : "create",
		id,
		fields,
		...(current ? { ifRevision: current.rowVersion, base: { ...current } } : {})
	});
}
