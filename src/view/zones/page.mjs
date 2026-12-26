/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/view/zones/page.mjs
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

/**
 * @fileoverview What the page about set-aside records says (CLDMV/digby#77): which text stands on top, which lines
 * stand under it, what each card holds and in which order. No DOM here; `t` translates a key under `zones.aside`.
 *
 * `state` is the live state `zone-aside` as the device holds it: `undefined` before anything has answered, `null`
 * when the list isn't known. `link` says whether that copy is marked stale and whether the device is offline.
 */

/** The rule codes that have a sentence of their own. */
const REASONS = new Set([
	"BAD_TTL",
	"BAD_RECORD",
	"BAD_OWNER",
	"BAD_ZONE",
	"BAD_WILDCARD",
	"BAD_VIEW",
	"BAD_SOURCE",
	"CNAME_AT_APEX",
	"CNAME_COEXISTENCE",
	"CNAME_MULTIPLE"
]);

/** The most zones a line names. */
const NAMED = 3;

/** Is something not answered because of this record now? */
function hasEffect(row) {
	return row.where.length > 0 && !row.disabled;
}

/**
 * The text on top: the first that fits.
 * @returns {{ key: string, params?: object, tone: string }}
 */
export function headline(state, { stale, offline }) {
	if (state === undefined) return { key: "loading", tone: "neutral" };
	if (state === null) return { key: "unread", tone: "warn" };
	if (!state.ready) return state.failing ? { key: "notready.failing", tone: "warn" } : { key: "notready.checking", tone: "neutral" };
	if (state.rows.length === 0) {
		// "No record is set aside" is only said when nothing leaves room for one.
		const sure = state.unchecked.length === 0 && !state.failing && !stale && !offline;
		return { key: sure ? "none.sure" : "none.known", tone: "neutral" };
	}
	// A whole zone goes before anything a single record does: one that isn't served, then one that takes no changes (CLDMV/digby#120).
	for (const [which, key] of [
		["out", "zones"],
		["kept", "kept"]
	]) {
		const zones = state.rows.filter((row) => row.state === which).length;
		if (zones > 0) return { key, params: { count: zones }, tone: "warn" };
	}
	const records = state.rows.filter((row) => row.lost !== "zone");
	if (records.length === 0) return { key: "spare", params: { count: state.rows.length }, tone: "warn" };
	const count = records.filter(hasEffect).length;
	if (count > 0) return { key: "some.broken", params: { count }, tone: "warn" };
	// A zone held for devices outside, or a record whose zone can't be read: something is missing, though no name is closed.
	if (state.held.length > 0 || records.some((row) => row.lost)) return { key: "some.held", params: { count: records.length }, tone: "warn" };
	return { key: "some.quiet", params: { count: records.length }, tone: "neutral" };
}

/** A line that names zones. */
function zonesLine(key, names, t) {
	// A zone's name ends in a dot, which in a sentence reads as its end.
	let named = names
		.slice(0, NAMED)
		.map((name) => (name.length > 1 ? name.replace(/\.$/, "") : name))
		.join(", ");
	if (names.length > NAMED) named = t("rest", { names: named, rest: names.length - NAMED });
	return { key, params: { count: names.length, names: named }, tone: "warn" };
}

/**
 * The lines under the text on top; `null` where there is nothing to say.
 * @returns {{ stale: object|null, held: object|null, failing: object|null, unchecked: object|null }}
 */
export function also(state, { stale, offline }, t) {
	const ready = Boolean(state?.ready);
	let old = null;
	if (state && stale && offline) old = { key: "stale.offline", tone: "warn" };
	else if (ready && stale) old = { key: "stale.online", tone: "neutral" };
	return {
		stale: old,
		held: ready && state.held.length > 0 ? zonesLine("held", state.held, t) : null,
		failing: ready && state.failing ? { key: "failing", tone: "warn" } : null,
		unchecked: ready && state.unchecked.length > 0 ? zonesLine("unchecked", state.unchecked, t) : null
	};
}

/** The sentence that says what is wrong with the record. */
function reason(row, t) {
	// A wildcard that hands a name to other name servers is told apart by the field the rule names.
	if (row.code === "BAD_WILDCARD" && row.field === "type") return t("reason.BAD_WILDCARD_NS");
	return REASONS.has(row.code) ? t(`reason.${row.code}`) : t("reason.other", { code: row.code });
}

/** What happens to the name, as far as the record's row says. */
function notes(row, t) {
	const said = [];
	// A record whose name can't be used, and a stored SOA (the zone's own stands beside it), take no other's place. In a
	// zone held for devices outside such a record may be the reason, so "nothing else" isn't said there.
	const alone = row.code === "BAD_OWNER" || row.type === "SOA";
	if (row.where.length === 0 && !(alone && row.held)) said.push(t(alone ? "note.nothing" : "note.instead"));
	if (row.disabled) said.push(t("note.off"));
	if (hasEffect(row) && row.type === "CNAME") said.push(t("note.cname"));
	if (hasEffect(row) && row.type === "NS" && !row.apex) said.push(t("note.ns"));
	return said.join(" ");
}

/**
 * One record's card: its title and its fields. Stored values are only ever the values of fields.
 * @returns {{ title: string, items: Array<{ label: string, value: string, wide?: boolean }> }}
 */
export function card(row, t) {
	if (row.lost === "zone") {
		const note = row.state === "kept" && row.disabled ? "off" : row.state === "spare" && row.differs ? "elsewhere" : row.state;
		return {
			title: t(row.differs ? "reason.lost.differs" : "reason.lost.zone"),
			items: [
				...(row.under ? [{ label: t("field.name"), value: row.under, wide: true }] : []),
				{ label: t("field.zone"), value: row.zone, wide: true },
				{ label: t("field.note"), value: t(`note.lost.${note}`), wide: true },
				{ label: t("field.details"), value: row.message, wide: true }
			]
		};
	}
	const items = [
		{ label: t("field.name"), value: row.owner, wide: true },
		{ label: t("field.type"), value: row.type },
		{ label: t("field.zone"), value: row.zone },
		{ label: t("field.for"), value: row.view === null ? t("value.all") : t("value.only", { view: row.view }) }
	];
	if (row.source !== "manual") items.push({ label: t("field.added"), value: t("value.added", { source: row.source }) });
	const note = row.lost ? t(`note.lost.${row.lost}`) : notes(row, t);
	if (note) items.push({ label: t("field.note"), value: note, wide: true });
	items.push({ label: t("field.details"), value: row.message, wide: true });
	return { title: row.lost ? t(`reason.lost.${row.lost}`) : reason(row, t), items };
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The rows in the page's order: by zone, then name, type and id. */
export function sorted(rows) {
	return [...rows].sort((a, b) => compare(a.zone, b.zone) || compare(a.owner, b.owner) || compare(a.type, b.type) || compare(a.id, b.id));
}
