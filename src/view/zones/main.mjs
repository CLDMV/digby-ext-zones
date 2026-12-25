/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: src/view/zones/main.mjs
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
 * Renderer leaf, mounted at context.own.main; its `render` is the view factory the root leaf registers. The page shows
 * the records Digby has set aside and why (CLDMV/digby#77): the live state `zone-aside`. It is built once and then
 * updated where it changed. What it says is decided in ./page.mjs.
 */

import { also, card, headline, sorted } from "./page.mjs";

export function render(host, ctx, mount) {
	const { ui, data, net, i18n } = ctx;
	const t = (key, params) => i18n.t(`zones.aside.${key}`, params);
	const title = i18n.t("zones.displayName");

	const root = document.createElement("div");
	root.className = "hui-page zones-aside";
	const top = ui.notice({ tone: "neutral" });
	const under = {
		stale: ui.notice({ tone: "neutral" }),
		held: ui.notice({ tone: "neutral" }),
		failing: ui.notice({ tone: "neutral" }),
		unchecked: ui.notice({ tone: "neutral" })
	};
	const list = document.createElement("div");
	list.className = "zones-aside__list";
	list.setAttribute("role", "list");
	list.setAttribute("aria-label", title);
	const later = document.createElement("p");
	later.className = "zones-aside__later";
	later.textContent = t("later");
	root.append(ui.pageHeader({ title }), top, under.stale, under.held, under.failing, under.unchecked, list, later);
	host.replaceChildren(root);

	/** Notice → the text it was last given: a text is set only when it changes, so it isn't read out again. */
	const said = new Map();
	const say = (notice, line) => {
		notice.setVisible(line !== null);
		if (line === null) return;
		notice.setTone(line.tone);
		const text = t(line.key, line.params);
		if (said.get(notice) === text) return;
		said.set(notice, text);
		notice.setText(text);
	};

	/** Record id → `{ made, element }`: a card is made again only when what it holds changed. */
	const cards = new Map();
	const lay = (rows) => {
		const laid = sorted(rows).map((row) => {
			const model = card(row, t);
			const made = JSON.stringify(model);
			let kept = cards.get(row.id);
			if (kept?.made !== made) {
				const element = ui.card({ title: model.title, body: ui.fieldGrid({ items: model.items }) });
				element.setAttribute("role", "listitem");
				kept?.element.replaceWith(element);
				kept = { made, element };
				cards.set(row.id, kept);
			}
			return [row.id, kept.element];
		});
		const ids = new Set(laid.map(([id]) => id));
		for (const [id, kept] of cards) {
			if (ids.has(id)) continue;
			kept.element.remove();
			cards.delete(id);
		}
		laid.forEach(([, element], index) => {
			if (list.children[index] !== element) list.insertBefore(element, list.children[index] ?? null);
		});
		list.hidden = laid.length === 0;
	};

	/** `undefined` before anything has answered, `null` when the list isn't known. */
	let state;
	const paint = () => {
		const link = { stale: state?.$action?.state === "stale", offline: !net.isOnline() };
		say(top, headline(state, link));
		const lines = also(state, link, t);
		for (const [name, notice] of Object.entries(under)) say(notice, lines[name]);
		lay(state ? state.rows : []);
	};
	/** Every answer, watched or asked for, comes through here. */
	const take = (rows) => {
		state = rows.find((row) => row.id === "aside") ?? null;
		paint();
	};
	let fires = 0;
	/** The page's one read. A later one is rummage's: after a failure, a change or a reconnect it reads a watched state. */
	const ask = () => {
		const before = fires;
		// Settled, not caught: a read that fails leaves the list unknown. An answer the watch has overtaken is dropped.
		return Promise.allSettled([data.query("zone-aside", { scopeId: "" })]).then(([answer]) => {
			if (fires === before) take(answer.status === "fulfilled" ? answer.value : []);
		});
	};

	paint();
	// The watch first, then the read, with nothing between: a read that fails is tried again only for a watched state.
	mount.subscriptions.push(
		data.watch("zone-aside", { scopeId: "" }, (rows) => {
			fires += 1;
			take(rows);
		}),
		net.onChange(() => paint())
	);
	ask();
}
