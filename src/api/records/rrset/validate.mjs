/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/records/rrset/validate.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:45-08:00 (1797808185)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * The `rrset` record type's validate leaf — the framework's record apply calls it with the mutation, the record as it
 * stands and who writes (`by = { caller, module }`), inside the write's action. It composes to `self.records.rrset.validate`
 * and delegates to the lib rules (`src/lib/records.mjs`), reading the store through `self.host.records.find` (this
 * package's own partition — the identity-scoped read the tree grants its declaring extension).
 *
 * The reads are BY KEY (the r2 review's S5, narrowed by the r3 review's M7): the zone row by its folded unique `key`,
 * the write's owner group by the derived folded `owner` — the write's preview compiles only its owner's rows, so the
 * read fetches only those — and, for a rename (the r4 review's M9), the DEPARTING owner's rows by the record's own
 * owner key as a second keyed read: the group the row is leaving is previewed with the row gone from it, so a removal
 * that exposes a refusal at a name that was fine is refused at the write (a name that is already refused lets the row
 * go, CLDMV/digby#77). A zone or owner name that does not parse reads nothing: the lib
 * rules refuse it with their own answer (the derived key's parse refusal).
 *
 * A refusal is an ANSWER (lib/records.mjs's {@link toAnswer}): a plain Error inside a record write is a code fault
 * the journal parks, and a validation "no" must go back to the caller.
 */

import { recordsOfZone } from "../../../lib/state.mjs";
import { self } from "@cldmv/rummage/runtime";
import { previewAside, previewRefusal } from "../../../lib/check.mjs";
import { isNameParseFailure } from "../../../lib/codec.mjs";
import { foldKey, zoneByKey, readRecordRows, zoneKeyOfRecord } from "../../../lib/compiler.mjs";
import { activeHolds } from "../../../lib/holds.mjs";
import { refuseRemovedViews, viewsAddedByRecord } from "../../../lib/removed-views.mjs";
import { rrsetOwnerOf, toAnswer, validateRrsetWrite } from "../../../lib/records.mjs";

/**
 * @param {object} mutation - the record mutation (`{ op, fields, ... }`)
 * @param {object|null} current - the record as it stands (flattened), null on a create
 * @param {{ caller: object|null, module: string|null }} by - who writes
 * @returns {Promise<{ fields: object }|undefined>} the normalized fields to write, `undefined` for a delete
 */
export async function validate(mutation, current, by) {
	// The rrset's zone and owner: the fields' (a create, or what a rename attempt names) or the record's.
	const zoneName = mutation?.fields?.zone ?? (current ? (zoneKeyOfRecord(current) ?? current.zone) : undefined);
	const ownerName = mutation?.fields?.name ?? current?.name;
	let zoneOf;
	let rrsetsOf;
	let priorRowsOf;
	// What the privacy switch (section 4.7) needs of the reads below: the zone's key and row, the write's owner and the owner it leaves.
	let find = null;
	let zoneKey = null;
	let ownerKey = null;
	let priorKey = null;
	let zoneRow = null;
	let ownerRows = [];
	let priorRows = [];
	// The damaged ones among these rows (CLDMV/digby#120): the rules set them aside as the pass does.
	let unread;
	if (typeof zoneName === "string" && zoneName.length > 0 && typeof ownerName === "string" && ownerName.length > 0) {
		// The write's names parse first — the ONE failure this leaf swallows: a zone or owner name the codec refuses
		// (a wire error whose code is a name-parse failure, the `isNameParseFailure` allowlist) reads nothing, and
		// the lib rules refuse the write with their own answer (the derived key's parse refusal). EVERYTHING ELSE
		// PROPAGATES (fail closed with an explicit allowlist, digby#59 part 3): a ZoneError escaping the seam is this
		// package's own wiring refusal (WIRE_NOT_READY), a TypeError is a broken wire leaf, and a wire error with any
		// other code is not a parse refusal — none of them may run the rules with no store behind them. The reads
		// also sit OUTSIDE every swallow below (the r4 review's S-r4-1): a read that fails — a rejected one, or one
		// that throws where it is made — propagates, and the write fails with it. A plain Error inside a record write
		// is a code fault the journal parks, which is exactly right: running the rules with no store behind them
		// would skip the zone-existence check and both previews, and a write the previews never saw must not land.
		try {
			zoneKey = foldKey(zoneName);
			ownerKey = rrsetOwnerOf({ zone: zoneName, name: ownerName });
		} catch (err) {
			if (!isNameParseFailure(err)) throw err;
			zoneKey = null; // an unparseable name: the leaf reads nothing, the lib rules' derivation refuses the write
		}
		if (zoneKey !== null) {
			// The DEPARTING read (the r4 review's M9): a rename previews the group the row is leaving — the record's
			// own owner key, a different one from the write's. A delete needs no second read: its owner key IS the
			// record's, so the read below already fetches the departing group. The derivation's catch is fail closed
			// like every other (digby#59 part 3, the r2 review's M1): only a wire error whose code is a name-parse
			// failure (the `isNameParseFailure` allowlist) is an unreadable record — no departing read, the lib rules
			// decide with what they have. A TypeError from a broken wire leaf PROPAGATES: swallowing it here would
			// skip the departing preview and let the write through unpreviewed.
			const currentZone = current ? zoneKeyOfRecord(current) : null;
			if (current && mutation?.op !== "delete" && currentZone !== null && typeof current.name === "string") {
				try {
					const key = rrsetOwnerOf({ zone: currentZone, name: current.name });
					if (key !== ownerKey) priorKey = key;
				} catch (err) {
					if (!isNameParseFailure(err)) throw err;
					priorKey = null; // an unreadable record: no departing read, the lib rules decide with what they have
				}
			}
			// The privacy switch reads the whole zone's records, as every reader of one zone does (CLDMV/digby#120).
			const reader = { find: self.host.records.find, get: self.host.records.get, query: self.host.records.query };
			find = async (type, filter) => (type === "rrset" && filter.zone !== undefined ? (await recordsOfZone(filter.zone, reader)).readable : reader.find(type, filter));
			const reads = [find("zone", { key: zoneKey }), find("rrset", { owner: ownerKey })];
			if (priorKey !== null) reads.push(find("rrset", { owner: priorKey }));
			const [zoneRows, ownerRead, priorRead] = await Promise.all(reads);
			zoneRow = zoneByKey(zoneRows)?.zone ?? null;
			zoneOf = () => zoneRow;
			const owned = readRecordRows(ownerRead);
			const prior = readRecordRows(priorRead ?? []);
			ownerRows = owned.readable;
			priorRows = prior.readable;
			unread = new Map([...owned.damaged, ...prior.damaged]);
			// The owner read returns the owner's stored rows; the lib's owner-group filter is a no-op over them (and
			// keeps the preview honest for the unit stores, which hand it the whole zone).
			rrsetsOf = () => ownerRows;
			if (priorKey !== null) priorRowsOf = () => priorRows;
		}
	}
	let result;
	try {
		result = validateRrsetWrite(mutation, current, by, { zoneOf, rrsetsOf, refusalOf: previewRefusal, lookOf: previewAside, unread, ...(priorRowsOf ? { priorRowsOf } : {}) });
	} catch (err) {
		throw toAnswer(err);
	}
	// A view removed meanwhile (CLDMV/digby#76): a record that adds a view views no longer has is refused, here in the save's own action and before the privacy
	// switch, so a refused save places no hold. Views not composed: no leaf, and the save goes on. A leaf that fails fails the save.
	await refuseRemovedViews(self.views?.removed, viewsAddedByRecord(result?.fields, current));
	// THE PRIVACY SWITCH (CLDMV/digby#13, section 4.7): a write the rules accepted that turns an automatic zone private asks the server to stop
	// using the zone's old version for clients outside the LAN, before anything is written. With nothing captured (a unit test of this leaf,
	// no activation yet) or no stored zone to turn, it reads nothing more; with zones switched off the object stays and refuses (`stop`).
	const holds = activeHolds();
	if (holds !== null && zoneRow !== null) {
		await holds.recordWrite({ zone: zoneRow, zoneKey, current, fields: result?.fields, ownerKey, ownerRows, priorKey, priorRows, find });
	}
	return result;
}
