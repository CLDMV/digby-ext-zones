/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/recompile-settings-fault.test.vitest.mjs
 *	@Date: 2026-12-22T22:42:22-08:00 (1798008142)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T22:42:22-08:00 (1798008142)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A rejected settings read fails `recompile()` and leaves the stored snapshots as they were
 * (CLDMV/digby#68). Unit layer: the leaf over a stubbed runtime.
 */

import "../setup-wire.mjs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TYPE } from "../../src/lib/codec.mjs";

const state = { settings: async () => [], applied: [] };
const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const zoneRow = { id: "z1", rowVersion: 1, name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false };
const nsRow = { id: "r1", rowVersion: 1, zone: "example.", name: "example.", type: TYPE.NS, view: null, ttl: null, records: [{ ns: "ns1.example." }], comment: null, source: "manual" };

vi.mock("@cldmv/rummage/runtime", () => ({
	self: {
		host: {
			records: {
				query: async (type) => (type === "zone" ? [{ ...zoneRow }] : [{ ...nsRow }]),
				apply: async (mutation) => {
					state.applied.push(mutation);
					return { status: "applied" };
				}
			},
			settings: { get: (...args) => state.settings(...args) }
		}
	}
}));

const { default: recompile } = await import("../../src/api/zones/recompile.mjs");
const { snapshotOf, setSnapshot, clearSnapshots } = await import("../../src/lib/state.mjs");

describe("recompile() with a rejected settings read", () => {
	beforeEach(() => {
		clearSnapshots();
		state.applied.length = 0;
	});

	it("row 3: rejects, writes nothing, and the stored snapshot stays as it was", async () => {
		const stored = Object.freeze({ zone: "example.", marker: "before" });
		setSnapshot("example.", stored);
		state.settings = async () => {
			throw new Error("settings store not ready");
		};
		await expect(recompile()).rejects.toThrow("settings store not ready");
		expect(snapshotOf("example.")).toBe(stored);
		expect(state.applied).toEqual([]);
	});

	it("reads privateRanges through the host settings channel when it resolves", async () => {
		const asked = [];
		state.settings = async (name) => {
			asked.push(name);
			return ["192.0.2.0/24"];
		};
		const out = await recompile();
		expect(asked).toEqual(["privateRanges"]);
		expect(out.find((r) => r.zone === "example.").ok).toBe(true);
	});
});
