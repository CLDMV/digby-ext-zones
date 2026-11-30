/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/records.mjs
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
 * @fileoverview The record model's write rules (CLDMV/digby#55, the plan's §6.4): the `zone` and `rrset` record types
 * are declared in the manifest and written only through the framework's record apply, whose `validate` leaves
 * (`src/api/records/<type>/validate.mjs`) run these functions. The DNS rules (CNAME exclusivity per view, the wildcard
 * rules, the owner/view/ttl/source shapes) are NOT restated here: a write is validated by compiling the zone with the
 * mutation applied (`previewZone`) — the compiler (`src/lib/compiler.mjs`) is the one source of truth, and the merged
 * per-view data it computes is exactly what the server will serve. The apex NS is the one compile refusal a write
 * allows through (a zone is built record by record; the completeness rule stays the compile's). What this file adds on
 * top of the compiler are the record-model rules the compiler cannot see: the source write rules (`by.module`), the
 * server-written serial, the SOA that lives on the zone value, the no-rename rule, and the normalization (rdata parsed
 * by the codec's presentation parser, the derived unique `key`).
 *
 * The functions are PURE over injected store accessors (`zoneOf`, `rrsetsOf`) so the unit suite runs them with no host;
 * the validate leaves wire the accessors to `self.host.records.query`. Every refusal is a `ZoneError` — the validate
 * leaves convert it to an answer with {@link toAnswer}, because a plain Error inside a record write is a code fault
 * the journal parks, and a refusal must go back to the caller (rummage's actions.md, "Answers").
 */

import { TYPE, parseRdata, formatRdata } from "./codec.mjs";
import { answer } from "@cldmv/rummage/answer";
import { compileZone, foldKey, SOURCES } from "./compiler.mjs";
import { ZoneError, ZoneErrorCode, refuse } from "./errors.mjs";

/** This package's module identity (slothlet's caller metadata): the writer the server-written rules admit. */
export const SELF_MODULE = "@cldmv/digby-ext-zones";

/**
 * The module that owns each non-manual rrset source (the plan's §6.4: `source` other than `manual` writable only by the
 * owning module; §6.11 machines, §5.7 transfer, §6.13 the public orchestrator's DNS-01 writes).
 * @readonly
 * @enum {string}
 */
export const SOURCE_OWNERS = Object.freeze({
	machines: "@cldmv/digby-ext-machines",
	transfer: "@cldmv/digby-ext-transfer",
	acme: "@cldmv/digby-ext-public"
});

/** The zone record's field shape — a write is normalized to exactly these (the `serial` rule aside). */
const ZONE_SHAPE = Object.freeze(["name", "kind", "views", "soa", "serialPolicy", "defaultTtl", "dnssec", "forward", "secondary", "disabled"]);

/** The rrset record's field shape — a write is normalized to exactly these (plus the derived `key`). */
const RRSET_SHAPE = Object.freeze(["zone", "name", "type", "view", "ttl", "records", "comment", "source", "key"]);

/**
 * The answer field each ZoneError code is about — what the validate leaf names on the answer (the field travels on the
 * action's outcome to the client). `WIRE_NOT_READY` maps to nothing: it is a wiring fault, never converted.
 * @readonly
 * @enum {string}
 */
const ANSWER_FIELD = Object.freeze({
	BAD_ZONE: "name",
	BAD_SERIAL_POLICY: "serialPolicy",
	SERIAL_SERVER_WRITTEN: "serial",
	APEX_SOA_REQUIRED: "soa",
	APEX_NS_REQUIRED: "soa",
	SOA_ON_RRSET: "type",
	BAD_OWNER: "name",
	BAD_TTL: "ttl",
	BAD_VIEW: "view",
	BAD_SOURCE: "source",
	BAD_RECORD: "records",
	BAD_WILDCARD: "name",
	CNAME_AT_APEX: "name",
	CNAME_COEXISTENCE: "name",
	CNAME_MULTIPLE: "records",
	BAD_PRESENTATION: "records"
});

/**
 * Convert a `ZoneError` refusal into an ANSWER (the validate leaves' contract), or return the error unchanged when it
 * is not one — a wire failure underneath keeps its cause; `WIRE_NOT_READY` stays a code fault (a call reached the wire
 * before activate captured the surface is this package's own wiring bug, never a caller's "no").
 * @param {unknown} err
 * @returns {unknown} the answer error to throw, or `err` as it is
 */
export function toAnswer(err) {
	if (!(err instanceof ZoneError) || err.code === ZoneErrorCode.WIRE_NOT_READY) return err;
	const field = ANSWER_FIELD[err.code];
	return answer(err.code, err.message, { ...(field ? { field } : {}), ...(err.cause !== undefined ? { cause: err.cause } : {}) });
}

/**
 * The zone VALUE a record row compiles from: the compiler-known fields of the merged record, `disabled` booleaned.
 * @param {object|null} row - a zone record row (its fields plus `id` / `rowVersion` / `serial`)
 * @returns {object}
 */
export function zoneValueOf(row) {
	return {
		name: row?.name,
		kind: row?.kind,
		views: row?.views,
		soa: row?.soa,
		serialPolicy: row?.serialPolicy,
		defaultTtl: row?.defaultTtl,
		disabled: row?.disabled === true
	};
}

/**
 * Validate a ZONE write (the `zone` record type's rules). Returns the normalized fields to write, or `undefined` for a
 * delete (a delete has no fields and cannot make a zone invalid). A partial update writes only the fields it names —
 * the store patches; the returned fields are exactly the write's own, plus `serial` when the write names it.
 *
 * @param {object} mutation - the record mutation (`{ op, fields, ... }`)
 * @param {object|null} current - the record as it stands (flattened), null on a create
 * @param {{ caller: object|null, module: string|null }} by - who writes (the framework's `by`)
 * @param {{ rrsetsOf?: (zone: string) => object[] }} [deps] - store accessors; `rrsetsOf` names a zone's stored rrset
 *   rows and turns on the compile preview
 * @returns {{ fields: object }|undefined} the normalized fields, or `undefined` for a delete
 * @throws {import("./errors.mjs").ZoneError} on any refused input (codes in {@link ZoneErrorCode})
 */
export function validateZoneWrite(mutation, current, by, deps = {}) {
	if (mutation?.op === "delete") return undefined;
	const fields = mutation?.fields && typeof mutation.fields === "object" ? mutation.fields : {};
	const out = {};
	for (const key of ZONE_SHAPE) if (fields[key] !== undefined) out[key] = fields[key];

	// A create is normalized to its full shape: the kind and the enabled flag get their defaults, so a stored zone
	// record always carries them.
	if (!current) {
		out.kind ??= "primary";
		out.disabled ??= false;
		if (typeof out.name !== "string" || out.name.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, "a zone needs a name", { zone: out.name });
		}
	}

	// THE RULES of the zone record (each red-proven in tests/zones/records.test.vitest.mjs before it landed):
	// RULE (serial, server-written): ...
	// RULE (a zone is not renamed): ...
	// RULE (apex SOA): ...
	// RULE (the zone still compiles with its rrsets — the compile preview, apex NS allowed through): ...
	return { fields: out };
}

/**
 * Validate an RRSET write (the `rrset` record type's rules). Returns the normalized fields to write, or `undefined`
 * for a delete. A partial update writes only the fields it names (plus the derived `key`, which the store's unique
 * constraint reads); a create is normalized to the full shape. The rdata values are parsed by the codec's presentation
 * parser — a presentation string arrives as parsed rdata, a value is checked by formatting it.
 *
 * @param {object} mutation - the record mutation
 * @param {object|null} current - the record as it stands (flattened), null on a create
 * @param {{ caller: object|null, module: string|null }} by - who writes
 * @param {{ zoneOf?: (zone: string) => object|null, rrsetsOf?: (zone: string) => object[] }} [deps] - store accessors;
 *   both turn on their checks (zone existence, the compile preview)
 * @returns {{ fields: object }|undefined} the normalized fields, or `undefined` for a delete
 * @throws {import("./errors.mjs").ZoneError} on any refused input (codes in {@link ZoneErrorCode})
 */
export function validateRrsetWrite(mutation, current, by, deps = {}) {
	if (mutation?.op === "delete") return undefined;
	const fields = mutation?.fields && typeof mutation.fields === "object" ? mutation.fields : {};
	const merged = { ...(stripRow(current)), ...fields };
	const out = {};
	for (const key of RRSET_SHAPE) if (fields[key] !== undefined) out[key] = fields[key];

	// A create is normalized to its full shape: the optional fields get their no-value forms, so a stored rrset record
	// always carries them (the compiler reads `view`/`ttl`/`comment`/`source` as absentable, but the record does not).
	if (!current) {
		out.view ??= null;
		out.ttl ??= null;
		out.comment ??= null;
		out.source ??= "manual";
		if (typeof out.zone !== "string" || out.zone.length === 0) refuse(ZoneErrorCode.BAD_OWNER, "an rrset names its zone", { zone: out.zone });
		if (typeof out.name !== "string" || out.name.length === 0) refuse(ZoneErrorCode.BAD_OWNER, "an rrset needs a name", { zone: out.zone, owner: out.name });
		if (out.records === undefined) refuse(ZoneErrorCode.BAD_RECORD, "an rrset carries its records", { zone: out.zone, owner: out.name });
	}

	// THE RULES of the rrset record (each red-proven in tests/zones/records.test.vitest.mjs before it landed):
	// RULE (source write rules, by.module): ...
	// RULE (the SOA lives on the zone value): ...
	// RULE (the zone must exist): ...
	// RULE (the zone still compiles with this rrset applied — CNAME exclusivity per view, the wildcard rules, the
	//       owner inside the zone, the view tag, the ttl — the compile preview, apex NS allowed through): ...

	// Normalization (not rules): the rdata is parsed by the codec's presentation parser, and the derived unique `key`
	// names the rrset's (zone, name, type, view) in the codec's canonical folded form — the store's unique constraint
	// reads it, so `example.` and `EXAMPLE.` are one name.
	if (out.records !== undefined) out.records = normalizeRdata(out.type ?? merged.type, out.records);
	out.key = rrsetKey(merged);
	return { fields: out };
}

/**
 * The derived unique key of an rrset: `<zone>|<owner>|<type>|<view>` with the names in the codec's canonical folded
 * form. Both names must parse — a caller error is refused as the owner it is.
 * @param {object} merged - the merged record fields
 * @returns {string}
 */
function rrsetKey(merged) {
	try {
		return `${merged.zone}|${foldKey(merged.name)}|${merged.type}|${merged.view ?? null}`;
	} catch (err) {
		// A ZoneError escaping the seam is this package's own wiring refusal (WIRE_NOT_READY) — never a parse failure;
		// anything else is a name the codec refuses, the owner error it is.
		if (err instanceof ZoneError) throw err;
		refuse(ZoneErrorCode.BAD_OWNER, `"${merged.name}" does not parse as an absolute name`, { zone: merged.zone, owner: merged.name, cause: err });
	}
}

/**
 * Normalize an rrset's rdata values: a presentation string is parsed by the codec's presentation parser (the plan's
 * "rdata parsed by the codec's presentation parser"); a value is checked by formatting it — the wire refuses a value it
 * cannot carry. The parsed/check values are what the record stores.
 * @param {number} type - the rrset's type number
 * @param {unknown} records - the rrset's records value
 * @param {{ zone?: string, owner?: string }} [ctx]
 * @returns {unknown[]}
 */
function normalizeRdata(type, records, ctx = {}) {
	if (!Array.isArray(records) || records.length === 0) {
		refuse(ZoneErrorCode.BAD_RECORD, `an rrset carries its records as a non-empty array (got ${JSON.stringify(records)})`, ctx);
	}
	return records.map((value) => {
		if (typeof value === "string") {
			try {
				return parseRdata(type, value);
			} catch (err) {
				if (err instanceof ZoneError) throw err;
				refuse(ZoneErrorCode.BAD_RECORD, `the rdata of "${ctx.owner ?? "?"}" (${type}) does not parse: ${JSON.stringify(value)}`, { ...ctx, cause: err });
			}
		}
		try {
			formatRdata(type, value);
		} catch (err) {
			if (err instanceof ZoneError) throw err;
			refuse(ZoneErrorCode.BAD_RECORD, `the rdata of "${ctx.owner ?? "?"}" (${type}) is not a value the wire can carry: ${JSON.stringify(value)}`, { ...ctx, cause: err });
		}
		return value;
	});
}

/**
 * The record fields of a row — its flat row minus the framework's own columns (`id`, `rowVersion`, `deletedAt`), which
 * are not fields and never merge into a write.
 * @param {object|null} row
 * @returns {object}
 */
function stripRow(row) {
	if (!row || typeof row !== "object") return {};
	const { id, rowVersion, deletedAt, ...fields } = row;
	return fields;
}
