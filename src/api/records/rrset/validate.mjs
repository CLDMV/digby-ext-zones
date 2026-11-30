/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /src/api/records/rrset/validate.mjs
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
 * The `rrset` record type's validate leaf — the framework's record apply calls it with the mutation, the record as it
 * stands and who writes (`by = { caller, module }`), inside the write's action. It composes to `self.records.rrset.validate`
 * and delegates to the lib rules (`src/lib/records.mjs`), reading the store through `self.host.records.query` (this
 * package's own partition — the identity-scoped read the tree grants its declaring extension).
 *
 * A refusal is an ANSWER (lib/records.mjs's {@link toAnswer}): a plain Error inside a record write is a code fault the
 * journal parks, and a validation "no" must go back to the caller.
 */

import { self } from "@cldmv/rummage/runtime";
import { foldKey } from "../../../lib/compiler.mjs";
import { toAnswer, validateRrsetWrite } from "../../../lib/records.mjs";

/**
 * @param {object} mutation - the record mutation (`{ op, fields, ... }`)
 * @param {object|null} current - the record as it stands (flattened), null on a create
 * @param {{ caller: object|null, module: string|null }} by - who writes
 * @returns {Promise<{ fields: object }|undefined>} the normalized fields to write, `undefined` for a delete
 */
export async function validate(mutation, current, by) {
	const zoneRows = await self.host.records.query("zone");
	const rrsetRows = await self.host.records.query("rrset");
	const zoneOf = (zoneName) => zoneRows.find((z) => foldKey(z.name) === foldKey(zoneName)) ?? null;
	const rrsetsOf = (zoneName) => rrsetRows.filter((r) => foldKey(r.zone) === foldKey(zoneName));
	try {
		return validateRrsetWrite(mutation, current, by, { zoneOf, rrsetsOf });
	} catch (err) {
		throw toAnswer(err);
	}
}
