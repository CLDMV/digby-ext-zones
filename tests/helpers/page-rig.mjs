/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/helpers/page-rig.mjs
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
 * @fileoverview The composed rig of the zones page rows (CLDMV/digby#77, slice 2b): the composed host of the holds rows
 * (the real server, sqlite and transactions) with a renderer on it, a spy on what zones announces, stored records written
 * past the rules, and what a row reads off the page. A wait here ends on the event it waits for; its time limit only
 * bounds a row that is going to fail, and the assertion after it says what was there instead.
 */

import { composeTestRenderer, installTestDom } from "@cldmv/rummage/testing";
import { expect } from "vitest";
import { enqueue } from "../../src/lib/compile-run.mjs";
import { asideStatus } from "../../src/lib/aside-state.mjs";
import { ADMIN, SOA, startHost } from "./holds-host.mjs";

export { ADMIN, SOA };

export const VIEW = "zones.main";
export const COMMAND = "zones.aside.state";
/** The longest a row waits for what it expects. */
const WAIT_MS = 10_000;

export const TEXT = {
	loading: "Loading…",
	unread: "The list can't be read right now.",
	checking: "Digby is still checking the zones.",
	checkFailed: "Digby couldn't check the zones. It keeps trying. The log says why.",
	none: "No record is set aside.",
	noneKnown: "No record is known to be set aside.",
	broken: (count) =>
		count === 1
			? "Digby has set 1 record aside because something in it is wrong. Devices that ask for it get an error until it is repaired."
			: `Digby has set ${count} records aside because something in them is wrong. Devices that ask for them get an error until they are repaired.`,
	quiet: (count) =>
		count === 1
			? "Digby has set 1 record aside. Nothing is missing because of it right now."
			: `Digby has set ${count} records aside. Nothing is missing because of them right now.`,
	held: (count) => (count === 1 ? "Digby has set 1 record aside because something in it is wrong." : `Digby has set ${count} records aside because something in them is wrong.`),
	heldZone: (name) =>
		`Devices outside your network get an error for every name in ${name}, because Digby can't use an address in a record it has set aside there. Devices inside your network are not affected by this. Repair or delete that record.`,
	offline: "No connection to Digby. This is the last known list.",
	unchecked: (name) => `This zone couldn't be checked, so the list may be incomplete: ${name}.`,
	later: "You can't repair or delete a record on this page yet. That comes later."
};

export const NOTE = {
	nothing: "Nothing else is affected by it.",
	instead: "Another record is used instead of this one.",
	off: "This zone is switched off.",
	cname: "No question about this name is answered, except for other records stored there.",
	ns: "Nothing at or below this name is answered."
};

export const REASON = {
	ttl: "The time it may be kept (TTL) is not valid.",
	record: "This record has no value, or its value or type can't be read.",
	owner: "The name of this record can't be read, or it isn't part of this zone.",
	coexistence: "This name is an alias (CNAME) and has other records too. Only one of the two is possible."
};

/** The notices the page shows, in its order. */
export const notices = (page) => [...page.querySelectorAll(".hui-notice")].filter((notice) => !notice.hidden).map((notice) => notice.textContent);

/** The card elements of the list, in its order. */
export const cardElements = (page) => [...page.querySelectorAll('[role="list"] > [role="listitem"]')];

/** One card: its title and its fields by label. */
export const readCard = (element) => ({
	title: element.querySelector(".hui-card__title")?.textContent ?? "",
	fields: Object.fromEntries(
		[...element.querySelectorAll(".hui-field")].map((field) => [field.querySelector(".hui-field__label").textContent, field.querySelector(".hui-field__value").textContent])
	)
});

export const cards = (page) => cardElements(page).map(readCard);

/** Wait until `test()` answers true, looking again after every change of the page; at the latest after `WAIT_MS`. */
function changed(page, test) {
	if (test()) return Promise.resolve();
	return new Promise((resolve) => {
		const observer = new MutationObserver(() => {
			if (test()) done();
		});
		const timer = setTimeout(done, WAIT_MS);
		function done() {
			clearTimeout(timer);
			observer.disconnect();
			resolve();
		}
		observer.observe(page, { subtree: true, childList: true, attributes: true, characterData: true });
	});
}

/** The page comes to show `want` as `read` reads it; `what` names the assertion that fails when it doesn't. */
export async function shows(page, read, want, what) {
	await changed(page, () => JSON.stringify(read(page)) === JSON.stringify(want));
	expect(read(page), what).toEqual(want);
}

/** Wait until `test()` answers true, at the latest after `WAIT_MS`; the caller asserts what it waited for. */
export async function waitFor(test) {
	const deadline = Date.now() + WAIT_MS;
	while (!test() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * Compose the host and a renderer on it.
 * @param {object} [options]
 * @param {object} [options.identity] - who looks at the page
 * @param {boolean} [options.held] - hold the pass queue before the host starts, so the first pass waits for `release`
 */
export async function startRig({ identity = ADMIN, held = false } = {}) {
	await installTestDom({ url: "http://digby.test/" });
	let release = () => {};
	if (held) {
		const gate = Promise.withResolvers();
		void enqueue(() => gate.promise);
		release = gate.resolve;
	}
	const h = await startHost();
	/** What zones announced since the rig started, with the state's version at the call. */
	const calls = [];
	h.t.fault("host.state.changed", {
		when: (args) => {
			// Other packages of the app announce state types of their own.
			if (args[0] === "zone-aside") calls.push({ args: structuredClone(args), version: asideStatus().version });
			return false;
		},
		answer: (value) => value
	});
	const r = await composeTestRenderer(h.t, { identity, session: "x" });
	const pages = [];

	const rig = {
		h,
		r,
		calls,
		release,
		async open() {
			const page = await r.render(VIEW);
			pages.push(page);
			return page;
		},
		close(page) {
			pages.splice(pages.indexOf(page), 1);
			r.unmount(page);
		},
		closeAll() {
			for (const page of pages.splice(0)) r.unmount(page);
		},
		/** A primary zone with its name server, compiled. */
		async zone(name, extra = {}) {
			const made = await h.set({ name, kind: "primary", soa: SOA, defaultTtl: 3600, ...extra });
			await h.set({ zone: name, name, type: 2, records: [{ target: "ns1.example.com." }] });
			return made.record.id;
		},
		/** Save one rrset the ordinary way; answers its id. */
		async save(zone, name, type, records) {
			return (await h.set({ zone, name, type, records })).record.id;
		},
		/** Change a stored rrset past the validate leaf. */
		rewrite(id, patch) {
			const db = h.t.storage.raw;
			const found = db.prepare("SELECT data FROM store__records WHERE record_type = 'rrset' AND id = ?").get(id);
			db.prepare("UPDATE store__records SET data = ? WHERE record_type = 'rrset' AND id = ?").run(JSON.stringify({ ...JSON.parse(found.data), ...patch }), id);
		},
		/** A TXT record of `zone` that is set aside for its TTL, with `patch` on top. */
		async bad(zone, name = `t.${zone}`, patch = {}) {
			const id = await rig.save(zone, name, 16, ['"text"']);
			rig.rewrite(id, { ttl: -1, ...patch });
			return id;
		},
		/** A full pass, to its end. */
		pass: () => h.barrier(),
		/** No zone and no record is stored any more, and a pass has seen it. */
		async wipe() {
			h.reset();
			h.t.storage.raw.prepare("DELETE FROM store__records WHERE record_type IN ('rrset', 'zone')").run();
			await h.barrier();
		},
		/** The state as it is now has been announced, and the announcement's action has ended. */
		async announced() {
			const current = () => calls.at(-1)?.version === asideStatus().version;
			await waitFor(current);
			expect(current(), "the state as it is now was announced").toBe(true);
			await h.t.actions.idle();
		},
		/** The announcements of the list that the host has pushed to its devices. */
		pushed: () =>
			h.t.hostEvents.filter((frame) => frame.event === "event" && frame.payload?.event === "data:changed" && frame.payload.payload?.type === "zone-aside").length,
		async stop() {
			rig.closeAll();
			release();
			await r.dispose();
			await h.t.close();
		}
	};
	return rig;
}
