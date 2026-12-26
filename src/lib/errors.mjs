/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/errors.mjs
 *	@Date: 2026-11-22T09:47:45-08:00 (1795369665)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:48-08:00 (1797808188)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The zones package's one error type, in the wire's `WireError` style. Every refusal the compiler, the
 * reader-adjacent lib paths and the exporter report is a `ZoneError` with a stable `code`; nothing else escapes the
 * public functions. `ZoneError` extends `Error` directly — NOT the wire's `WireError` (the wire's error class is not a
 * leaf — it cannot be published, and `instanceof` is false across the composed boundary): a wire failure underneath a
 * zones refusal is recognized with the seam's `isWireError` predicate (`self.wire.errors.is`) and arrives as the
 * standard `cause`, so a caller can still tell the two apart. The extra context fields (`zone`, `owner`, `view`) say
 * where the refusal came from.
 */

/**
 * The zones package's error codes, grouped by the rule that refuses.
 * @readonly
 * @enum {string}
 */
export const ZoneErrorCode = Object.freeze({
	// Zone value
	BAD_ZONE: "BAD_ZONE", // the zone value itself is malformed (missing/invalid name, kind, views, defaultTtl)
	BAD_SERIAL_POLICY: "BAD_SERIAL_POLICY", // serialPolicy is neither "date" nor "increment"
	// Zone structure
	APEX_SOA_REQUIRED: "APEX_SOA_REQUIRED", // the zone value carries no soa rdata
	APEX_NS_REQUIRED: "APEX_NS_REQUIRED", // no NS rrset at the apex
	APEX_NS_TAGGED_ONLY: "APEX_NS_TAGGED_ONLY", // apex NS rrsets tagged to views only — no view-null apex NS rrset (CLDMV/digby#64 ZR-5: the all variant must be complete)
	NOT_TRANSFERRED: "NOT_TRANSFERRED", // an enabled secondary zone whose transfer has not brought its SOA yet (the Q4 decision — nothing is served until then)
	KIND_HAS_NO_DATA: "KIND_HAS_NO_DATA", // an rrset in a forward or stub zone — those kinds carry no record content (the Q4 decision)
	// Record model (CLDMV/digby#55)
	SERIAL_SERVER_WRITTEN: "SERIAL_SERVER_WRITTEN", // a zone write naming `serial` from a module other than this package's compile pass
	SOA_ON_RRSET: "SOA_ON_RRSET", // an rrset of type SOA — the SOA lives on the zone value, never on an rrset
	ZONE_HAS_ORPHANS: "ZONE_HAS_ORPHANS", // a create of a zone whose folded key still carries live rrsets from its previous life (the r3 review's S-new-3 — refused until the pass's removed-zone sweep has tombstoned them)
	ZONE_IMMUTABLE: "ZONE_IMMUTABLE", // an rrset update whose `zone` differs from the stored row's — an rrset's zone cannot change; delete it and create it in the new zone (the r4 review's M10)
	// RRset values
	BAD_OWNER: "BAD_OWNER", // an rrset whose name is outside the zone, relative, or claimed by another zone
	BAD_TTL: "BAD_TTL", // a ttl that is neither null nor a non-negative number
	BAD_VIEW: "BAD_VIEW", // an rrset tagged with a view the zone does not have (or tagged at all on a viewless zone)
	BAD_SOURCE: "BAD_SOURCE", // a source other than manual/machines/transfer/acme, or (view.resolve) a record another extension writes
	BAD_RECORD: "BAD_RECORD", // an rrset with no records, or a non-array records value
	BAD_WILDCARD: "BAD_WILDCARD", // a `*` that is not the sole character of the owner's first label, or an NS rrset at a wildcard owner (a wildcard cannot delegate; field `type`)
	// CNAME rules
	CNAME_AT_APEX: "CNAME_AT_APEX", // a CNAME at the zone apex
	CNAME_COEXISTENCE: "CNAME_COEXISTENCE", // a CNAME beside other data for the same name in the same view
	CNAME_MULTIPLE: "CNAME_MULTIPLE", // more than one CNAME record for the same name in the same view
	// Master file (the reader)
	BAD_PRESENTATION: "BAD_PRESENTATION", // a master-file structural refusal — not a string, an unbalanced parenthesis, an unterminated quoted string, an unimplemented directive, or a record the codec's presentation parser refuses (the wire failure underneath as cause, the record's line appended)
	// Import and export (digby#14)
	IMPORT_NAME_MISMATCH: "IMPORT_NAME_MISMATCH", // the import's `name` option does not equal the file's origin, folded (field name)
	ZONE_EXISTS: "ZONE_EXISTS", // a create-mode import of a zone that is already stored (field name)
	ZONE_NOT_FOUND: "ZONE_NOT_FOUND", // a replace-mode import of a zone that is not stored (field name)
	IMPORT_TOO_LARGE: "IMPORT_TOO_LARGE", // an import whose merged file carries more rrsets than the cap (field text; the cap lifts with digby#58)
	IMPORT_REFUSED: "IMPORT_REFUSED", // the import's pre-check found refusals, or a write did not land — wrapped with the item's owner, type and line (fields owner, type, line, rule)
	NOT_COMPILED: "NOT_COMPILED", // an export with no compiled snapshot — run self.zones.recompile (field name)
	ZONE_DISABLED: "ZONE_DISABLED", // an export of a disabled zone — it serves nothing (field disabled)
	// The check's warnings (lib/check.mjs) — never refusals: an import carries them as warnings, the check leaf reports them beside its errors
	TTL_MERGED: "TTL_MERGED", // an import warning: records of one merged rrset carried different TTLs (the first wins)
	SET_ASIDE: "SET_ASIDE", // an import warning: a stored record is set aside and stays so, since the file doesn't change it or its `zone` is damaged (CLDMV/digby#77, #120)
	REMOVES_SET_ASIDE: "REMOVES_SET_ASIDE", // an import warning: the replace removes a record that is set aside, or closed by one (CLDMV/digby#77)
	DANGLING_TARGET: "DANGLING_TARGET", // check warning W1: an in-zone CNAME/MX/NS/SRV target with no usable data in that view
	TARGET_IS_ALIAS: "TARGET_IS_ALIAS", // check warning W2: an MX/NS/SRV target that is a CNAME owner in that view (RFC 2181 §10.3)
	MISSING_GLUE: "MISSING_GLUE", // check warning W3: an NS target inside its delegation's own bailiwick with no A/AAAA there
	OVERRIDE_ACTIVE: "OVERRIDE_ACTIVE", // check warning W4: a manual rrset overriding a sourced one — informational
	// A save that adds a view views has removed (CLDMV/digby#76)
	VIEW_REMOVED: "VIEW_REMOVED", // a save that adds a view views has removed (the field is `view`, `forward.views` or `secondary.views`)
	// The view.resolve preflight (CLDMV/digby#15 §11.3)
	BAD_RESOLUTION: "BAD_RESOLUTION", // a resolutions entry that is not exactly { replace: <name ≠ view> } or { drop: true, rows, forward }, a real drop without rows, a malformed, merge-incapable or doubled conflict choice (RS-2, RS-3)
	RESOLVE_TOO_LARGE: "RESOLVE_TOO_LARGE", // the plan moves or deletes more rrsets than one removal can finish in time with this many stored — never above 2,000 (RS-5)
	RESOLUTION_MISSING: "RESOLUTION_MISSING", // a zone references the view but the caller gave it no entry (RS-1, the real run's first refusal)
	NEEDS_TRANSACTION: "NEEDS_TRANSACTION", // a real run outside one transactional action: a failure partway could not be undone, so nothing is read or written
	RESOLVE_STALE: "RESOLVE_STALE", // the store answered `conflict`, `not-found` or a unique-key clash, or a write came back with a review — the data changed after the read (RS-8)
	VIEW_CONFLICT: "VIEW_CONFLICT", // strict mode: unresolved conflicts answer the refusal with their count; the list comes from a dry run (RS-7)
	// The recompile leaf (CLDMV/digby#92)
	RECOMPILE_AFTER_WRITE: "RECOMPILE_AFTER_WRITE", // the caller's action has already written, or holds the database: the pass would wait for it
	// Wiring
	WIRE_NOT_READY: "WIRE_NOT_READY" // a call reached the wire before activate() captured the surface (setWire not yet called)
});

