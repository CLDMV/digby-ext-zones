/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/api/zones/aside/state.mjs
 *	@Date: 2026-12-24T00:00:00-08:00 (1798099200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-24T00:00:00-08:00 (1798099200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/*
 * Slothlet leaf: zones.aside.state() — what the page about set-aside records shows (CLDMV/digby#77), as the live state
 * `zone-aside`: always one object. Every stored text and every message is made safe to show here, on the server.
 */

import { asideAll, safeText, typeName } from "../../../lib/aside-state.mjs";
import { TYPE } from "../../../lib/codec.mjs";
import { foldKey } from "../../../lib/compiler.mjs";
import { ZoneErrorCode } from "../../../lib/errors.mjs";

/** The most code points of one stored value or message on the page. */
const SHOWN = 2000;

/** A stored value or message, safe to show. */
const text = (value) => safeText(value, SHOWN);

/** One kept row as the page gets it. */
function shownRow(row) {
	return {
		id: text(row.id),
		zone: text(row.zone),
		disabled: row.disabled,
		held: row.held,
		// In no zone (CLDMV/digby#120): `zone` is then the stored value that can't be read, and a zone has no owner or type.
		...(row.lost ? { lost: row.lost } : {}),
		...(row.state ? { state: row.state, under: row.under === null ? null : text(row.under), differs: row.differs } : {}),
		owner: row.lost === "zone" ? "" : text(row.owner),
		type: row.lost === "zone" ? "" : typeName(row.type, SHOWN),
		view: row.view === null ? null : text(row.view),
		source: row.source === null ? "manual" : text(row.source),
		code: row.code,
		field: row.field === null ? null : text(row.field),
		message: text(row.message),
		where: row.where.map(text),
		// An NS at the zone's own name. A row whose name can't be read is `BAD_OWNER`, so `foldKey` reads the others.
		apex: !row.lost && row.type === TYPE.NS && row.code !== ZoneErrorCode.BAD_OWNER && foldKey(row.owner) === foldKey(row.zone)
	};
}

/**
 * @returns {Promise<{ id: "aside", ready: boolean, failing: boolean, unchecked: string[], held: string[], rows: object[] }>}
 *   `unchecked` holds the names of the zones the last pass could not check, `held` those of the zones that devices
 *   outside get an error for because of a set-aside record
 */
export default async function state() {
	const { ready, failing, unchecked, held, rows } = asideAll();
	return { id: "aside", ready, failing, unchecked: unchecked.map(text), held: held.map(text), rows: rows.map(shownRow) };
}
