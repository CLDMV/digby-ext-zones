/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/api/zones/record/set.mjs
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
 * Slothlet leaf — exposed at `self.zones.record.set(mutation)`: create or update one record of the validated zone/rrset
 * store, resolving the record the way the UI names it. The write rules are the validate leaves'
 * (`src/api/records/<type>/validate.mjs`) — the framework's record apply runs them inside the write; this leaf only
 * resolves WHICH record the mutation names and hands the apply the merged fields.
 *
 * The mutation is either an rrset value — `type` a number, with `zone`, `name`, `view`, `ttl`, `records`, `comment`,
 * `source` — or a zone value — `name`, `kind`, `views`, `soa`, `serialPolicy`, `defaultTtl`, `disabled` (no `type`).
 * An existing record is matched by `id`, or (without one) by its natural key: (zone, name, type, view, source) for an
 * rrset (the r2 review's M2 — the source is part of what one record IS, so a manual override resolves to the manual
 * row, not to the sourced row it overrides), the name for a zone. A set to the same key UPDATES the record — a set to
 * a key that is not stored CREATES one, and the derived unique `key` fields (the folded forms) refuse a duplicate, so
 * `EXAMPLE.` and `example.` are one zone and one rrset. A zone write never carries `serial` or `fingerprint` — the
 * fields are server-written; only the compile pass writes them.
 *
 * The write carries `ifRevision` from the record as it was read, so a concurrent change answers `conflict` instead of
 * silently overwriting it.
 */

import { self } from "@cldmv/rummage/runtime";
import { answer } from "@cldmv/rummage/answer";
import { UUID } from "@cldmv/rummage/uuid";
import { foldKey } from "../../../lib/compiler.mjs";

/**
 * @param {object} mutation - the rrset or zone value to write
 * @returns {Promise<{ status: string, record: object|null }>} the framework's apply outcome (`record` flattened)
 */
export default async function set(mutation) {
	if (!mutation || typeof mutation !== "object" || Array.isArray(mutation)) {
		throw answer("invalid-request", "a record write is an object", { field: "mutation" });
	}
	const rrset = typeof mutation.type === "number";
	const type = rrset ? "rrset" : "zone";
	const rows = await self.host.records.query(type);

	let current = null;
	if (rrset) {
		if (typeof mutation.id === "string" && mutation.id) {
			current = rows.find((r) => r.id === mutation.id) ?? null;
		} else if (typeof mutation.zone === "string" && mutation.zone && typeof mutation.name === "string" && mutation.name) {
			const view = mutation.view ?? null;
			const source = mutation.source ?? "manual";
			current =
				rows.find(
					(r) => foldKey(r.zone) === foldKey(mutation.zone) && foldKey(r.name) === foldKey(mutation.name) && r.type === mutation.type && (r.view ?? null) === view && (r.source ?? "manual") === source
				) ?? null;
		}
	} else {
		if (typeof mutation.name !== "string" || mutation.name.length === 0) {
			throw answer("invalid-request", "a zone write names its zone (name)", { field: "name" });
		}
		current = rows.find((z) => foldKey(z.name) === foldKey(mutation.name)) ?? null;
	}

	// The write's fields: the mutation IS the value — what the caller named, merged onto the record as it stands (the
	// leaf owns the shape; the validate leaf normalizes and rules on the merge). The framework's own columns and the
	// server-written serial and fingerprint are never part of a caller's write.
	const fields = { ...(current ?? {}), ...mutation };
	delete fields.id;
	delete fields.rowVersion;
	delete fields.deletedAt;
	if (type === "zone") {
		delete fields.serial;
		delete fields.fingerprint;
	}

	const id = current?.id ?? UUID.TB().toString();
	return self.host.records.apply({
		recordType: type,
		op: current ? "update" : "create",
		id,
		fields,
		...(current ? { ifRevision: current.rowVersion } : {})
	});
}
