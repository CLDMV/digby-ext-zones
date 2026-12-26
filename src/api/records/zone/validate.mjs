/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/records/zone/validate.mjs
 *	@Date: 2026-11-29T20:07:29-08:00 (1796011649)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:46-08:00 (1797808186)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * The `zone` record type's validate leaf — the framework's record apply calls it with the mutation, the record as it
 * stands and who writes (`by = { caller, module }`), inside the write's action. It composes to `self.records.zone.validate`
 * and delegates to the lib rules (`src/lib/records.mjs`), reading the store through `self.host.records.find` (this
 * package's own partition — the identity-scoped read the tree grants its declaring extension).
 *
 * A refusal is an ANSWER (lib/records.mjs's {@link toAnswer}): a plain Error inside a record write is a code fault the
 * journal parks, and a validation "no" must go back to the caller.
 */

import { recordsOfZone } from "../../../lib/state.mjs";
import { self } from "@cldmv/rummage/runtime";
import { previewAside } from "../../../lib/check.mjs";
import { isNameParseFailure } from "../../../lib/codec.mjs";
import { foldKey, zoneByKey, zoneKeyOfRow } from "../../../lib/compiler.mjs";
import { activeHolds } from "../../../lib/holds.mjs";
import { refuseRemovedViews, viewsAddedByZone } from "../../../lib/removed-views.mjs";
import { toAnswer, validateZoneWrite } from "../../../lib/records.mjs";

/**
 * @param {object} mutation - the record mutation (`{ op, fields, ... }`)
 * @param {object|null} current - the record as it stands (flattened), null on a create
 * @param {{ caller: object|null, module: string|null }} by - who writes
 * @returns {Promise<{ fields: object }|undefined>} the normalized fields to write, `undefined` for a delete
 */
export async function validate(mutation, current, by) {
	// The write's zone: the fields' name (a create, or the name a rename attempt names — the no-rename rule refuses
	// it) or the record's. The zone's OWN rrsets are read by the zone's folded name (the r2 review's S5 — the read is
	// the zone's, not the table's); a name that does not parse reads nothing, and the lib rules refuse it with their
	// own answer.
	const name = mutation?.fields?.name ?? (current ? (zoneKeyOfRow(current) ?? current.name) : undefined);
	let zoneOf;
	let rrsetsOf;
	if (typeof name === "string" && name.length > 0) {
		// The name parses first — the ONE failure this leaf swallows: a name the codec refuses (a wire error whose
		// code is a name-parse failure, the `isNameParseFailure` allowlist) reads nothing, and the lib rules refuse
		// the write with their own answer. EVERYTHING ELSE PROPAGATES (fail closed with an explicit allowlist,
		// digby#59 part 3): a ZoneError escaping the seam is this package's own wiring refusal (WIRE_NOT_READY), a
		// TypeError is a broken wire leaf, and a wire error with any other code is not a parse refusal — none of them
		// may run the rules with no store behind them. The reads also sit OUTSIDE every swallow below (the r4
		// review's S-r4-1, the zone leaf's twin): a read that fails — a rejected one, or one that throws where it is
		// made — propagates, and the write fails with it. Running the rules with no store behind them would skip the
		// orphan rule and the zone's preview, and a write the preview never saw must not land.
		let key = null;
		try {
			key = foldKey(name);
		} catch (err) {
			if (!isNameParseFailure(err)) throw err;
			key = null; // an unparseable name: the leaf reads nothing, the lib rules refuse the write
		}
		if (key !== null) {
			const [zoneRows, { readable: rows }] = await Promise.all([self.host.records.find("zone", { key }), recordsOfZone(key, self.host.records)]);
			zoneOf = () => zoneByKey(zoneRows)?.zone ?? null;
			rrsetsOf = () => rows;
		}
	}
	let result;
	try {
		result = validateZoneWrite(mutation, current, by, { zoneOf, rrsetsOf, lookOf: previewAside });
	} catch (err) {
		throw toAnswer(err);
	}
	// A view removed meanwhile (CLDMV/digby#76): a forward or stub zone that adds a view views no longer has to its list is refused, here in the save's
	// own action and before the privacy switch, so a refused save places no hold. Views not composed: no leaf, and the save goes on.
	await refuseRemovedViews(self.views?.removed, viewsAddedByZone(result?.fields, current));
	// THE PRIVACY SWITCH (CLDMV/digby#13, section 4.7): a write the rules accepted that creates the zone or changes what clients outside
	// the LAN may see of it asks the server to stop using the old version, before anything is written. The server's refusal refuses the
	// save, and nothing of the zone is changed. With nothing captured (a unit test of this leaf, no activation yet) it reads nothing more; with zones switched off the object stays and refuses (`stop`).
	const holds = activeHolds();
	if (holds !== null) await holds.zoneWrite({ mutation, current, fields: result?.fields });
	return result;
}
