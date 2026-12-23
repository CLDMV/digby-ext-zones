/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/job-body.test.vitest.mjs
 *	@Date: 2026-12-23T00:00:00-08:00 (1798012800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T00:00:00-08:00 (1798012800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The body of the 250 ms job (CLDMV/digby#13, section 4.7, step 5): the holds expire first, then the tick, then the push, and the
 * job answers the tick's own promise.
 */

import "../helpers/real-wire.mjs";

import { describe, expect, it } from "vitest";
import { changedJob } from "../../src/api/zones/zones.mjs";

describe("the 250 ms job's body (section 4.7, step 5)", () => {
	it("expires the holds first, then runs the tick, then the push, and answers the tick's own promise", async () => {
		const order = [];
		const pass = Promise.resolve("the pass");
		const answer = changedJob({
			holds: { expire: () => order.push("expire") },
			tick: { tick: () => (order.push("tick"), pass) },
			push: { run: () => order.push("push") }
		});
		expect(answer).toBe(pass);
		expect(order).toEqual(["expire", "tick", "push"]);
	});
});
