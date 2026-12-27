/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/private.mjs
 *	@Date: 2026-12-01T02:19:06-08:00 (1796120346)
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
 * @fileoverview The private-address matcher and the address summary (CLDMV/digby#64 §10.4). An address is private when
 * the codec says so (the standard private ranges, always), or the app's `privateRanges` list holds it, or the list
 * holds the IPv4 address inside it (CLDMV/digby#103): the list only adds. Which addresses make an automatic zone
 * visible is {@link opensZone}: public ones a person, a key or a zone transfer brought. The summary walks
 * a compiled snapshot's variants for every address the zone serves — every A and AAAA, glue included, plus the
 * addresses in SVCB/HTTPS `ipv4hint`/`ipv6hint` — so visibility (§10.5) and the stripped copies (§10.4) judge what
 * every variant actually serves.
 *
 * Addresses are matched as BYTES: each range's address is parsed with the wire codec's own A/AAAA presentation
 * parse (no `node:net`, no second parser), encoded to its wire bytes, and masked at the range's prefix length; a
 * record's bytes are in the list when the masked prefix equals a range's masked network. An entry that does not parse
 * is left out with `BAD_PRIVATE_RANGE`; an empty list adds nothing, and `NO_PRIVATE_RANGES` says so.
 */

import { TYPE, encodeRdataBytes, innerAddress, isWireError, parseRdata, privateAddress } from "./codec.mjs";

/** The most entries a private table uses; past it one `BAD_PRIVATE_RANGE LIMIT` warning names the cap. */
export const PRIVATE_RANGE_LIMIT = 256;

/** The SvcParam keys that carry addresses (RFC 9460 §14.3.2): `ipv4hint` and `ipv6hint`. */
const SVC_IPV4HINT = 4;
const SVC_IPV6HINT = 6;

const NO_RANGES = { code: "NO_PRIVATE_RANGES", reason: "EMPTY", message: "the private-range list is empty: only the standard private ranges count" };

/**
 * Parse the raw `privateRanges` setting value into the matcher's table, collecting the warnings the pass and the
 * check report (§15.2). Pure over the seam — the one parse everywhere.
 * @param {unknown} value - the setting's raw value (an array of CIDR strings when well-formed)
 * @returns {{ table: Array<{ family: 4|6, network: Uint8Array, mask: Uint8Array, length: number }>, warnings: Array<{ code: string, reason: string, index?: number, message: string }> }}
 */
export function parsePrivateRanges(value) {
	const warnings = [];
	if (!Array.isArray(value)) {
		// The setting resolves to null when nothing is stored and the app pins nothing (the schema default is the
		// CALLER's to apply) — treated as empty, and the empty-table warning rides beside the shape one (§4.5).
		return {
			table: [],
			warnings: [
				{ code: "BAD_PRIVATE_RANGE", reason: "NOT_A_LIST", message: "privateRanges is not a list of CIDR strings, so it can't be read and is left out; the standard private ranges still count" },
				{ ...NO_RANGES }
			]
		};
	}
	const table = [];
	const seen = new Set();
	for (let i = 0; i < value.length; i++) {
		const entry = parseRangeEntry(value[i]);
		if (!entry.ok) {
			warnings.push({ code: "BAD_PRIVATE_RANGE", reason: "PARSE", index: i, message: `privateRanges[${i}] (${JSON.stringify(value[i])}) is not a CIDR of an address the wire parses, so it can't be read and is left out; the standard private ranges still count` });
			continue;
		}
		const key = `${entry.family}|${Array.from(entry.network).join(",")}|${entry.length}`;
		if (seen.has(key)) continue; // duplicates collapse
		seen.add(key);
		table.push(entry);
	}
	// The cap counts DISTINCT usable entries: a table padded with duplicates of the same network does not spend the
	// budget, so the LIMIT warning fires only when more than PRIVATE_RANGE_LIMIT distinct networks arrive.
	if (table.length > PRIVATE_RANGE_LIMIT) {
		table.length = PRIVATE_RANGE_LIMIT;
		warnings.push({ code: "BAD_PRIVATE_RANGE", reason: "LIMIT", index: PRIVATE_RANGE_LIMIT, message: `privateRanges carries more than ${PRIVATE_RANGE_LIMIT} usable entries: the entries past the limit are left out; the standard private ranges still count` });
	}
	if (table.length === 0) {
		warnings.push({ ...NO_RANGES });
	}
	return { table, warnings };
}

/**
 * Parse one CIDR entry: the address with the wire codec's A/AAAA presentation parse, the prefix masked in.
 * @param {unknown} entry
 * @returns {{ ok: true, family: 4|6, network: Uint8Array, mask: Uint8Array, length: number } | { ok: false }}
 */
function parseRangeEntry(entry) {
	if (typeof entry !== "string" || entry.length === 0) return { ok: false };
	const slash = entry.indexOf("/");
	const text = slash === -1 ? entry : entry.slice(0, slash);
	const prefixText = slash === -1 ? null : entry.slice(slash + 1);
	const family = text.includes(":") ? 6 : 4;
	const type = family === 4 ? TYPE.A : TYPE.AAAA;
	const max = family === 4 ? 32 : 128;
	const bytes = recordBytes(type, text);
	if (bytes === null) return { ok: false };
	let length = max;
	if (prefixText !== null) {
		if (!/^\d+$/.test(prefixText)) return { ok: false };
		length = Number(prefixText);
		if (length > max) return { ok: false };
	}
	const mask = new Uint8Array(bytes.length);
	const whole = Math.floor(length / 8);
	for (let i = 0; i < bytes.length; i++) mask[i] = i < whole ? 0xff : i === whole ? (0xff << (8 - (length % 8))) & 0xff : 0;
	const network = new Uint8Array(bytes.length);
	for (let i = 0; i < bytes.length; i++) network[i] = bytes[i] & mask[i];
	// A mapped range of /96 or longer is the IPv4 range it carries; a shorter one no longer masks to a mapped address.
	const carried = innerAddress(network);
	if (carried?.form === "mapped") return { ok: true, family: 4, network: carried.octets, mask: mask.slice(12), length: length - 96 };
	return { ok: true, family, network, mask, length };
}

/**
 * One address rdata parsed and encoded: a parsed value goes straight through, a stored presentation string is
 * parsed first (the stored form is strings, digby#61) — and an SVCB/HTTPS record held as a string comes back as
 * its parsed value, so the summary reads hints off stored rows and parsed rows alike (the Z2 r1 review's MF2).
 * The ONE swallow in this module, pinned in tests/catch-sites.test.vitest.mjs: only a WIRE error answers null (a bad
 * table address, a stored record or hint the codec refuses — operator and store data). A bad table address is warned
 * about; a stored address the codec refuses is one its caller can't read. Everything else — a TypeError from a broken
 * wire leaf, WIRE_NOT_READY — is a fault and propagates: a fail-open catch here would silently serve private addresses
 * and mark the zone visible.
 * @param {number} type - the record's type (A or AAAA for the address itself; the SVCB/HTTPS record whose hint is being read)
 * @param {unknown} value - the rdata value or canonical presentation string
 * @returns {{ value: unknown, bytes: Uint8Array } | null} null only for a wire error
 */
function wireValue(type, value) {
	try {
		const parsed = typeof value === "string" ? parseRdata(type, value) : value;
		return { value: parsed, bytes: encodeRdataBytes(type, parsed) };
		// catch-exempt: only a wire error answers null — a bad table address is warned about, a stored address the codec refuses is one its caller can't read; any other failure is a fault and propagates
	} catch (err) {
		if (!isWireError(err)) throw err;
		return null;
	}
}

/**
 * The wire bytes of one address rdata: a parsed value encodes directly, a stored presentation string is parsed
 * first (the stored form is strings, digby#61). Null only for a wire error — see {@link wireValue}.
 * @param {number} type - the record's type (A or AAAA for the address itself; the SVCB/HTTPS record whose hint is being read)
 * @param {unknown} value - the rdata value or canonical presentation string
 * @returns {Uint8Array|null}
 */
export function recordBytes(type, value) {
	const parsed = wireValue(type, value);
	return parsed === null ? null : parsed.bytes;
}

/**
 * Is this A/AAAA rdata value's address private? The one place that decides it: the codec's own private addresses, then
 * the list as the address stands, then the list against the IPv4 address inside it. A wire fault is thrown on.
 * @param {Array<{ family: 4|6, network: Uint8Array, mask: Uint8Array, length: number }>} table - the parsed list
 * @param {Uint8Array} bytes - the record's wire bytes (4 for A, 16 for AAAA)
 * @returns {boolean}
 */
export function isPrivate(table, bytes) {
	if (privateAddress(bytes)) return true;
	if (listHolds(table, bytes)) return true;
	const carried = innerAddress(bytes);
	return carried !== null && listHolds(table, carried.octets);
}

/**
 * Whether an address from this source may make a zone visible at all: one a person or a key entered, or one that came
 * with a zone transfer. The one place that knows the sources.
 * @param {string} source
 * @returns {boolean}
 */
export function mayOpen(source) {
	return source === "manual" || source === "transfer";
}

/**
 * Whether an address makes an automatic zone visible: a public one from a source that {@link mayOpen}. A device's
 * address, or one from any other source, never does.
 * @param {Array<{ family: 4|6, network: Uint8Array, mask: Uint8Array, length: number }>} table
 * @param {{ bytes: Uint8Array, source: string }} address - as {@link addressRecords} reports it
 * @returns {boolean}
 */
export function opensZone(table, { bytes, source }) {
	return mayOpen(source) && !isPrivate(table, bytes);
}

/** The masked-prefix equality against each range, so a /24 range matches exactly its 256 addresses. */
function listHolds(table, bytes) {
	for (const range of table) {
		if (range.network.length !== bytes.length) continue;
		let match = true;
		for (let i = 0; i < bytes.length; i++) {
			if ((bytes[i] & range.mask[i]) !== range.network[i]) {
				match = false;
				break;
			}
		}
		if (match) return true;
	}
	return false;
}

/**
 * Every address the compiled variants serve: each A and AAAA record (glue included), plus the addresses in
 * SVCB/HTTPS `ipv4hint`/`ipv6hint`. Records arrive as parsed values OR as the stored presentation strings (the
 * disabled compile, the §10.6 leaf and the editor drafts hold strings — the served compile parses first), so each
 * SVCB/HTTPS record is parsed here before its hints are read: every code path summarises the same addresses. A
 * stored record the codec refuses (only data written outside the validate leaf can put one there) is SKIPPED here,
 * never thrown, so the visibility derivation and the stripping decision cannot fault the pass. Each address carries the
 * `source` it came from (`"manual"` if none) and is reported once per (owner, type, address, source): where rows of several
 * sources share one rrset, the variant's `sources` says it record by record, since the rrset names only one of them. A
 * hint address carries the record that holds it as `carrier`, so the
 * visibility report names SVCB/HTTPS, not the hint's family.
 *
 * A record that is set aside still counts (digby#77): a variant's `closed` groups hold the rows that left no rrset,
 * and their addresses are read too. `onUnreadable` hears the source of every value or type that can't be read: in a closed group,
 * and in the rrsets of a disabled zone, whose stored values no compile has judged.
 * @param {object} variants - the compiled variants (`{ [variant]: { nodes, closed?, sources? } }`); a closed group is
 *   `{ owner, type, rows, outside? }`, `outside` for a row with no name in the zone; `sources` maps an rrset to the
 *   source of each of its records
 * @param {(source: string) => void} [onUnreadable] - called for each row, or address in it, that can't be read
 * @returns {Array<{ owner: string, type: number, source: string, carrier?: number, address: string, bytes: Uint8Array, outside?: true }>}
 */
export function addressRecords(variants, onUnreadable = () => {}) {
	const out = [];
	const seen = new Set();
	/** One address, unless it was reported before; false when it can't be read. */
	const add = (owner, type, value, extra) => {
		const key = `${extra.outside ? "outside " : ""}${owner}|${type}|${describe(value)}|${extra.source}`;
		if (seen.has(key)) return true;
		const parsed = wireValue(type, value);
		if (parsed === null) return false;
		seen.add(key);
		out.push({ owner, type, address: addressText(value), bytes: parsed.bytes, ...extra });
		return true;
	};
	/** One A, AAAA, SVCB or HTTPS record of the owner; false when something in it can't be read. */
	const read = (owner, type, record, source, outside = false) => {
		const extra = outside ? { source, outside: true } : { source };
		if (type === TYPE.A || type === TYPE.AAAA) return add(owner, type, record, extra);
		const parsed = wireValue(type, record);
		if (parsed === null) return false;
		const value = parsed.value;
		const params = value && typeof value === "object" && Array.isArray(value.params) ? value.params : [];
		let all = true;
		for (const param of params) {
			if (param?.key !== SVC_IPV4HINT && param?.key !== SVC_IPV6HINT) continue;
			const hintType = param.key === SVC_IPV4HINT ? TYPE.A : TYPE.AAAA;
			for (const address of Array.isArray(param.value) ? param.value : []) {
				if (!add(owner, hintType, address, { carrier: type, ...extra })) all = false;
			}
		}
		return all;
	};
	for (const variant of Object.values(variants ?? {})) {
		for (const [owner, node] of Object.entries(variant?.nodes ?? {})) {
			for (const [typeText, rrset] of Object.entries(node?.rrsets ?? {})) {
				const type = Number(typeText);
				if (type !== TYPE.A && type !== TYPE.AAAA && type !== TYPE.SVCB && type !== TYPE.HTTPS) continue;
				const sources = variant.sources?.get(rrset);
				for (const [i, record] of (rrset?.records ?? []).entries()) {
					const source = sources?.[i] ?? rrset.source ?? "manual";
					if (!read(owner, type, record, source)) onUnreadable(source);
				}
			}
		}
		for (const { owner, type, rows, outside } of variant?.closed ?? []) {
			for (const row of rows) {
				// A row in a group of no readable type, or outside the zone, may have any type of its own.
				const of = outside ? row?.type : type;
				const source = row?.source ?? "manual";
				if (!Number.isInteger(of) || of < 0 || of > 0xffff) {
					onUnreadable(source);
					continue;
				}
				if (of !== TYPE.A && of !== TYPE.AAAA && of !== TYPE.SVCB && of !== TYPE.HTTPS) continue;
				const records = Array.isArray(row.records) ? row.records : [];
				if (records.length === 0) onUnreadable(source);
				for (const record of records) if (!read(owner, of, record, source, outside === true)) onUnreadable(source);
			}
		}
	}
	return out;
}

/** A stable description of one address record for the summary's de-duplication. */
function describe(record) {
	return typeof record === "string" ? record : JSON.stringify(record);
}

/**
 * The address's presentation text, for the visibility report's detail: a stored string IS the canonical
 * presentation form of the address (A/AAAA rdata formats as the bare address), and a parsed value carries it.
 * @param {unknown} record
 * @returns {string}
 */
function addressText(record) {
	if (record && typeof record === "object" && typeof record.address === "string") return record.address;
	return String(record);
}
