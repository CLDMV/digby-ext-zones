/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/lib/private.mjs
 *	@Date: 2026-12-01T00:00:00-08:00
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-01T00:00:00-08:00
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The private-address matcher and the address summary (CLDMV/digby#64 §10.4): `privateRanges` is a
 * list of CIDR strings the app pins (the one table lives in the app; zones only reads its own `privateRanges`
 * setting), an A or AAAA record is private when its wire bytes fall inside one of the ranges, and the summary walks
 * a compiled snapshot's variants for every address the zone serves — every A and AAAA, glue included, plus the
 * addresses in SVCB/HTTPS `ipv4hint`/`ipv6hint` — so visibility (§10.5) and the stripped copies (§10.4) judge what
 * every variant actually serves.
 *
 * Addresses are matched as BYTES: each range's address is parsed with the wire codec's own A/AAAA presentation
 * parse (no `node:net`, no second parser), encoded to its wire bytes, and masked at the range's prefix length; a
 * record's bytes are private when the masked prefix equals a range's masked network. An entry that does not parse
 * is skipped with `BAD_PRIVATE_RANGE`; an empty table matches nothing, and `NO_PRIVATE_RANGES` says so.
 */

import { TYPE, encodeRdataBytes, parseRdata } from "./codec.mjs";

/** The most entries a private table uses; past it one `BAD_PRIVATE_RANGE LIMIT` warning names the cap. */
export const PRIVATE_RANGE_LIMIT = 256;

/** The SvcParam keys that carry addresses (RFC 9460 §14.3.2): `ipv4hint` and `ipv6hint`. */
const SVC_IPV4HINT = 4;
const SVC_IPV6HINT = 6;

/**
 * Parse the raw `privateRanges` setting value into the matcher's table, collecting the warnings the pass and the
 * check report (§15.2). Pure over the seam — the one parse everywhere.
 * @param {unknown} value - the setting's raw value (an array of CIDR strings when well-formed)
 * @returns {{ table: Array<{ family: 4|6, network: Uint8Array, mask: Uint8Array, length: number }>, warnings: Array<{ code: string, reason: string, index?: number, message: string }> }}
 */
export function parsePrivateRanges(value) {
	const warnings = [];
	if (!Array.isArray(value)) {
		return {
			table: [],
			warnings: [{ code: "BAD_PRIVATE_RANGE", reason: "NOT_A_LIST", message: "privateRanges is not a list of CIDR strings — treating it as empty" }]
		};
	}
	const table = [];
	const seen = new Set();
	let limited = false;
	for (let i = 0; i < value.length; i++) {
		if (table.length >= PRIVATE_RANGE_LIMIT) {
			limited = true;
			break;
		}
		const entry = parseRangeEntry(value[i]);
		if (!entry.ok) {
			warnings.push({ code: "BAD_PRIVATE_RANGE", reason: "PARSE", index: i, message: `privateRanges[${i}] (${JSON.stringify(value[i])}) is not a CIDR of an address the wire parses — skipped` });
			continue;
		}
		const key = `${entry.family}|${Array.from(entry.network).join(",")}|${entry.length}`;
		if (seen.has(key)) continue; // duplicates collapse
		seen.add(key);
		table.push(entry);
	}
	if (limited) {
		warnings.push({ code: "BAD_PRIVATE_RANGE", reason: "LIMIT", index: PRIVATE_RANGE_LIMIT, message: `privateRanges carries more than ${PRIVATE_RANGE_LIMIT} usable entries — the rest are skipped` });
	}
	if (table.length === 0) {
		warnings.push({ code: "NO_PRIVATE_RANGES", reason: "EMPTY", message: "the private-range table is empty — no address counts as private, and LAN protection rests on views' internal flag alone" });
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
	return { ok: true, family, network, mask, length };
}

/**
 * The wire bytes of one address rdata: a parsed value encodes directly, a stored presentation string is parsed
 * first (the stored form is strings, digby#61). A record the codec cannot parse answers null — the caller decides
 * whether that skips the record (the summary's and the table entry's skip sites) or refuses. The one swallow in
 * this module, pinned in tests/catch-sites.test.vitest.mjs.
 * @param {number} type - the record's type (A or AAAA for the address itself; the SVCB/HTTPS record whose hint is being read)
 * @param {unknown} value - the rdata value or canonical presentation string
 * @returns {Uint8Array|null}
 */
export function recordBytes(type, value) {
	try {
		return encodeRdataBytes(type, typeof value === "string" ? parseRdata(type, value) : value);
		// catch-exempt: the private-range and summary record skip — a table entry or a stored record the codec cannot parse is skipped with a warning, operator and store data the compile must not fault on
	} catch {
		return null;
	}
}

/**
 * Is this A/AAAA rdata value's address inside the table? The record's bytes against each range's masked network —
 * the masked-prefix equality, so a /24 range matches exactly its 256 addresses.
 * @param {Array<{ family: 4|6, network: Uint8Array, mask: Uint8Array, length: number }>} table
 * @param {Uint8Array} bytes - the record's wire bytes (4 for A, 16 for AAAA)
 * @returns {boolean}
 */
export function isPrivate(table, bytes) {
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
 * SVCB/HTTPS `ipv4hint`/`ipv6hint`. Tolerant by design — a stored record the codec cannot parse (only data written
 * outside the validate leaf can put one there; the compile pass classifies it a refusal) is SKIPPED here, never
 * thrown, so the visibility derivation and the stripping decision cannot fault the pass. Each address is reported
 * once per (owner, type, address): the same record serving in several variants is the zone's content counted once.
 * @param {object} variants - the compiled variants (`{ [variant]: { nodes } }`)
 * @returns {Array<{ owner: string, type: number, address: string, bytes: Uint8Array }>}
 */
export function addressRecords(variants) {
	const out = [];
	const seen = new Set();
	for (const variant of Object.values(variants ?? {})) {
		for (const [owner, node] of Object.entries(variant?.nodes ?? {})) {
			for (const [typeText, rrset] of Object.entries(node?.rrsets ?? {})) {
				const type = Number(typeText);
				if (type === TYPE.A || type === TYPE.AAAA) {
					for (const record of rrset?.records ?? []) {
						const key = `${owner}|${type}|${describe(record)}`;
						if (seen.has(key)) continue;
						const bytes = recordBytes(type, record);
						if (bytes === null) continue;
						seen.add(key);
						out.push({ owner, type, address: addressText(record), bytes });
					}
				} else if (type === TYPE.SVCB || type === TYPE.HTTPS) {
					for (const record of rrset?.records ?? []) {
						const params = record && typeof record === "object" && Array.isArray(record.params) ? record.params : [];
						for (const param of params) {
							if (param?.key !== SVC_IPV4HINT && param?.key !== SVC_IPV6HINT) continue;
							const hintType = param.key === SVC_IPV4HINT ? TYPE.A : TYPE.AAAA;
							for (const address of Array.isArray(param.value) ? param.value : []) {
								const key = `${owner}|${hintType}|${describe(address)}`;
								if (seen.has(key)) continue;
								const bytes = recordBytes(hintType, address);
								if (bytes === null) continue;
								seen.add(key);
								out.push({ owner, type: hintType, address: addressText(address), bytes });
							}
						}
					}
				}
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