/**
 * An error raised by the zones package (the compiler, the exporter, the reader's wiring).
 *
 * @example
 * try { compileZone(zone, rrsets, previous); } catch (err) { if (err instanceof ZoneError && err.code === "CNAME_AT_APEX") ... }
 */
export class ZoneError extends Error {
	/**
	 * @param {string} code - one of {@link ZoneErrorCode}
	 * @param {string} message - a human-readable description
	 * @param {{ zone?: string, owner?: string, view?: string|null, type?: string, line?: number, rule?: string, field?: string, cause?: unknown }} [context] - where the
	 *   refusal came from; `field` names the input field the refusal is about when the code's own default answer field
	 *   would name the wrong one (a bad `kind` is not about the zone's name); `line` is the master-file line an import
	 *   refusal names (the reader's first line for the refused rrset); `cause` carries a wire failure underneath
	 *   the refusal (the standard Error cause)
	 */
	constructor(code, message, context) {
		super(message, context?.cause !== undefined ? { cause: context.cause } : undefined);
		this.name = "ZoneError";
		/** @type {string} one of {@link ZoneErrorCode} */
		this.code = code;
		/** @type {string|undefined} */
		this.zone = context?.zone;
		/** @type {string|undefined} */
		this.owner = context?.owner;
		/** @type {string|null|undefined} */
		this.view = context?.view;
		/** @type {string|undefined} */
		this.type = context?.type;
		/** @type {number|undefined} the master-file line the refusal names (the import round, digby#14) */
		this.line = context?.line;
		/** @type {string|undefined} the inner rule's code an IMPORT_REFUSED wrap carries (the answer's `rule` field) */
		this.rule = context?.rule;
		/** @type {string|undefined} the input field the refusal is about, when it overrides the code's default */
		this.field = context?.field;
	}
}

/**
 * Throw a {@link ZoneError}. A small helper so the check paths stay one line.
 * @param {string} code
 * @param {string} message
 * @param {{ zone?: string, owner?: string, view?: string|null, type?: string, line?: number, field?: string, cause?: unknown }} [context]
 * @returns {never}
 */
export function refuse(code, message, context) {
	throw new ZoneError(code, message, context);
}
