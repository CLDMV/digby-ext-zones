/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/lib/addresses.mjs
 *	@Date: 2026-12-23T00:00:00-08:00 (1798012800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T00:00:00-08:00 (1798012800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Whether a record write turns an automatic zone private (CLDMV/digby#13, section 4.7). Only a zone with
 * `visibility: "auto"` and `privateAddresses: "local"` can be turned by its records, and in two ways (public here meaning an address
 * that makes the zone visible, `opensZone`): its last public address
 * goes while private ones stay, or the first address it ever gets is private (a zone without addresses is visible,
 * `AUTO_NO_ADDRESSES`).
 *
 * The write's own owners decide first: each owner's addresses before and after the write are worked out through the compiler's
 * own derivation, over all variants, after the override, with the address hints of SVCB and HTTPS. The write turns nothing when
 * no owner had a public address and lost it, or had no address and now has a private one. Otherwise the rest of the zone decides,
 * and one other address is enough: the look takes owners from a list kept per zone (which owners have a public address and
 * which only private ones), reads each by its key and stops at the first that still fits. The list is only a hint, so every "yes"
 * is checked in the store. With no list yet, with nobody left on it that fits, or after 8 candidates that were not what the list
 * said, the zone's records are read once and the zone's visibility with the write applied and without it decides; that read also
 * makes the list anew, so a batch or an import reads the zone once, not once per record.
 */

import { zoneValueOf } from "./records.mjs";
import { visibilityNow } from "./privacy.mjs";
import { opensZone, parsePrivateRanges } from "./private.mjs";
import { foldKey } from "./compiler.mjs";

/** The record types that can change an owner's addresses: A, AAAA, the two with address hints, and the alias that hides them. */
const ADDRESS_TYPES = new Set([1, 28, 64, 65, 5]);
/** How many candidates the list may get wrong in one look before the zone is read in full. */
const MISSES = 8;

/**
 * What the addresses of one owner say, from the compiler's own derivation over the owner's rows.
 * @param {object} probe - the zone value with `auto` and `local`, so the derivation reads the records alone
 * @param {object[]} rows - the owner's rrset rows
 * @param {string[]} ranges - the raw `privateRanges` setting
 * @param {object[]} table - the parsed table
 * @param {{ strict?: boolean }} [how] - `strict` for the name being written (see `visibilityDetail`)
 * @returns {{ state: "none"|"public"|"private", owners: Map<string, boolean> }|null} null when nobody can say. `owners`
 *   are those with a name in the zone: the address of a row without one counts for the state, and is on no list.
 */
function summary(probe, rows, ranges, table, how) {
	const found = visibilityNow(probe, rows, ranges, true, how);
	if (found === null) return null;
	const owners = new Map();
	let state = "none";
	for (const address of found.addresses) {
		const { owner, outside } = address;
		// Public here is what makes a zone visible: a device's address counts as any address.
		const isPublic = opensZone(table, address);
		if (isPublic) state = "public";
		else if (state === "none") state = "private";
		if (!outside) owners.set(owner, owners.get(owner) === true || isPublic);
	}
	return { state, owners };
}

/**
 * The lists and the look of one activation.
 * @param {object} deps
 * @param {(name: string) => Promise<unknown>} deps.readSetting - the captured own-settings read
 * @returns {{ turns(args: object): Promise<boolean>, listOf(zone: string): Map<string, boolean>|null }}
 */
export function createAddresses({ readSetting }) {
	/** zone (folded) → owner key (`<zone>|<owner>`) → whether the owner has a public address. Made by the full read. */
	const lists = new Map();

	/**
	 * The look: another address elsewhere in the zone, taken from the list and checked in the store.
	 * @returns {Promise<boolean>} true when one was found (the write turns nothing), false when the zone has to be read in full
	 */
	async function look({ zoneKey, need, exclude, find, probe, ranges, table }) {
		const list = lists.get(zoneKey);
		if (list === undefined) return false;
		let missed = 0;
		for (const [ownerKey, isPublic] of [...list]) {
			if (exclude.has(ownerKey) || (need === "public" && !isPublic)) continue;
			const read = summary(probe, await find("rrset", { owner: ownerKey }), ranges, table);
			const state = read === null ? "none" : read.state;
			if (state === "public" || (need === "any" && state === "private")) {
				list.set(ownerKey, state === "public");
				return true;
			}
			// The list was wrong about this owner: it has lost its addresses, or only private ones are left.
			if (state === "private") list.set(ownerKey, false);
			else list.delete(ownerKey);
			if (++missed >= MISSES) return false;
		}
		return false;
	}

	/**
	 * The full read: the zone's records once, the list made anew, and the zone's visibility without the write and with it.
	 * @returns {Promise<boolean>} whether the write turns the zone from visible to private, or the answer can't be worked out
	 */
	async function full({ zoneKey, find, probe, ranges, table, applied }) {
		const rows = await find("rrset", { zone: zoneKey });
		const was = summary(probe, rows, ranges, table);
		const list = new Map();
		if (was !== null) for (const [owner, isPublic] of was.owners) list.set(`${zoneKey}|${foldKey(owner)}`, isPublic);
		lists.set(zoneKey, list);
		const now = summary(probe, applied(rows), ranges, table);
		const visibleBefore = was === null || was.state !== "private";
		const privateAfter = now === null || now.state === "private";
		return visibleBefore && privateAfter;
	}

	return {
		/**
		 * Whether a record write turns its zone private.
		 * @param {object} args
		 * @param {object} args.zone - the zone's row
		 * @param {string} args.zoneKey - the zone's folded name
		 * @param {object|null} args.current - the record as it stands, null on a create
		 * @param {object|undefined} args.fields - the write's normalized fields, undefined on a delete
		 * @param {string} args.ownerKey - the write's owner key
		 * @param {object[]} args.ownerRows - the stored rows of that owner (the write's own owner read)
		 * @param {string|null} args.priorKey - the owner the record leaves, on a rename, else null
		 * @param {object[]} args.priorRows - that owner's stored rows
		 * @param {(type: string, filter: object) => Promise<object[]>} args.find - the keyed store read
		 * @returns {Promise<boolean>}
		 */
		async turns({ zone, zoneKey, current, fields, ownerKey, ownerRows, priorKey, priorRows, find }) {
			const value = zoneValueOf(zone);
			if (value.kind === "forward" || value.kind === "stub") return false;
			if (value.visibility !== "auto" || value.privateAddresses !== "local") return false;
			if (![current?.type, fields?.type].some((type) => ADDRESS_TYPES.has(type))) return false;
			const ranges = (await readSetting("privateRanges")) ?? [];
			const table = parsePrivateRanges(ranges).table;
			// The derivation reads the records alone: the zone's own settings are `auto` and `local` already, and it is read as enabled.
			const probe = { ...value, visibility: "auto", privateAddresses: "local", disabled: false };
			const others = (row) => row.id !== current?.id;
			const written = fields === undefined ? [] : [{ ...current, ...fields }];
			const owners = [];
			if (priorKey !== null) owners.push({ key: priorKey, before: priorRows, after: priorRows.filter(others) });
			owners.push({ key: ownerKey, before: ownerRows, after: [...ownerRows.filter(others), ...written] });
			for (const owner of owners) {
				// Strict: a save at the name of a record that is set aside holds every time (CLDMV/digby#77).
				owner.was = summary(probe, owner.before, ranges, table, { strict: true })?.state ?? null;
				owner.now = summary(probe, owner.after, ranges, table, { strict: true })?.state ?? null;
				// An owner that lost its addresses is taken off the list at once, one that kept only private ones is noted as such.
				const list = lists.get(zoneKey);
				if (list !== undefined && owner.now === "none") list.delete(owner.key);
				else if (list !== undefined && owner.now === "private") list.set(owner.key, false);
			}
			// A public address stays in the zone: it is visible after the write, whatever else happened.
			if (owners.some((owner) => owner.now === "public")) return false;
			// What the write leaves can't be worked out: the zone may be private now. The reading that gives nothing away.
			if (owners.some((owner) => owner.was === null || owner.now === null)) return true;
			const lost = owners.filter((owner) => owner.was === "public");
			const gained = owners.filter((owner) => owner.was === "none" && owner.now === "private");
			if (lost.length === 0 && gained.length === 0) return false;
			const exclude = new Set(owners.map((owner) => owner.key));
			const found = await look({ zoneKey, need: lost.length > 0 ? "public" : "any", exclude, find, probe, ranges, table });
			if (found) return false;
			const applied = (rows) => [...rows.filter(others), ...written];
			return full({ zoneKey, find, probe, ranges, table, applied });
		},

		/**
		 * The list of a zone, for tests: owner key → whether the owner has a public address. Null before the full read.
		 * @param {string} zone - folded
		 * @returns {Map<string, boolean>|null}
		 */
		listOf(zone) {
			return lists.get(zone) ?? null;
		}
	};
}
