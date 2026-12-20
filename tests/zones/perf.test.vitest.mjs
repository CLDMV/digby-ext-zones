/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/perf.test.vitest.mjs
 *	@Date: 2026-11-29T22:57:09-08:00 (1796021829)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:52-08:00 (1797808192)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The write-path cost gates (the r3 review's M7.7, shaped on the reviewer's r2 perf probe): a per-write
 * validate stays FLAT across zone sizes — the owner-local preview compiles the write's owner group, not the zone, so
 * 5,000 rrsets cost what 100 do (within 2x of the 100-rrset figure, with a 2 ms absolute floor so a sub-millisecond
 * baseline cannot flake the ratio) — and a 1,500-write composed import lands well under 20 s (the r2 store measured
 * 198.5 s for the same import before the fix). The measured medians are logged for the record; the bounds are
 * generous on purpose — this gate catches an O(N) regression, never a fast machine's jitter.
 *
 * The unit half runs against the REAL codec (tests/helpers/real-wire.mjs) like the reviewer's probe; the composed
 * half is the real production boot over the memory store, the same shape compose-records drives.
 */

import "../helpers/real-wire.mjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTestHost } from "@cldmv/rummage/testing";
import { createRequire } from "node:module";
import path from "node:path";
import { validateRrsetWrite, validateZoneWrite, SELF_MODULE } from "../../src/lib/records.mjs";
import { TYPE } from "../../src/lib/codec.mjs";

// The store orchestrator, by directory: production composes it from the app's module list (compose-records' shape).
const req = createRequire(import.meta.url);
const storeDir = path.join(path.dirname(req.resolve("@cldmv/rummage/package.json")), "packages", "rummage-ext-store");

const SOA = { mname: "ns1.example.", rname: "host.example.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const zone = { id: "z1", rowVersion: 3, key: "example.", name: "example.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false, serial: 2026112501 };
// The stored rows carry the canonical presentation strings (digby#61, S3: the perf fixtures move to strings).
const NS = { id: "ns", rowVersion: 1, zone: "example.", name: "example.", type: TYPE.NS, view: null, ttl: null, records: ["ns1.example."], comment: null, source: "manual", owner: "example.|example." };
const host = (i) => ({ id: `h${i}`, rowVersion: 1, zone: "example.", name: `h${i}.example.`, type: TYPE.A, view: null, ttl: null, records: [`192.0.2.${(i % 250) + 2}`], comment: null, source: "manual", owner: `example.|h${i}.example.` });
const machines = { caller: null, module: "@cldmv/digby-ext-machines" };
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

describe("the per-write validate is flat across zone sizes (the r3 review's M7.7)", () => {
	const medians = {};
	for (const n of [100, 1000, 5000]) {
		it(`per-write validate over a zone of ${n} rrsets`, () => {
			const rows = [NS];
			for (let i = 0; i < n; i++) rows.push(host(i));
			const deps = { zoneOf: () => zone, rrsetsOf: () => rows };
			const samples = [];
			for (let k = 0; k < 15; k++) {
				const t0 = process.hrtime.bigint();
				validateRrsetWrite({ op: "create", fields: { zone: "example.", name: `new${k}.example.`, type: TYPE.A, records: ["192.0.2.1"], source: "machines" } }, null, machines, deps);
				samples.push(ms(t0));
			}
			// The pass's own serial write runs no preview at all (the r3 review's M7.4) — measured for the record.
			const zs = [];
			for (let k = 0; k < 5; k++) {
				const t0 = process.hrtime.bigint();
				validateZoneWrite({ op: "update", fields: { serial: 2026112502, fingerprint: "x" } }, zone, { caller: null, module: SELF_MODULE }, { rrsetsOf: () => rows });
				zs.push(ms(t0));
			}
			medians[n] = { rrset: median(samples), serialWrite: median(zs) };
			console.log(`M7 per-write n=${n} rrsetValidate median=${medians[n].rrset.toFixed(2)}ms serialWriteValidate median=${medians[n].serialWrite.toFixed(3)}ms`);
			expect(samples.length).toBe(15);
		}, 600_000);
	}

	it("the 5,000-rrset figure stays within 2x of the 100-rrset figure (a 2 ms floor under a sub-millisecond baseline)", () => {
		const base = medians[100].rrset;
		for (const n of [1000, 5000]) {
			expect(medians[n].rrset, `n=${n}`).toBeLessThanOrEqual(Math.max(2 * base, base + 2));
		}
	});
});

describe("a 1,500-write composed import lands well under 20 s (the r3 review's M7.7)", () => {
	let t;
	const SOA2 = { mname: "ns1.perf.", rname: "host.perf.", serial: 5, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
	beforeAll(async () => {
		t = await composeTestHost({ ext: new URL("../..", import.meta.url), packages: [storeDir], store: "memory", app: "digby" });
		await t.api.zones.record.set({ name: "perf.", kind: "primary", soa: SOA2, defaultTtl: 3600 });
		await t.api.zones.record.set({ zone: "perf.", name: "perf.", type: 2, records: [{ target: "ns1.perf." }] });
	}, 300_000);
	afterAll(() => {
		t?.close();
	});

	it("imports 1,500 rrsets through record.set", async () => {
		const t0 = process.hrtime.bigint();
		for (let i = 0; i < 1500; i++) {
			await t.api.zones.record.set({ zone: "perf.", name: `h${i}.perf.`, type: 1, records: [`192.0.2.${(i % 250) + 2}`] });
		}
		const total = ms(t0);
		console.log(`M7 composed import 1500 writes total=${total.toFixed(0)}ms (${(total / 1500).toFixed(2)}ms/write)`);
		expect(total).toBeLessThan(20_000);
		const got = await t.api.zones.get("perf.");
		expect(got.rrsets.filter((r) => r.type === TYPE.A)).toHaveLength(1500);
	}, 120_000);
});
