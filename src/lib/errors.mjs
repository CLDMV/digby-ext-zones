/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/errors.mjs
 *	@Date: 2026-11-22T09:39:54-08:00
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
	BAD_SOURCE: "BAD_SOURCE", // a source other than manual/machines/transfer/acme
	BAD_RECORD: "BAD_RECORD", // an rrset with no records, or a non-array records value
	BAD_WILDCARD: "BAD_WILDCARD", // a `*` that is not the sole character of the owner's first label
	// CNAME rules
	CNAME_AT_APEX: "CNAME_AT_APEX", // a CNAME at the zone apex
	CNAME_COEXISTENCE: "CNAME_COEXISTENCE", // a CNAME beside other data for the same name in the same view
	CNAME_MULTIPLE: "CNAME_MULTIPLE", // more than one CNAME record for the same name in the same view
	// Master file (the reader)
	BAD_PRESENTATION: "BAD_PRESENTATION", // a master-file structural refusal — not a string, an unbalanced parenthesis, an unterminated quoted string, an unimplemented directive, or a record the codec's presentation parser refuses (the wire failure underneath as cause, the record's line appended)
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
	 * @param {{ zone?: string, owner?: string, view?: string|null, type?: string, field?: string, cause?: unknown }} [context] - where the
	 *   refusal came from; `field` names the input field the refusal is about when the code's own default answer field
	 *   would name the wrong one (a bad `kind` is not about the zone's name); `cause` carries a wire failure underneath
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
		/** @type {string|undefined} the input field the refusal is about, when it overrides the code's default */
		this.field = context?.field;
	}
}

/**
 * Throw a {@link ZoneError}. A small helper so the check paths stay one line.
 * @param {string} code
 * @param {string} message
 * @param {{ zone?: string, owner?: string, view?: string|null, type?: string, field?: string, cause?: unknown }} [context]
 * @returns {never}
 */
export function refuse(code, message, context) {
	throw new ZoneError(code, message, context);
}
