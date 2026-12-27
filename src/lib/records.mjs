/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/records.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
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
 * @fileoverview The record model's write rules (CLDMV/digby#55, the plan's §6.4): the `zone` and `rrset` record types
 * are declared in the manifest and written only through the framework's record apply, whose `validate` leaves
 * (`src/api/records/<type>/validate.mjs`) run these functions. The DNS rules (CNAME exclusivity per view, the wildcard
 * rules, the owner/view/ttl/source shapes) are NOT restated here: a write is validated by compiling the zone with the
 * mutation applied (`previewZone`) — the compiler (`src/lib/compiler.mjs`) is the one source of truth, and the merged
 * per-view data it computes is exactly what the server will serve. The preview compiles in the compiler's PREVIEW mode
 * (the r4 review's M8): the completeness checks are relaxed, never swallowed — every per-view content rule runs in
 * every view against the stand-in SOA, so the COMPLETENESS refusals (the apex NS, a secondary's NOT_TRANSFERRED) are
 * the ones a write allows through (a zone is built record by record; the completeness rules stay the served compile's).
 * What this file adds on top of the compiler are the record-model rules the compiler cannot see: the source write
 * rules (`by.module`), the server-written serial, the SOA that lives on the zone value, the no-rename rule, the
 * rrset's own immovable zone (the r4 review's M10), and the normalization — a write's rdata arrives as presentation
 * strings or as parsed values and is normalized to the CANONICAL PRESENTATION STRINGS the store holds (digby#61: the
 * JSON record column carries strings, so bytes round-trip losslessly), beside the derived unique `key` and `owner`.
 * {@link parseStoredRrset} is the one conversion back: stored strings into parsed values, where the compiler consumes
 * them (its served path) and the check reports them.
 *
 * The functions are PURE over injected store accessors (`zoneOf`, `rrsetsOf`) so the unit suite runs them with no host;
 * the validate leaves wire the accessors to `self.host.records.query`. Every refusal is a `ZoneError` — the validate
 * leaves convert it to an answer with {@link toAnswer}, because a plain Error inside a record write is a code fault
 * the journal parks, and a refusal must go back to the caller (rummage's actions.md, "Answers").
 */

import { TYPE, isNameParseFailure, isWireError, parseRdata, formatRdata } from "./codec.mjs";
import { answer } from "@cldmv/rummage/answer";
import { compileZone, foldKey, IMPLICIT_VIEW, SOURCES, validateZone, storedKey, zoneKeysOfRow, readZoneRows, readRecordRows, zoneKeyOfRecord } from "./compiler.mjs";
import { ZoneError, ZoneErrorCode, refuse } from "./errors.mjs";

/** DNAME (RFC 6672), stated here like in `resolve.mjs`. A zone takes it in the generic form only, until CLDMV/digby#70. */
const TYPE_DNAME = 39;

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

/** The zone record's fields only the compile pass writes. */
export const COMPILE_FIELDS = Object.freeze(["serial", "fingerprint"]);

/** The zone record's field shape — a write is normalized to exactly these (the `serial` rule aside). `views` is gone (CLDMV/digby#64): a stored row that still carries it is dropped here, and loses the field on its next write. `privateAddresses` and `visibility` are the Z2 settings (ZR-3/ZR-4). */
const ZONE_SHAPE = Object.freeze(["name", "kind", "soa", "serialPolicy", "defaultTtl", "dnssec", "forward", "secondary", "disabled", "privateAddresses", "visibility"]);

/** The rrset record's field shape — a write is normalized to exactly these (plus the derived `key` and `owner`). */
const RRSET_SHAPE = Object.freeze(["zone", "name", "type", "view", "ttl", "records", "comment", "source", "key"]);

/**
 * The answer field each ZoneError code is about — what the validate leaf names on the answer (the field travels on the
 * action's outcome to the client). `WIRE_NOT_READY` maps to nothing: it is a wiring fault, never converted. A refusal
 * that carries its own field (the compiler names it — a bad `kind` is not about the zone's name) overrides the code's
 * default.
 * @readonly
 * @enum {string}
 */
const ANSWER_FIELD = Object.freeze({
	BAD_ZONE: "name",
	BAD_SERIAL_POLICY: "serialPolicy",
	SERIAL_SERVER_WRITTEN: "serial",
	APEX_SOA_REQUIRED: "soa",
	APEX_NS_REQUIRED: "name",
	APEX_NS_TAGGED_ONLY: "name",
	SOA_ON_RRSET: "type",
	ZONE_HAS_ORPHANS: "name",
	KIND_HAS_NO_DATA: "kind",
	BAD_OWNER: "name",
	BAD_TTL: "ttl",
	BAD_VIEW: "view",
	BAD_SOURCE: "source",
	BAD_RECORD: "records",
	BAD_WILDCARD: "name",
	CNAME_AT_APEX: "name",
	CNAME_COEXISTENCE: "name",
	CNAME_MULTIPLE: "records",
	BAD_PRESENTATION: "records",
	ZONE_IMMUTABLE: "zone",
	// The import/export round (digby#14): the io leaves' refusals, mapped like the rest.
	IMPORT_NAME_MISMATCH: "name",
	ZONE_EXISTS: "name",
	ZONE_NOT_FOUND: "name",
	IMPORT_TOO_LARGE: "text",
	IMPORT_REFUSED: "text",
	NOT_COMPILED: "name",
	ZONE_DISABLED: "disabled"
});

/**
 * Convert a `ZoneError` refusal into an ANSWER (the validate leaves' contract), or return the error unchanged when it
 * is not one — a wire failure underneath keeps its cause; `WIRE_NOT_READY` stays a code fault (a call reached the wire
 * before activate captured the surface is this package's own wiring bug, never a caller's "no"). The wire failure
 * itself stays on the ZoneError as the server-side `cause`: a raw wire error is not a value a client answer carries.
 * @param {unknown} err
 * @returns {unknown} the answer error to throw, or `err` as it is
 */
export function toAnswer(err) {
	if (!(err instanceof ZoneError) || err.code === ZoneErrorCode.WIRE_NOT_READY) return err;
	const field = err.field ?? ANSWER_FIELD[err.code];
	return answer(err.code, err.message, field ? { field } : {});
}

/**
 * A leaf that takes `{ zone }` refuses anything but a name, as `invalid-request` on the `zone` field.
 * @param {unknown} zone
 * @returns {void}
 */
export function requireZoneName(zone) {
	if (typeof zone !== "string" || zone.length === 0) {
		throw answer("invalid-request", `zone is the zone's name, got ${JSON.stringify(zone)}`, { field: "zone" });
	}
}

/**
 * Convert a `ZoneError` refusal into an ANSWER that also carries the io leaves' extra fields (digby#14): where the
 * refusal names an owner, a type or a master-file line, those ride the answer as strings in `fields` — what an answer
 * carries across the composed boundary (`IMPORT_REFUSED` names the refused rrset's owner, type and line this way; the
 * export and check refusals name their zone). A non-`ZoneError` is returned unchanged: the caller throws what this
 * returns, so a wire failure or a TypeError propagates as the fault it is, never mislabelled an answer.
 * @param {unknown} err
 * @returns {unknown} the answer error to throw, or `err` as it is
 */
export function toIoAnswer(err) {
	if (!(err instanceof ZoneError) || err.code === ZoneErrorCode.WIRE_NOT_READY) return err;
	const fields = {};
	if (typeof err.owner === "string" && err.owner) fields.owner = err.owner;
	if (typeof err.type === "number") fields.type = String(err.type);
	if (typeof err.line === "number") fields.line = String(err.line);
	if (typeof err.rule === "string" && err.rule) fields.rule = err.rule;
	const field = err.field ?? ANSWER_FIELD[err.code];
	return answer(err.code, err.message, { ...(field ? { field } : {}), ...(Object.keys(fields).length > 0 ? { fields } : {}) });
}

/**
 * The zone VALUE a record row compiles from: the compiler-known fields of the merged record, `disabled` booleaned.
 * `forward` and `secondary` ride too — the kind-aware compile (the Q4 decision) needs the forwarding blocks.
 * @param {object|null} row - a zone record row (its fields plus `id` / `rowVersion` / `serial`)
 * @returns {object}
 */
export function zoneValueOf(row) {
	return {
		name: row?.name,
		kind: row?.kind,
		soa: row?.soa,
		serialPolicy: row?.serialPolicy,
		defaultTtl: row?.defaultTtl,
		forward: row?.forward,
		secondary: row?.secondary,
		disabled: row?.disabled === true,
		privateAddresses: row?.privateAddresses ?? "local",
		visibility: row?.visibility ?? "auto"
	};
}

/**
 * The rrset VALUE a record row compiles/checks from (the io round, digby#14): the record's own fields with the
 * absentable ones in their no-value forms, exactly as a write normalizes them — `view` null, `ttl` null, `comment`
 * null, `source` manual. The framework's own columns (`id`, `rowVersion`, `deletedAt`) and the derived `key`/`owner`
 * are not part of a value and never ride along.
 * @param {object|null} row - an rrset record row (its fields plus `id` / `rowVersion`)
 * @returns {object}
 */
export function rrsetValueOf(row) {
	return {
		zone: row?.zone,
		name: row?.name,
		type: row?.type,
		view: row?.view ?? null,
		ttl: row?.ttl ?? null,
		records: row?.records,
		comment: row?.comment ?? null,
		source: row?.source ?? "manual"
	};
}

/**
 * The compile PREVIEW a record write is validated by: compile the zone (with the write applied) through the compiler —
 * the one source of truth for the DNS rules — in its PREVIEW mode (the r4 review's M8) and let its refusal speak.
 * Preview mode relaxes ONLY the completeness checks — a missing apex SOA compiles against the stand-in, the apex NS
 * is required in no view, a secondary whose transfer has not brought its SOA is not refused — so every per-view
 * content rule RUNS in every view, whatever the zone is missing: a write is refused for what it breaks, never for
 * what the zone is still waiting for (the compile enforces the completeness rules when the zone is served, and the
 * persisted compile pass reports the zone as skipped until then). Nothing else is relaxed — every content, kind and
 * shape rule refuses the write exactly as the served compile would.
 *
 * @param {object} zoneValue - the zone value (see {@link zoneValueOf})
 * @param {object[]} rrsets - the zone's rrsets with the write applied
 * @param {{ aside?: boolean, parse?: (row: object) => boolean, complete?: boolean }} [options] - `aside` sets refused
 *   records aside instead of refusing, and gives back what the compile found (see `compileZone`)
 * @returns {object|undefined} with `aside`, what the compile found
 * @throws {import("./errors.mjs").ZoneError} on any refusal the compiler raises against the write; the COMPLETENESS
 *   codes (the apex NS, and a secondary's NOT_TRANSFERRED — the Q4 decision's transfer gate) are never raised here
 */
export function previewZone(zoneValue, rrsets, options) {
	const found = compileZone(zoneValue, rrsets ?? [], null, { ...options, preview: true });
	if (options?.aside === true) return found;
}

/**
 * The preview of what stays behind at a name when records leave it: a delete, the old name of a rename, a view removal's drop
 * (CLDMV/digby#77). A name that was fine and would not be afterwards is refused, with the refusal of what stays. A name already
 * refused with the leaving records in place lets them go, whatever stays behind, so bad records (after a rule got stricter) can
 * always be removed. A zone value that is itself refused says nothing about the name's content and is refused as ever. The second
 * preview runs only when the first one refused.
 * @param {object} zoneValue - the zone value (see {@link zoneValueOf})
 * @param {object[]} before - the name's rows with the leaving records in place
 * @param {object[]} after - the name's rows without them
 * @param {(zoneValue: object, rrsets: object[], unread?: Map<string, unknown>) => import("./errors.mjs").ZoneError|null} [refusalOf] - `previewRefusal` of
 *   `check.mjs`, handed in by the caller because that module imports this one; absent, what stays is checked in full
 * @param {Map<string, unknown>} [unread] - the damaged ones among the rows, by `id` (see {@link findings})
 * @throws {import("./errors.mjs").ZoneError}
 */
export function previewRemaining(zoneValue, before, after, refusalOf, unread) {
	if (typeof refusalOf !== "function") {
		previewZone(zoneValue, after);
		return;
	}
	validateZone(zoneValue);
	const refusal = refusalOf(zoneValue, after, unread);
	if (refusal !== null && refusalOf(zoneValue, before, unread) === null) throw refusal;
}

/** The zone faults the rows make: a zone that has one may still be saved while it keeps the same one (digby#77). */
const ROW_MADE_FAULTS = new Set([ZoneErrorCode.APEX_NS_TAGGED_ONLY, ZoneErrorCode.KIND_HAS_NO_DATA]);

/** What makes two rows the same between two states: the `id`, and for a row without one the object itself. */
const sameAs = (row) => row?.id ?? row;

/** The preview where `previewAside` isn't handed in: a fault of the zone is thrown. */
const lookDirectly = (zoneValue, rrsets, options) => ({ ok: true, value: previewZone(zoneValue, rrsets, { ...options, aside: true }) });

/**
 * What a write makes worse (CLDMV/digby#77): the one place that says whether a state may be stored. The compiler sets
 * refused records aside in both states; this compares them. Records that were set aside before don't stop a write.
 *
 * In this order: a fault of the zone in the state after; a written row that is set aside there; a written row that
 * isn't served because of another one (it stands in that entry's `beside`, or `below` is set at its own name, in a
 * variant where it has a place); a row that is set aside after and wasn't before, or closes its name in a view where
 * it didn't. The state before is compiled only when something after is set aside, or a zone fault is to be
 * compared with it. Where it can't be compiled at all (records in a forward or stub zone, a bad zone value) there is
 * nothing to compare with.
 *
 * @param {object} zoneValue - the zone value after (see {@link zoneValueOf})
 * @param {object[]} before - the rows before
 * @param {object[]} after - the rows after
 * @param {{ written?: object[], was?: object, parse?: (row: object) => boolean, complete?: boolean, keeps?: boolean, unread?: Map<string, unknown>, repairs?: boolean, lookOf?: Function }} [how] -
 *   `written` are the rows of `after` this write writes; `was` the zone value before; `parse` picks the rows whose
 *   values are tried too; `complete` looks at the zone's completeness after (the import); `keeps` lets a zone save
 *   keep a fault its rows already make; `unread` are the stored rows that are in the zone by their `owner` alone, by `id`:
 *   both states set them aside as the pass does (CLDMV/digby#120); `repairs` says that the write names the `zone` of the rows
 *   it writes, so these aren't damaged afterwards. Without it a damaged row it writes stays set aside, which isn't this write's
 *   doing and refuses nothing by itself; `lookOf` is `previewAside` of `check.mjs`
 * @returns {{ fault: ZoneError|null, refused: Array<{ row: object, error: ZoneError }>, after: object|null, before: () => object|null }}
 *   `refused` in the order above; `before` compiles the state before on first use, null where it can't be compiled
 */
export function findings(zoneValue, before, after, { written = [], was = zoneValue, parse, complete = false, keeps = false, unread, repairs = false, lookOf = lookDirectly } = {}) {
	const still = new Map(unread);
	if (repairs) for (const row of written) still.delete(row.id);
	const post = lookOf(zoneValue, after, { parse, complete, unread: still });
	let pre = null;
	const earlier = () => (pre ??= lookOf(was, before, { parse, unread }));
	let fault = post.ok ? post.value.fault : post.refusal;
	if (fault && keeps && ROW_MADE_FAULTS.has(fault.code)) {
		const stored = earlier();
		if ((stored.ok ? stored.value.fault : stored.refusal)?.code === fault.code) fault = null;
	}
	const found = { fault, refused: [], after: post.ok ? post.value : null, before: () => (earlier().ok ? earlier().value : null) };
	if (!post.ok) return found;

	const { aside, variants } = post.value;
	const refused = new Map();
	const refuseRow = (row, error) => {
		if (!refused.has(row)) refused.set(row, error);
	};
	const entries = new Map(aside.map((entry) => [entry.row, entry]));
	for (const row of written) if (entries.has(row) && !still.has(row.id)) refuseRow(row, entries.get(row).error);
	for (const row of written) {
		const closer = closedBy(aside, variants, row);
		if (closer) refuseRow(row, closer.error);
	}
	if (aside.length > 0) {
		const compared = found.before();
		if (compared !== null) {
			// "Wasn't set aside before" goes by view: a row that another one hid closed nothing, and closes its name once
			// that one has moved away. A view the state before didn't have was answered from `all`.
			const had = new Map(compared.aside.map((entry) => [sameAs(entry.row), entry.where]));
			const then = (view) => (compared.variants[view] ? view : IMPLICIT_VIEW);
			for (const entry of aside) {
				const where = had.get(sameAs(entry.row));
				if (!where || entry.where.some((view) => !where.includes(then(view)))) refuseRow(entry.row, entry.error);
			}
		}
	}
	found.refused = [...refused].map(([row, error]) => ({ row, error }));
	return found;
}

/**
 * The set-aside record that keeps a good row from being served, or null. An NS further up isn't looked at: a save
 * reads only its own name, and a record below a good NS is saved as well. A node's `rest` closes nothing stored.
 * @param {object[]} aside - the compile's list
 * @param {object} variants - its variants
 * @param {object} row
 * @returns {object|null} the entry
 */
function closedBy(aside, variants, row) {
	const beside = aside.find((entry) => entry.beside?.some((other) => other.row === row));
	if (beside) return beside;
	for (const [view, { nodes, standing }] of Object.entries(variants)) {
		if (!standing.has(row)) continue;
		const name = foldKey(row.name);
		if (!nodes[name]?.aside?.below) continue;
		return aside.find((entry) => entry.type === TYPE.NS && entry.where.includes(view) && foldKey(entry.owner) === name) ?? null;
	}
	return null;
}

/**
 * {@link findings}, thrown: the refusal of the first thing the write makes worse, with that record's own code and
 * message. The arguments and the answer are those of {@link findings}.
 * @param {object} zoneValue
 * @param {object[]} before
 * @param {object[]} after
 * @param {object} [how]
 * @returns {ReturnType<typeof findings>}
 * @throws {import("./errors.mjs").ZoneError}
 */
export function judge(zoneValue, before, after, how) {
	const found = findings(zoneValue, before, after, how);
	const error = found.fault ?? found.refused[0]?.error;
	if (error) throw error;
	return found;
}

/**
 * A record that is saved, judged by the rows of its name: the record save and the editor's draft. The other rows'
 * stored values are tried, since one that can't be read closes its type. The saved row's own are tried only when they
 * are the stored ones (`kept`): new values are checked by the write itself, with their own message.
 * @param {object} zoneValue
 * @param {object[]} before - the rows of the name before
 * @param {object[]} after - and after
 * @param {object} row - the saved row, as it stands in `after`
 * @param {{ kept?: boolean, unread?: Map<string, unknown>, repairs?: boolean, lookOf?: Function }} [how] - see {@link findings}
 * @returns {ReturnType<typeof findings>}
 * @throws {import("./errors.mjs").ZoneError}
 */
export function judgeSave(zoneValue, before, after, row, { kept = false, unread, repairs, lookOf } = {}) {
	return judge(zoneValue, before, after, { written: [row], parse: (other) => kept || other !== row, unread, repairs, lookOf });
}

/**
 * Validate a ZONE write (the `zone` record type's rules). Returns the normalized fields to write, or `undefined` for a
 * delete (a delete has no fields and cannot make a zone invalid). A partial update writes only the fields it names —
 * the store patches; the returned fields are exactly the write's own, plus `serial` and `fingerprint` when the write
 * names them (the compile pass's server-written fields), plus the derived unique `key`.
 *
 * @param {object} mutation - the record mutation (`{ op, fields, ... }`)
 * @param {object|null} current - the record as it stands (flattened), null on a create
 * @param {{ caller: object|null, module: string|null }} by - who writes (the framework's `by`)
 * @param {{ rrsetsOf?: (zone: string) => object[], lookOf?: Function }} [deps] - store accessors; `rrsetsOf` names a
 *   zone's stored rrset rows and turns on the compile preview; `lookOf` is `previewAside` of `check.mjs`
 * @returns {{ fields: object }|undefined} the normalized fields, or `undefined` for a delete
 * @throws {import("./errors.mjs").ZoneError} on any refused input (codes in {@link ZoneErrorCode})
 */
export function validateZoneWrite(mutation, current, by, deps = {}) {
	const mayBe = current ? zoneKeysOfRow(current) : [];
	// The checks read the stored record as {@link readZoneRows} does (CLDMV/digby#120); only what the write names is written.
	if (current) current = readZoneRows([current]).readable[0] ?? current;
	if (mutation?.op === "delete") return undefined;
	const fields = mutation?.fields && typeof mutation.fields === "object" ? mutation.fields : {};
	const out = {};
	for (const key of ZONE_SHAPE) if (fields[key] !== undefined) out[key] = fields[key];

	// A create is normalized to its full shape: the kind and the enabled flag get their defaults, so a stored zone
	// record always carries them.
	if (!current) {
		out.kind ??= "primary";
		out.disabled ??= false;
		out.privateAddresses ??= "local";
		out.visibility ??= "auto";
		if (typeof out.name !== "string" || out.name.length === 0) {
			refuse(ZoneErrorCode.BAD_ZONE, "a zone needs a name", { zone: out.name, field: "name" });
		}
	}

	// THE RULES of the zone record (each red-proven in tests/zones/records.test.vitest.mjs before it landed):
	// RULE (serial and fingerprint, server-written): the plan's §6.4 — the zone's `serial` is server-written, and so is
	// the content fingerprint beside it (the r2 review's M5: the pass stores what the next compile — a restart among
	// them — compares against, so an unchanged zone keeps its serial across boots). Only this package's own compile
	// pass writes them: a write from its module with NO verified caller (the pass runs from the pinned scheduler job
	// and from self.zones.recompile, this package's server work). A caller present — even this module's — is an admin
	// path, and the admin path never names them.
	if (COMPILE_FIELDS.some((key) => fields[key] !== undefined)) {
		if (by?.module !== SELF_MODULE || by?.caller) {
			refuse(ZoneErrorCode.SERIAL_SERVER_WRITTEN, "the serial and the content fingerprint are server-written — only the compile pass writes them", { zone: out.name ?? current?.name });
		}
		if (fields.serial !== undefined) {
			if (!Number.isInteger(fields.serial) || fields.serial < 0 || fields.serial > 0xffffffff) {
				refuse(ZoneErrorCode.BAD_ZONE, `the serial ${JSON.stringify(fields.serial)} is not a serial number (a 32-bit unsigned integer)`, { zone: out.name ?? current?.name, field: "serial" });
			}
			out.serial = fields.serial;
		}
		if (fields.fingerprint !== undefined) {
			if (typeof fields.fingerprint !== "string") {
				refuse(ZoneErrorCode.BAD_ZONE, `the content fingerprint ${JSON.stringify(fields.fingerprint)} is not a string`, { zone: out.name ?? current?.name, field: "fingerprint" });
			}
			out.fingerprint = fields.fingerprint;
		}
	}
	// RULE (a zone is not renamed): its rrsets belong to it by name — a rename would orphan every one of them.
	// A damaged row is repaired by writing its name again (CLDMV/digby#120): the one its key says, or the one its stored name
	// says. With neither readable there is nothing to compare: the write says which zone it is.
	if (current && out.name !== undefined && mayBe.length > 0 && !mayBe.includes(foldKey(out.name))) {
		refuse(ZoneErrorCode.BAD_ZONE, `zone "${current.name}" is not renamed — remove it and create the new one`, { zone: current.name, field: "name" });
	}
	// RULE (ZR-2a, the M6 amendment): a forward or stub zone's view list is required (ZR-2), and the writes that
	// would leave the zone without one are settled here, before the merged value is validated: a CREATE of a forward
	// or stub zone whose block carries no list gets `["*"]` (every recursion-on view); a kind CHANGE to forward or
	// stub gets `["*"]` the same way; an UPDATE of an already-listed zone that names the block WITHOUT the list is
	// refused — a narrower list is a choice (`[]` is allowed, M6 (b)), a removed one is a shape loss. A stored row
	// that predates the rule (no list to lose) normalizes like a kind change.
	const zKind = out.kind ?? current?.kind ?? "primary";
	if (zKind === "forward" || zKind === "stub") {
		const blockKey = zKind === "forward" ? "forward" : "secondary";
		const listField = zKind === "forward" ? "forward.views" : "secondary.views";
		const zoneName = out.name ?? current?.name;
		const written = out[blockKey];
		if (written !== undefined && written !== null && typeof written === "object" && written.views === undefined) {
			const storedBlock = current ? stripRow(current)[blockKey] : undefined;
			const kindChanged = (current?.kind ?? "primary") !== zKind;
			const hasStoredList = storedBlock !== undefined && storedBlock !== null && typeof storedBlock === "object" && Array.isArray(storedBlock.views);
			if (current && !kindChanged && hasStoredList) {
				refuse(ZoneErrorCode.BAD_VIEW, `an update cannot remove zone.${listField} — set it to the list the zone should carry ([] means forward for nobody, M6)`, { zone: zoneName, field: listField });
			}
			out[blockKey] = { ...written, views: ["*"] };
		}
	}
	// RULE (the zone value is well-formed, whatever `disabled` says): the compiler's zone-value rules run for a
	// disabled zone too (the r2 review's M4 — only the completeness rules wait for the zone to be enabled). This is
	// the compiler's own validator, on the merged value, so the shapes of `soa`, `forward`, `secondary` and `dnssec`
	// are ruled here and at compile time by the same code.
	const merged = { ...stripRow(current), ...out };
	validateZone(merged);
	// RULE (apex SOA, per kind — the Q4 decision): an ENABLED PRIMARY carries its SOA on the zone value — on create,
	// and an update may not drop it. An enabled SECONDARY need not: its SOA arrives with the transfer, and until then
	// the compile reports NOT_TRANSFERRED (the preview allows the write; nothing is served). A forward or stub zone
	// carries NO soa at all — the compiler's kind rules refuse it above (the zone-value shapes run on the merged
	// value, enabled or disabled).
	const soa = out.soa !== undefined ? out.soa : current?.soa;
	const disabled = (out.disabled ?? current?.disabled) === true;
	const kind = out.kind ?? current?.kind ?? "primary";
	if (!disabled && kind === "primary" && !(soa && typeof soa === "object" && !Array.isArray(soa))) {
		refuse(ZoneErrorCode.APEX_SOA_REQUIRED, `zone "${out.name ?? current?.name}" carries no soa rdata`, { zone: out.name ?? current?.name, field: "soa" });
	}
	// The derived unique `key`: the zone's name in the codec's canonical folded form (the r2 review's S1 — `EXAMPLE.`
	// and `example.` are one zone, not two). The store's unique constraint reads it; the compiler's foldKey cannot
	// throw here, the name parse is the validator's above. A partial update that names no name leaves the stored key
	// alone — the write carries only what it names.
	if (!current || out.name !== undefined) out.key = foldKey(merged.name);
	// RULE (no silent re-adoption of a removed zone's orphans, the r3 review's S-new-3): creating a zone whose folded
	// key still carries LIVE rrsets from its previous life is refused ZONE_HAS_ORPHANS. The pass's removed-zone sweep
	// tombstones those rrsets as its own server write; until it has run, a re-create would silently re-adopt them and
	// serve stale records under a fresh zone. A delete is exempt (an orphan's own tombstone is how they go), and so is
	// an update — the rule is about the create that would adopt them.
	// A zone whose folded key is STILL STORED (a case-twin create, the r2 review's S1) skips the orphan rule: the
	// store's unique constraint refuses that create on `key`, the honest answer — the orphan rule is for the name
	// whose zone is really gone.
	if (!current && typeof deps.rrsetsOf === "function" && !(typeof deps.zoneOf === "function" && deps.zoneOf(merged.name))) {
		const orphans = deps.rrsetsOf(merged.name);
		if (Array.isArray(orphans) && orphans.length > 0) {
			refuse(
				ZoneErrorCode.ZONE_HAS_ORPHANS,
				`zone "${merged.name}" still carries ${orphans.length} rrset record${orphans.length === 1 ? "" : "s"} from its previous life — the compile pass sweeps them; create the zone again once it has run`,
				{ zone: merged.name, field: "name" }
			);
		}
	}
	// RULE (the zone still compiles with its rrsets): the compiler is the one source of truth for the DNS rules, so a
	// zone write is validated by compiling the MERGED zone over its stored rrsets — ALWAYS, a disabled zone included
	// (the r3 review's S-new-2: dropping a view stored rrsets are tagged with is refused in both states; the compiler
	// relaxes only the completeness rules for a disabled zone). The apex NS is the completeness rule a WRITE allows
	// through (a zone is built record by record); the compile enforces it when the zone is served.
	// The write is judged by what it makes worse (CLDMV/digby#77, see `findings`): records set aside already don't stop
	// it. Stored values aren't tried here: one that can't be read is set aside before and after alike.
	// EXCEPTION (the r3 review's M7.4): the compile pass's own serial/fingerprint write names no zone-value field — it
	// is server-written against content the pass itself just compiled, so it skips the preview (an O(zone) compile per
	// serial write, every pass, for nothing).
	const shapeFields = Object.keys(out).filter((k) => !COMPILE_FIELDS.includes(k) && k !== "key");
	if (typeof deps.rrsetsOf === "function" && shapeFields.length > 0) {
		const rows = deps.rrsetsOf(merged.name) ?? [];
		// A create has no state before: whatever is set aside is its own.
		// The state before is judged under the name written: these are its rows, also where a damaged zone stood under another one.
		judge(zoneValueOf(merged), current ? rows : [], rows, { was: { ...zoneValueOf(current ?? merged), name: merged.name }, keeps: true, lookOf: deps.lookOf });
	}
	return { fields: out };
}

/**
 * Validate an RRSET write (the `rrset` record type's rules). Returns the normalized fields to write, or `undefined`
 * for a delete. A partial update writes only the fields it names (plus the derived `key`, which the store's unique
 * constraint reads); a create is normalized to the full shape. The rdata is normalized to the canonical presentation
 * strings the store holds (digby#61) — a presentation string or a value is accepted, and the stored form is always
 * strings; a type change parses the stored strings with the CURRENT type first, then formats them as the new type.
 *
 * @param {object} mutation - the record mutation
 * @param {object|null} current - the record as it stands (flattened), null on a create
 * @param {{ caller: object|null, module: string|null }} by - who writes
 * @param {{ zoneOf?: (zone: string) => object|null, rrsetsOf?: (zone: string) => object[], priorRowsOf?: (ownerKey: string) => object[], refusalOf?: Function, lookOf?: Function, unread?: Map<string, unknown> }} [deps] - store
 *   accessors; `zoneOf`/`rrsetsOf` turn on their checks (zone existence, the compile preview) and `priorRowsOf` — the
 *   departing owner's rows, the leaf's second keyed read — turns on the rename's departing-group preview (the r4
 *   review's M9; a delete needs no second read, the write's own owner read IS the departing group); without it the
 *   zone read stands in, filtered to the departing owner (the r4 review's nit 1); `refusalOf` is `previewRefusal` of
 *   `check.mjs` and lets a record leave a name that is already refused (see {@link previewRemaining}); `lookOf` is
 *   `previewAside` of the same module, for {@link judge}; `unread` are the damaged ones among the rows handed in, by `id`
 * @returns {{ fields: object }|undefined} the normalized fields, or `undefined` for a delete
 * @throws {import("./errors.mjs").ZoneError} on any refused input (codes in {@link ZoneErrorCode})
 */
export function validateRrsetWrite(mutation, current, by, deps = {}) {
	// The checks read the stored record as {@link readRecordRows} does (CLDMV/digby#120); only what the write names is written.
	if (current) current = readRecordRows([current]).readable[0] ?? current;
	const isDelete = mutation?.op === "delete";
	const fields = !isDelete && mutation?.fields && typeof mutation.fields === "object" ? mutation.fields : {};
	const merged = { ...(stripRow(current)), ...fields };
	const out = {};
	if (!isDelete) for (const key of RRSET_SHAPE) if (fields[key] !== undefined) out[key] = fields[key];

	// A create is normalized to its full shape: the optional fields get their no-value forms, so a stored rrset record
	// always carries them (the compiler reads `view`/`ttl`/`comment`/`source` as absentable, but the record does not).
	if (!current && !isDelete) {
		out.view ??= null;
		out.ttl ??= null;
		out.comment ??= null;
		out.source ??= "manual";
		if (typeof out.zone !== "string" || out.zone.length === 0) refuse(ZoneErrorCode.BAD_OWNER, "an rrset names its zone", { zone: out.zone });
		if (typeof out.name !== "string" || out.name.length === 0) refuse(ZoneErrorCode.BAD_OWNER, "an rrset needs a name", { zone: out.zone, owner: out.name });
		if (out.records === undefined) refuse(ZoneErrorCode.BAD_RECORD, "an rrset carries its records", { zone: out.zone, owner: out.name });
	}

	// THE RULES of the rrset record (each red-proven in tests/zones/records.test.vitest.mjs before it landed):
	// RULE (the source write rules, by.module — the r2 review's M3 closes its three bypasses): an rrset whose stored
	// source is NOT manual belongs to its owning module (the plan's §6.4; the owners per §6.11 / §5.7 / §6.13), and
	// that is true of EVERY write to it — an update that names no source (a by-id rewrite of its records), a source
	// flip onto it, and its tombstone alike. The source never changes away from an owned source either (a hijack by
	// flipping it to manual is the same theft as a rewrite). A write that NAMES a non-manual source on a fresh or
	// manual rrset is the owner's alone, as before. A client write reaches the rules with NO module at all (the
	// framework's records.client path) — nobody's, so never an owner's.
	// EXCEPTION (the r3 review's S-new-3): the compile pass's removed-zone sweep tombstones an orphaned rrset as its
	// own server write — this package's own uncalled server work (the same shape the serial rule admits) may delete an
	// OWNED rrset whose zone is no longer stored. Every other writer is refused as before, and so is this package's
	// server work against an rrset whose zone still stands.
	const ownedSource = typeof current?.source === "string" && current.source !== "manual" ? current.source : null;
	if (ownedSource && by?.module !== SOURCE_OWNERS[ownedSource]) {
		const sweep =
			isDelete &&
			by?.module === SELF_MODULE &&
			!by?.caller &&
			typeof deps.zoneOf === "function" &&
			!deps.zoneOf(merged.zone);
		if (!sweep) {
			refuse(
				ZoneErrorCode.BAD_SOURCE,
				`"${current.name ?? merged.name}" carries the "${ownedSource}" source, written by ${SOURCE_OWNERS[ownedSource] ?? "no extension"} — not by ${String(by?.module ?? "a caller with no module")}`,
				{ zone: merged.zone, owner: merged.name }
			);
		}
	}
	if (!isDelete && out.source !== undefined && ownedSource && out.source !== ownedSource) {
		refuse(
			ZoneErrorCode.BAD_SOURCE,
			`the "${ownedSource}" source does not change away from its owner — remove the rrset and write it again as ${JSON.stringify(out.source)}`,
			{ zone: merged.zone, owner: merged.name }
		);
	}
	if (!isDelete && out.source !== undefined && out.source !== "manual") {
		if (!SOURCES.includes(out.source)) {
			refuse(ZoneErrorCode.BAD_SOURCE, `source ${JSON.stringify(out.source)} is not one of ${SOURCES.join(", ")}`, { zone: merged.zone, owner: merged.name });
		}
		if (by?.module !== SOURCE_OWNERS[out.source]) {
			refuse(ZoneErrorCode.BAD_SOURCE, `the "${out.source}" source is written by ${SOURCE_OWNERS[out.source] ?? "no extension"} — not by ${String(by?.module ?? "a caller with no module")}`, { zone: merged.zone, owner: merged.name });
		}
	}
	// RULE (the SOA lives on the zone value): an rrset never carries type SOA — the compiler silently ignores SOA
	// rrsets on input, so a stored one would be shadow data that does nothing.
	if (!isDelete && merged.type === TYPE.SOA) {
		refuse(ZoneErrorCode.SOA_ON_RRSET, "the SOA lives on the zone value — an rrset never carries type SOA", { zone: merged.zone, owner: merged.name });
	}
	// Normalization (not rules): the zone reference is stored in the codec's canonical folded form (the r2 review's
	// S5 — the store reads an rrset's zone by that folded key), and a create's shape checks ran above on what the
	// caller named.
	if (!isDelete && out.zone !== undefined) {
		try {
			out.zone = foldKey(out.zone);
		} catch (err) {
			// Only a wire error whose code is a name-parse failure (the `isNameParseFailure` allowlist) is a zone name
			// the codec refuses — the owner error it is. Everything else propagates (fail closed, digby#59 part 3): a
			// ZoneError escaping the seam is this package's own wiring refusal (WIRE_NOT_READY), a TypeError is a
			// broken wire leaf — never mislabelled BAD_OWNER.
			if (!isNameParseFailure(err)) throw err;
			refuse(ZoneErrorCode.BAD_OWNER, `zone "${out.zone}" does not parse as an absolute name`, { zone: out.zone, owner: out.name, cause: err });
		}
		merged.zone = out.zone;
	}
	// RULE (an rrset's zone cannot change, the r4 review's M10): an update whose zone differs from the stored row's
	// (after folding) is refused ZONE_IMMUTABLE, the same way a zone is not renamed — the old zone would keep serving
	// the record, because the change frame names only the NEW zone and the pass would never recompile the old one. To
	// move a record: delete it and create it in the new zone.
	if (!isDelete && current && out.zone !== undefined) {
		// Null is an unreadable stored zone: nothing to compare against, the other rules speak. A failure that isn't about
		// the name propagates, so ZONE_IMMUTABLE is never skipped for one.
		const storedZone = zoneKeyOfRecord(current);
		if (storedZone !== null && out.zone !== storedZone) {
			refuse(ZoneErrorCode.ZONE_IMMUTABLE, `the rrset "${merged.name}" is not moved between zones — delete it and create it in the new zone`, { zone: merged.zone, owner: merged.name, field: "zone" });
		}
	}
	// The zone the previews compile against: an rrset belongs to a stored zone — a DELETE is exempt from the existence
	// rule (an orphaned rrset — its zone was removed; a remove never cascades — can be deleted, never updated, the r2
	// review's S7), but the delete's own departing-group preview (the r4 review's M9) still runs when the zone stands.
	let zone = null;
	if (!isDelete) {
		zone = typeof deps.zoneOf === "function" ? deps.zoneOf(merged.zone) : null;
		if (typeof deps.zoneOf === "function" && !zone) {
			refuse(ZoneErrorCode.BAD_OWNER, `no zone "${merged.zone}" is stored`, { zone: merged.zone, owner: merged.name });
		}
	} else if (typeof deps.zoneOf === "function") {
		zone = deps.zoneOf(merged.zone) ?? null;
	}
	// RULE (the zone still compiles with this rrset applied): the compiler is the one source of truth for the DNS
	// rules — CNAME exclusivity per view, the wildcard rules, the owner inside the zone, the view tag, the ttl. The
	// preview compiles the zone over its stored rrsets with THIS write applied (replacing the record it updates,
	// removing it on a delete).
	// OWNER-LOCAL (the r3 review's M7), over the PRODUCTION read (the r4 review's M8): every compiler refusal is per
	// rrset or per owner name, so the preview compiles ONLY this write's owner group — the stored rrsets whose folded
	// (zone, owner) matches, which is exactly what the validate leaf's `find("rrset", { owner })` hands in — instead
	// of the whole zone. The preview runs in the compiler's PREVIEW mode (the r4 review's M8): the completeness checks
	// are relaxed, never swallowed — every per-view content rule runs in every view against the stand-in SOA, so a
	// coexistence hiding behind a missing apex NS or an untransferred secondary is refused at the write that creates
	// it. The apex SOA stand-in is the compiler's own (the zone value's, synthesized onto the apex node either way),
	// so CNAME_AT_APEX still fires for a write at the apex. A differential test proves owner-local refuse/accept
	// equals the full-zone preview's over the production read (tests/zones/records.test.vitest.mjs).
	// The write's owner key, hoisted for the departing-group rule below. A name the codec refuses arrives at the
	// derived-key derivation further down as the BAD_OWNER it is — the previews run only when the key derives.
	let ownerKey = null;
	if (zone && typeof deps.rrsetsOf === "function") {
		// An update keeps the record's `id`: by it the row is the same one before and after.
		const id = current?.id === undefined ? {} : { id: current.id };
		const previewRow = { ...merged, ...id, view: merged.view ?? null, source: merged.source ?? "manual", ...(out.records !== undefined ? { records: out.records } : {}) };
		try {
			ownerKey = rrsetOwnerOf(previewRow);
		} catch (err) {
			// Fail closed (digby#59 part 3): only a wire error whose code is a name-parse failure is swallowed (the
			// write's own derivation refuses it further down) — a ZoneError, a TypeError or any other error
			// propagates, never swallowed into "no preview".
			if (!isNameParseFailure(err)) throw err;
		}
		if (ownerKey !== null) {
			const owned = deps.rrsetsOf(merged.zone).filter((r) => isOwnedBy(r, ownerKey));
			const group = owned
				.filter((r) => !(isDelete && current && r.id === current.id))
				.map((r) => (!isDelete && current && r.id === current.id ? previewRow : r));
			if (!isDelete && !group.some((r) => r === previewRow)) group.push(previewRow);
			// A delete only takes away, so it is judged as what stays behind (CLDMV/digby#77); every other write by what it
			// makes worse (see `judgeSave`). A change of view, name or TTL alone keeps the stored values.
			if (isDelete) previewRemaining(zoneValueOf(zone), owned, group, deps.refusalOf, deps.unread);
			else {
				const kept = out.records === undefined && (out.type === undefined || out.type === current?.type);
				judgeSave(zoneValueOf(zone), owned, group, previewRow, { kept, unread: deps.unread, repairs: out.zone !== undefined, lookOf: deps.lookOf });
			}
		}
	}
	// RULE (the group the row is LEAVING is previewed too, the r4 review's M9): an update that renames the row away
	// removes it from its old owner group — and the removal can EXPOSE a refusal the arriving group never sees (the
	// manual override that hid a two-record CNAME), which is refused unless the old name was already refused with the
	// row in it (CLDMV/digby#77, see `previewRemaining`). The departing group is previewed with the row gone from it —
	// owner-local and cheap, and it runs for every row, manual or sourced. A DELETE needs no second preview here: the
	// write's owner key IS the row's own, so the owner-group preview above already compiled the departing group with
	// the row gone from it. The rename needs the old owner's rows, which the validate leaf fetches as a second keyed
	// read (`deps.priorRowsOf`); without one — a unit store — the write's own zone read stands in, filtered to the
	// departing owner (the r4 review's nit 1), so the departing preview runs either way.
	const renamed = !isDelete && current && typeof current.name === "string" && ownerKey !== null && ownerKey !== rowOwnerKey(current);
	if (renamed && zone && current) {
		const priorKey = rowOwnerKey(current);
		if (priorKey !== null) {
			const priorRows = typeof deps.priorRowsOf === "function" ? deps.priorRowsOf(priorKey) : deps.rrsetsOf(merged.zone);
			const departing = (Array.isArray(priorRows) ? priorRows : []).filter((r) => isOwnedBy(r, priorKey));
			previewRemaining(zoneValueOf(zone), departing, departing.filter((r) => r.id !== current.id), deps.refusalOf, deps.unread);
		}
	}

	// Normalization (not rules): the rdata is parsed by the codec's presentation parser, and the derived unique `key`
	// names the rrset's (zone, name, type, view, source) in the codec's canonical folded form — the store's unique
	// constraint reads it, so `example.` and `EXAMPLE.` are one name, and a manual override stands BESIDE the sourced
	// row it overrides instead of colliding with it (the r2 review's M2). The derived `owner` beside it names the
	// rrset's (zone, owner) alone (the r3 review's M7.1) — the folded key the owner-group reads and the owner-local
	// preview go by.
	if (!isDelete) {
		// A type change re-checks the rdata against the NEW type (the r2 review's S2, the r3 review's M3): the
		// stored records — whether they ride the write because it names none, or because its records ARE the
		// stored ones (record.set MERGES the stored row into the write, so fields.records IS the stored records; a
		// direct by-id update can carry them too) — are parsed with the CURRENT type first (parseStoredRrset) and
		// then formatted as the new type (normalizeValue): A→TXT and MX→TXT are refused BAD_RECORD, exactly the
		// refusals the data earned when it was written. The rule keys on the TYPE CHANGING, never on the records
		// being absent — keyed on absence, the leaf's merge would re-normalize the stored strings as the new type
		// and accept the change (the r2 review's M1: "192.0.2.1" is a valid bare TXT word). "The stored ones" is
		// the equality docs/zones.md defines and the replace diff uses — the sorted canonical strings' plain
		// equality, order-blind (the r3 review's SF-1: an in-order compare let a REVERSED A pair through as TXT).
		// A write that supplies DIFFERENT records together with the change normalizes those as the new type, as
		// before — and so does every write that does not change the type.
		const typeChanged = out.type !== undefined && out.type !== current?.type;
		const allStrings = (records) => Array.isArray(records) && records.every((value) => typeof value === "string");
		let ridesStored = typeChanged && Array.isArray(current?.records) && (out.records === undefined || (allStrings(out.records) && allStrings(current.records)));
		if (ridesStored && out.records !== undefined) {
			const written = out.records.slice().sort();
			const stored = current.records.slice().sort();
			ridesStored = written.length === stored.length && written.every((value, i) => value === stored[i]);
		}
		if (ridesStored) {
			// The refusal names the OWNER — the write's name, or the record's on a type-only update (the r3
			// review's nit: out.name alone is undefined there and the message carried "?").
			const ctx = { zone: out.zone ?? merged.zone, owner: out.name ?? merged.name };
			// A DNAME's stored records do not carry over into another type (CLDMV/digby#70): a codec that types DNAME as
			// { target } would let them pass as CNAME, NS or PTR.
			if (current.type === TYPE_DNAME) {
				refuse(ZoneErrorCode.BAD_RECORD, `"${ctx.owner ?? "?"}" holds DNAME records, which do not carry over to type ${out.type}: give the new records`, ctx);
			}
			const parsed = parseStoredRrset({ zone: merged.zone, name: merged.name, type: current.type, records: out.records ?? current.records }).records;
			out.records = parsed.map((value) => normalizeValue(out.type, value, ctx));
		} else if (out.records !== undefined) {
			out.records = normalizeRdata(out.type ?? merged.type, out.records, { zone: out.zone ?? merged.zone, owner: out.name ?? merged.name });
		}
		const derived = deriveRrsetKeys(merged);
		out.key = derived.key;
		out.owner = derived.owner;
	}
	return isDelete ? undefined : { fields: out };
}

/**
 * The derived unique fields of an rrset: `key` = `<zone>|<owner>|<type>|<view>|<source>` and `owner` =
 * `<zone>|<owner>` — the names in the codec's canonical folded form, the view JSON-quoted so a view literally named
 * `"null"` never collides with the null-view key (the r2 review's nit), the source last (the r2 review's M2: a manual
 * override and the sourced row it overrides are two records, one key each). Both names must parse — a caller error is
 * refused as the owner it is.
 * @param {object} merged - the merged record fields
 * @returns {{ key: string, owner: string }}
 */
function deriveRrsetKeys(merged) {
	try {
		const owner = `${foldKey(merged.zone)}|${foldKey(merged.name)}`;
		return { key: `${owner}|${merged.type}|${JSON.stringify(merged.view ?? null)}|${merged.source ?? "manual"}`, owner };
	} catch (err) {
		// Fail closed on the wire's own class (digby#59 part 3, the r2 review's N3): a wire failure is mapped to the
		// refusal the name error is; ANYTHING ELSE propagates — a ZoneError escaping the seam (WIRE_NOT_READY), a
		// TypeError from a broken wire leaf — a wire bug is never a caller's BAD_OWNER.
		if (!isWireError(err)) throw err;
		refuse(ZoneErrorCode.BAD_OWNER, `"${merged.name}" does not parse as an absolute name`, { zone: merged.zone, owner: merged.name, cause: err });
	}
}

/**
 * The derived `owner` key of an rrset value — `<folded zone>|<folded owner name>` (the r3 review's M7.1): the
 * folded key the validate leaf's owner-group read (`self.host.records.find("rrset", { owner })`) goes by, and the
 * write stores beside `key`. Both names must parse; a caller error arrives as the ZoneError the caller maps.
 * @param {{ zone: string, name: string }} rrset - the rrset value (or record row) naming its zone and owner
 * @returns {string}
 */
export function rrsetOwnerOf(rrset) {
	return `${foldKey(rrset.zone)}|${foldKey(rrset.name)}`;
}

/**
 * The derived unique `key` of an rrset VALUE, for resolving which stored record a write names (the record.set leaf's
 * natural-key read, the r3 review's M7.5): the same string the write path derives. Absent `view` reads as the null
 * view and absent `source` as `manual`, exactly as the write normalizes them.
 * @param {{ zone: string, name: string, type: number, view?: string|null, source?: string }} rrset
 * @returns {string}
 * @throws {import("./errors.mjs").ZoneError} when either name does not parse (the caller maps it — the write's own
 *   validate refuses the same input with the same code)
 */
export function rrsetKeyOf(rrset) {
	return deriveRrsetKeys({ ...rrset, view: rrset.view ?? null, source: rrset.source ?? "manual" }).key;
}

/**
 * The owner key a stored rrset row reads by: its derived `owner` field, or — a row stored before the field existed
 * (nothing is deployed; the rows the unit stores build by hand) — derived from its zone and name. A row whose names
 * do not parse reads as no owner (it can never match a write's owner group), also when its `owner` field still says the
 * name it had: it is under no name, and a preview of that name with it would be refused already, so anything could leave.
 * @param {object} row
 * @returns {string|null}
 */
export function rowOwnerKey(row) {
	if (storedKey(row?.name) === null) return null;
	return saidOwner(row) ?? (storedKey(row.zone) === null ? null : rrsetOwnerOf(row));
}

/** The owner a stored row's `owner` field says, or null when it has none. */
function saidOwner(row) {
	return typeof row?.owner === "string" && row.owner ? row.owner : null;
}

/**
 * Whether a stored row is under this owner key: `rowOwnerKey(row) === ownerKey`. The visibility preview asks it of every row of
 * a zone, and so does a write whose caller hands in the whole zone (the validate leaf hands in the owner's rows alone), so a row
 * that says another owner is answered without reading its names.
 * @param {object} row
 * @param {string} ownerKey
 * @returns {boolean}
 */
export function isOwnedBy(row, ownerKey) {
	const said = saidOwner(row);
	return (said === null || said === ownerKey) && rowOwnerKey(row) === ownerKey;
}

/**
 * Who holds an rrset's place although its own name can't be read (CLDMV/digby#151). The store keeps one record per `key`, and
 * such a record still has the one it was saved under, so another record can't be written there. A removal of a view and an
 * import ask before they write.
 * @param {object[]} rows - stored rows
 * @returns {(rrset: object) => object|null} the stored row that holds the place of `rrset`
 */
export function unreadHolders(rows) {
	const byKey = new Map(rows.map((row) => [row.key, row]));
	return (rrset) => {
		const row = byKey.get(rrsetKeyOf(rrset));
		return row !== undefined && storedKey(row.name) === null ? row : null;
	};
}

/**
 * Normalize an rrset's rdata values into the canonical presentation strings the record stores (digby#61): every
 * element goes through {@link normalizeValue}, so a write may carry presentation strings or parsed values and the
 * stored form is always strings — equal data always gives equal strings whatever form or spelling arrived.
 * @param {number} type - the rrset's type number
 * @param {unknown} records - the rrset's records value
 * @param {{ zone?: string, owner?: string }} [ctx]
 * @returns {string[]}
 */
function normalizeRdata(type, records, ctx = {}) {
	if (!Array.isArray(records) || records.length === 0) {
		refuse(ZoneErrorCode.BAD_RECORD, `an rrset carries its records as a non-empty array (got ${JSON.stringify(records)})`, ctx);
	}
	// The per-value normalize is a named function, not an inline map callback: the two N3 wire-failure gates inside
	// it are pinned by file and FUNCTION (the catch-sites checker), and an "(anonymous)" pin would not survive an
	// edit.
	return records.map((value) => normalizeValue(type, value, ctx));
}

/**
 * Normalize ONE rdata value into its CANONICAL PRESENTATION STRING (digby#61 — the form the store holds): a
 * presentation string is parsed and re-formatted (`formatRdata(type, parseRdata(type, value))`), so equal data always
 * gives equal strings whatever spelling arrived; a value is checked by formatting it, and the formatted text is what
 * is stored. Parse and format failures keep their refusal (BAD_RECORD with the field); the catches are the checker's
 * pinned N3 gates. Exported for the import (digby#14): the reader's parsed values become the stored strings through
 * THIS function — never a second formatter.
 * @param {number} type - the rrset's type number
 * @param {unknown} value - one record value (a presentation string, or a structured value)
 * @param {{ zone?: string, owner?: string }} ctx
 * @returns {string} the canonical presentation text
 */
export function normalizeValue(type, value, ctx = {}) {
	if (typeof value === "string") {
		try {
			return formatRdata(type, parseRdata(type, value));
		} catch (err) {
			// Fail closed on the wire's own class (digby#59 part 3, the r2 review's N3): a wire failure is
			// mapped to the refusal the rdata error is; anything else propagates — a wire bug is never a
			// caller's BAD_RECORD.
			if (!isWireError(err)) throw err;
			refuse(ZoneErrorCode.BAD_RECORD, `the rdata of "${ctx.owner ?? "?"}" (${type}) does not parse: ${JSON.stringify(value)}`, { ...ctx, cause: err });
		}
	}
	// A DNAME value is taken in the generic form ({ data }) only, whatever the codec can format (CLDMV/digby#70).
	if (type === TYPE_DNAME && (value?.data === undefined || value.target !== undefined)) {
		refuse(ZoneErrorCode.BAD_RECORD, `the rdata of "${ctx.owner ?? "?"}" (${type}) is a DNAME that is not in the generic form "\\# <length> <hex>": ${JSON.stringify(value)}`, ctx);
	}
	try {
		return formatRdata(type, value);
	} catch (err) {
		// Fail closed on the wire's own class (digby#59 part 3, the r2 review's N3): a wire failure is mapped to
		// the refusal the rdata error is; anything else propagates — a wire bug is never a caller's BAD_RECORD.
		if (!isWireError(err)) throw err;
		refuse(ZoneErrorCode.BAD_RECORD, `the rdata of "${ctx.owner ?? "?"}" (${type}) is not a value the wire can carry: ${JSON.stringify(value)}`, { ...ctx, cause: err });
	}
}

/**
 * The STORED FORM of an rrset's `records` is canonical presentation text (digby#61): the record fields live in a JSON
 * column, and parsed values that carry bytes — the TXT/SPF character-strings, a CAA value, the SSHFP/TLSA/DS/DNSKEY
 * digests and keys, the SVCB params, the RFC 3597 generic `data` — round-trip through it as `{"0":…}` objects,
 * silently. Strings survive it, so strings are what the store holds; this converts one stored row back to what the
 * compiler, the check and the exporter work on. A STRING record is parsed by the codec's presentation parser; an
 * already-parsed VALUE (a reader parse, a peer's value) passes through unchanged — checked, like every value, by
 * formatting it. Anything else — a string that does not parse, a stored non-string the wire cannot carry (the legacy
 * object shape) — refuses BAD_RECORD naming the owner and type: only data written outside the validate leaf can put
 * one there. Nothing is deployed, so there is no migration — a legacy object is refused, not converted (docs/zones.md,
 * "Stored form").
 *
 * Called on the SERVED path only (the design's R1): inside `compileZone` after the per-rrset validation — the preview
 * and the disabled-zone compile stay content-blind, they judge shape and merged structure, never record content — and
 * inside `checkZone`, where a failure is COLLECTED as an error, never thrown. The published `compile` leaf and the
 * import pre-check hand it either form.
 * @param {object} row - a stored rrset row (its fields plus the framework's own columns)
 * @returns {object} the row with `records` parsed (values passing through as they are)
 * @throws {import("./errors.mjs").ZoneError} BAD_RECORD when a record does not parse or is not a value the wire carries
 */
export function parseStoredRrset(row) {
	const ctx = { zone: row?.zone, owner: row?.name, type: row?.type };
	if (!Array.isArray(row?.records) || row.records.length === 0) {
		refuse(ZoneErrorCode.BAD_RECORD, `the stored records of "${row?.name ?? "?"}" (${row?.type}) are not a non-empty array (got ${JSON.stringify(row?.records)})`, ctx);
	}
	const records = new Array(row.records.length);
	for (let i = 0; i < row.records.length; i++) {
		const value = row.records[i];
		if (typeof value === "string") {
			try {
				records[i] = parseRdata(row.type, value);
				continue;
			} catch (err) {
				// Fail closed on the wire's own class (digby#59 part 3, the r2 review's N3): a wire failure is the
				// stored record the codec refuses — BAD_RECORD naming the owner and type; anything else propagates,
				// never mislabelled.
				if (!isWireError(err)) throw err;
				refuse(ZoneErrorCode.BAD_RECORD, `the stored records of "${row?.name ?? "?"}" (${row?.type}) do not parse: ${JSON.stringify(value)}`, { ...ctx, cause: err });
			}
		}
		try {
			// An already-parsed value passes through (a reader parse, a peer's value) — checked by formatting it,
			// the same verdict every value gets on the write path. A non-string that fails it is the legacy object
			// a JSON column made of bytes.
			formatRdata(row.type, value);
		} catch (err) {
			if (!isWireError(err)) throw err;
			refuse(ZoneErrorCode.BAD_RECORD, `the stored records of "${row?.name ?? "?"}" (${row?.type}) are not a value the wire can carry (a legacy object?): ${JSON.stringify(value)}`, { ...ctx, cause: err });
		}
		records[i] = value;
	}
	return { ...row, records };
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
