/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/removed-views.test.vitest.mjs
 *	@Date: 2026-12-23T16:09:03-08:00 (1798070943)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T16:09:03-08:00 (1798070943)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The refusal of a save that names a removed view (CLDMV/digby#76), at the unit layer: the helper's
 * choice of the names a write adds, its refusal and message, and the two validate leaves over a stubbed `self` whose
 * `views.removed` the rows steer. The composed rows with a real removal are in digby-ext-views' tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ find: async () => [], views: undefined }));
vi.mock("@cldmv/rummage/runtime", () => ({
	self: {
		host: { records: { find: (...args) => state.find(...args) } },
		get views() {
			return state.views;
		}
	}
}));

import "../setup-wire.mjs";

import { validate as validateRrset } from "../../src/api/records/rrset/validate.mjs";
import { validate as validateZone } from "../../src/api/records/zone/validate.mjs";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { setHolds } from "../../src/lib/holds.mjs";
import { refuseRemovedViews, viewsAddedByRecord, viewsAddedByZone } from "../../src/lib/removed-views.mjs";
import { SELF_MODULE } from "../../src/lib/records.mjs";
import { fakeWire } from "../helpers/fake-wire.mjs";

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const BY = { caller: null, module: SELF_MODULE };
const zoneRow = (over = {}) => ({ id: "z1", rowVersion: 3, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, serial: 2026112501, ...over });
const rrsetRow = (over = {}) => ({ id: "r1", rowVersion: 1, zone: "example.", name: "gw.example.", type: TYPE.A, view: null, ttl: null, records: [{ address: "10.0.10.1" }], comment: null, source: "manual", ...over });
const message = (names) => `${names} Choose another view and save again.`;

/** A `views.removed` that answers `gone` for the names asked and records what it was asked. */
const leaf = (gone) => vi.fn(async (names) => names.filter((name) => gone.includes(name)));

beforeEach(() => {
	state.find = async (type) => (type === "zone" ? [zoneRow()] : []);
	state.views = undefined;
	setWire(fakeWire);
});
afterEach(() => setHolds(null));

describe("the names a write adds", () => {
	it("a record adds its view when it is new or differs from the stored one", () => {
		expect(viewsAddedByRecord({ view: "lan" }, null)).toEqual([{ field: "view", names: ["lan"] }]);
		expect(viewsAddedByRecord({ view: "lan" }, { view: "office" })).toEqual([{ field: "view", names: ["lan"] }]);
		expect(viewsAddedByRecord({ view: "lan" }, { view: null })).toEqual([{ field: "view", names: ["lan"] }]);
	});

	it("a record that keeps its view, has none, or is deleted adds nothing", () => {
		expect(viewsAddedByRecord({ view: "lan" }, { view: "lan" })).toEqual([]);
		expect(viewsAddedByRecord({ view: null }, { view: "lan" })).toEqual([]);
		expect(viewsAddedByRecord({ ttl: 60 }, { view: "lan" })).toEqual([]);
		expect(viewsAddedByRecord(undefined, { view: "lan" })).toEqual([]);
	});

	it("a zone adds the entries its stored list does not have, `*` excepted, under the list's own field", () => {
		expect(viewsAddedByZone({ forward: { to: ["10.0.10.53"], views: ["lan", "*", "office"] } }, { forward: { views: ["lan"] } })).toEqual([{ field: "forward.views", names: ["office"] }]);
		expect(viewsAddedByZone({ secondary: { primaries: ["10.0.10.53"], views: ["lan"] } }, null)).toEqual([{ field: "secondary.views", names: ["lan"] }]);
		expect(viewsAddedByZone({ forward: { views: ["lan"] } }, { forward: { views: ["lan"] } })).toEqual([]);
		expect(viewsAddedByZone({ forward: { views: ["*"] } }, null)).toEqual([]);
		expect(viewsAddedByZone({ forward: { views: [] } }, null)).toEqual([]);
		expect(viewsAddedByZone({ defaultTtl: 60 }, { forward: { views: ["lan"] } })).toEqual([]);
		expect(viewsAddedByZone(undefined, { forward: { views: ["lan"] } })).toEqual([]);
	});
});

describe("refuseRemovedViews", () => {
	it("an answer that is not a list fails the save, it is not taken as nothing removed", async () => {
		await expect(refuseRemovedViews(async () => undefined, [{ field: "view", names: ["lan"] }])).rejects.toBeInstanceOf(TypeError);
	});

	it("with no leaf (views not composed) or nothing added, it asks nothing and passes", async () => {
		await expect(refuseRemovedViews(undefined, [{ field: "view", names: ["lan"] }])).resolves.toBeUndefined();
		const asked = leaf(["lan"]);
		await expect(refuseRemovedViews(asked, [])).resolves.toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
	});

	it("passes when none of the names has been removed", async () => {
		const asked = leaf([]);
		await expect(refuseRemovedViews(asked, [{ field: "view", names: ["lan"] }])).resolves.toBeUndefined();
		expect(asked).toHaveBeenCalledWith(["lan"]);
	});

	it("refuses with VIEW_REMOVED on the field, the names as they are stored", async () => {
		await expect(refuseRemovedViews(leaf(["Lan"]), [{ field: "view", names: ["Lan"] }])).rejects.toMatchObject({
			code: "VIEW_REMOVED",
			field: "view",
			message: 'The view "Lan" no longer exists. Choose another view and save again.'
		});
	});

	it("names two and three removed views in one sentence", async () => {
		await expect(refuseRemovedViews(leaf(["lan", "office"]), [{ field: "forward.views", names: ["lan", "office"] }])).rejects.toMatchObject({
			field: "forward.views",
			message: message('The views "lan" and "office" no longer exist.')
		});
		await expect(refuseRemovedViews(leaf(["a", "b", "c"]), [{ field: "secondary.views", names: ["a", "b", "c"] }])).rejects.toMatchObject({
			message: message('The views "a", "b" and "c" no longer exist.')
		});
	});

	it("names only the removed ones, and asks once for every name added", async () => {
		const asked = leaf(["gone"]);
		await expect(
			refuseRemovedViews(asked, [
				{ field: "forward.views", names: ["live", "gone"] },
				{ field: "secondary.views", names: ["live"] }
			])
		).rejects.toMatchObject({ field: "forward.views", message: message('The view "gone" no longer exists.') });
		expect(asked).toHaveBeenCalledTimes(1);
		expect(asked).toHaveBeenCalledWith(["live", "gone"]);
	});

	it("a leaf that fails fails the save with its own error — never taken as \"not removed\"", async () => {
		const broken = new TypeError("the removed leaf is broken");
		await expect(refuseRemovedViews(async () => Promise.reject(broken), [{ field: "view", names: ["lan"] }])).rejects.toBe(broken);
		const thrown = new Error("thrown where it is called");
		await expect(
			refuseRemovedViews(() => {
				throw thrown;
			}, [{ field: "view", names: ["lan"] }])
		).rejects.toBe(thrown);
	});
});

describe("the rrset leaf", () => {
	const create = (view) => ({ op: "create", id: "r2", fields: { zone: "example.", name: "www.example.", type: TYPE.A, view, records: [{ address: "10.0.10.2" }] } });

	it("refuses a record that adds a removed view, and asks views for that name", async () => {
		state.views = { removed: leaf(["gone"]) };
		await expect(validateRrset(create("gone"), null, BY)).rejects.toMatchObject({ code: "VIEW_REMOVED", field: "view" });
		expect(state.views.removed).toHaveBeenCalledWith(["gone"]);
	});

	it("accepts a record whose view is live", async () => {
		state.views = { removed: leaf(["gone"]) };
		await expect(validateRrset(create("lan"), null, BY)).resolves.toMatchObject({ fields: { view: "lan" } });
		expect(state.views.removed).toHaveBeenCalledWith(["lan"]);
	});

	it("does not ask about a record that keeps its view, so it can still be edited", async () => {
		state.views = { removed: leaf(["gone"]) };
		state.find = async (type) => (type === "zone" ? [zoneRow()] : type === "rrset" ? [rrsetRow({ view: "gone", name: "www.example." })] : []);
		const current = rrsetRow({ view: "gone", name: "www.example." });
		await expect(validateRrset({ op: "update", id: "r1", fields: { ttl: 60 } }, current, BY)).resolves.toMatchObject({ fields: { ttl: 60 } });
		// A form that sends the whole record names the stored view again: that adds nothing either.
		await expect(validateRrset({ op: "update", id: "r1", fields: { view: "gone", ttl: 120 } }, current, BY)).resolves.toMatchObject({ fields: { view: "gone", ttl: 120 } });
		expect(state.views.removed).not.toHaveBeenCalled();
	});

	it("with views absent the save goes on", async () => {
		await expect(validateRrset(create("gone"), null, BY)).resolves.toMatchObject({ fields: { view: "gone" } });
	});

	it("a failing leaf fails the save", async () => {
		const broken = new TypeError("the removed leaf is broken");
		state.views = { removed: async () => Promise.reject(broken) };
		await expect(validateRrset(create("lan"), null, BY)).rejects.toBe(broken);
	});

	it("asks before the privacy switch: a refused save places no hold, an accepted one does", async () => {
		const holds = { recordWrite: vi.fn(async () => {}), zoneWrite: vi.fn(async () => {}) };
		setHolds(holds);
		state.views = { removed: leaf(["gone"]) };
		await expect(validateRrset(create("gone"), null, BY)).rejects.toMatchObject({ code: "VIEW_REMOVED" });
		expect(holds.recordWrite).not.toHaveBeenCalled();
		await validateRrset(create("lan"), null, BY);
		expect(holds.recordWrite).toHaveBeenCalledTimes(1);
	});
});

describe("the zone leaf", () => {
	const forward = (views) => ({ op: "create", id: "z2", fields: { name: "fwd.example.net.", kind: "forward", forward: { to: ["10.0.10.53:5353"], views } } });
	const stub = (views) => ({ op: "create", id: "z3", fields: { name: "stub.example.net.", kind: "stub", secondary: { primaries: ["10.0.10.53"], views } } });
	beforeEach(() => {
		state.find = async () => [];
	});

	it("refuses a forward zone that adds a removed view, with the list's field", async () => {
		state.views = { removed: leaf(["gone"]) };
		await expect(validateZone(forward(["lan", "gone"]), null, BY)).rejects.toMatchObject({ code: "VIEW_REMOVED", field: "forward.views", message: message('The view "gone" no longer exists.') });
		expect(state.views.removed).toHaveBeenCalledWith(["lan", "gone"]);
	});

	it("refuses a stub zone that adds a removed view, with the list's field", async () => {
		state.views = { removed: leaf(["gone"]) };
		await expect(validateZone(stub(["gone"]), null, BY)).rejects.toMatchObject({ code: "VIEW_REMOVED", field: "secondary.views" });
	});

	it("does not ask about `*`, a list that is empty, or entries the stored list already has", async () => {
		state.views = { removed: leaf(["gone"]) };
		await validateZone(forward(["*"]), null, BY);
		await validateZone(forward([]), null, BY);
		expect(state.views.removed).not.toHaveBeenCalled();
		const current = zoneRow({ name: "fwd.example.net.", kind: "forward", soa: undefined, forward: { to: ["10.0.10.53:5353"], views: ["gone"] } });
		await validateZone({ op: "update", id: "z2", fields: { forward: { to: ["10.0.10.53:5353"], views: ["gone", "lan"] } } }, current, BY);
		expect(state.views.removed).toHaveBeenCalledTimes(1);
		expect(state.views.removed).toHaveBeenCalledWith(["lan"]);
	});

	it("with views absent the save goes on, and a failing leaf fails it", async () => {
		await expect(validateZone(forward(["gone"]), null, BY)).resolves.toMatchObject({ fields: { forward: { views: ["gone"] } } });
		const broken = new TypeError("the removed leaf is broken");
		state.views = { removed: async () => Promise.reject(broken) };
		await expect(validateZone(forward(["lan"]), null, BY)).rejects.toBe(broken);
	});

	it("asks before the privacy switch: a refused save places no hold", async () => {
		const holds = { recordWrite: vi.fn(async () => {}), zoneWrite: vi.fn(async () => {}) };
		setHolds(holds);
		state.views = { removed: leaf(["gone"]) };
		await expect(validateZone(forward(["gone"]), null, BY)).rejects.toMatchObject({ code: "VIEW_REMOVED" });
		expect(holds.zoneWrite).not.toHaveBeenCalled();
		await validateZone(forward(["lan"]), null, BY);
		expect(holds.zoneWrite).toHaveBeenCalledTimes(1);
	});
});
