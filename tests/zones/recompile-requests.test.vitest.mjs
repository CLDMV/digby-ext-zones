/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/recompile-requests.test.vitest.mjs
 *	@Date: 2026-12-23T12:00:00-08:00 (1798056000)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T12:00:00-08:00 (1798056000)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The requests for a full pass (src/lib/requests.mjs, CLDMV/digby#85, #73, #92), and the job body that serves them.
 * The library is loaded in each row, so that a tree without it fails row by row. A request that would never settle is seen as
 * "waiting" after a turn of the event loop, never by a timeout.
 */

import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { changedJob, compileTick } from "../../src/api/zones/zones.mjs";

const LIB = new URL("../../src/lib/requests.mjs", import.meta.url).href;
const load = () => import(/* @vite-ignore */ LIB);
const turn = () => new Promise((resolve) => setImmediate(resolve));
/** What the request is now: its answer, its refusal, or still "waiting". */
const now = (request) =>
	Promise.race([
		request.then(
			(value) => ({ value }),
			(error) => ({ code: error.code, error })
		),
		turn().then(turn).then(() => "waiting")
	]);
/** A start whose run is still going: the row calls `run` itself, as the job would. */
const busy = () => new Promise(() => {});

async function requestsOver(results = [["one"], ["two"], ["three"]]) {
	const { createRequests } = await load();
	const passes = [];
	const requests = createRequests({
		pass: () => {
			const pass = { ...Promise.withResolvers(), results: results[passes.length] };
			passes.push(pass);
			return pass.promise;
		}
	});
	return { requests, passes };
}

describe("the requests for a full pass", () => {
	it("row 15: two waiting requests share one pass and one answer", async () => {
		const { requests, passes } = await requestsOver();
		const first = requests.ask(busy);
		const second = requests.ask(busy);
		expect(requests.waiting()).toBe(true);
		void requests.run();
		expect(passes.length, "R15: one pass").toBe(1);
		passes[0].resolve(passes[0].results);
		expect(await first).toBe(passes[0].results);
		expect(await second).toBe(passes[0].results);
		expect(requests.waiting()).toBe(false);
	});

	it("row 16: a request made during a pass gets a later one", async () => {
		const { requests, passes } = await requestsOver();
		const first = requests.ask(busy);
		void requests.run();
		const second = requests.ask(busy);
		passes[0].resolve(passes[0].results);
		expect(await first).toEqual(["one"]);
		expect(await now(second), "R16: the later request still waits").toBe("waiting");
		void requests.run();
		passes[1].resolve(passes[1].results);
		expect(await second).toEqual(["two"]);
	});

	it("row 17: a rejected pass rejects the request, and the job's answer does not fail", async () => {
		const { requests, passes } = await requestsOver();
		const request = requests.ask(busy);
		const seen = now(request.then((value) => value));
		const job = requests.run();
		const ran = job.then(
			(value) => value.map((r) => r.status),
			(error) => error.message
		);
		passes[0].reject(new Error("the store is down"));
		expect(await ran, "R17: the job does not fail").toEqual(["rejected"]);
		await seen;
		await expect(request).rejects.toThrow("the store is down");
	});

	it("row 18: stop() refuses the waiting requests NOT_READY", async () => {
		const { requests } = await requestsOver();
		const request = requests.ask(busy);
		requests.stop();
		expect((await now(request)).code ?? "waiting", "R18: refused").toBe("NOT_READY");
		expect(requests.waiting()).toBe(false);
	});

	it("row 19: ask() after stop() is refused NOT_READY and starts nothing", async () => {
		const { requests } = await requestsOver();
		requests.stop();
		let starts = 0;
		const request = requests.ask(() => {
			starts++;
			return busy();
		});
		expect((await now(request)).code ?? "waiting", "R19: refused").toBe("NOT_READY");
		expect(starts).toBe(0);
	});

	it("row 20: a run that ends without taking the request is started again", async () => {
		const { requests, passes } = await requestsOver();
		let starts = 0;
		const request = requests.ask(() => {
			starts++;
			// The first run ends with the request still waiting; the second takes it.
			if (starts === 1) return Promise.resolve();
			void requests.run();
			return busy();
		});
		await turn();
		passes[0]?.resolve(passes[0].results);
		expect((await now(request)).value, "R20: the request is answered").toEqual(["one"]);
		expect(starts).toBe(2);
	});

	it("row 25: runs that never take the request are started three times, then the job's own timer takes it", async () => {
		const { requests, passes } = await requestsOver();
		let starts = 0;
		const request = requests.ask(() => {
			starts++;
			return turn();
		});
		for (let i = 0; i < 10; i++) await turn();
		const seen = { starts, waiting: requests.waiting() };
		// The timer's run. It comes before the checks, so that nothing is left starting runs when one of them fails.
		void requests.run();
		passes[0].resolve(passes[0].results);
		expect(await request).toEqual(["one"]);
		expect(seen, "R25: three starts, and the request still waits").toEqual({ starts: 3, waiting: true });
	});

	it("row 21: a start that is rejected is answered NOT_READY with its cause, and the request no longer waits", async () => {
		const { requests } = await requestsOver();
		const cause = new Error("no job by that name");
		const out = await now(requests.ask(() => Promise.reject(cause)));
		expect(out.code).toBe("NOT_READY");
		expect(out.error.cause).toBe(cause);
		expect(requests.waiting(), "R21: the request is taken back").toBe(false);
		const thrown = await now(
			requests.ask(() => {
				throw cause;
			})
		);
		expect(thrown.code).toBe("NOT_READY");
	});

	it("row 22: a requested pass leaves the tick's lists and back-off alone", async () => {
		const { requests, passes } = await requestsOver();
		let clock = 1_000_000;
		let fail = true;
		const calls = [];
		const tick = compileTick({
			run: (zones) => {
				calls.push(zones ?? "every zone");
				return fail ? Promise.reject(new Error("the store is down")) : Promise.resolve([]);
			},
			readRow: async () => null,
			now: () => clock,
			log: () => {}
		});
		await tick.tick(); // fails: everything stays dirty, and the back-off holds the retry off
		fail = false;
		tick.due("due.example.com.");
		calls.length = 0;
		const request = requests.ask(busy);
		void changedJob({ holds: { expire() {} }, tick, push: { run() {} }, requests, writing: () => false });
		passes[0]?.resolve(passes[0].results);
		expect((await now(request)).value).toEqual(["one"]);
		expect(tick.isDirty(), "R22: the list stays").toBe(true);
		await tick.tick();
		expect(calls).toEqual([["due.example.com."]]);
		clock += 5000;
		await tick.tick();
		expect(calls.at(-1)).toBe("every zone");
	});
});
