/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-probe-standin.test.vitest.mjs
 *	@Date: 2026-11-29T19:32:02-08:00 (1796009522)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:50-08:00 (1797808190)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The boot probe's wrong-answer branch, composed: a host whose wire package publishes `errors.is` and
 * answers WRONG — a stand-in surface that returns true for a plain Error, where the wire codec's own predicate
 * answers false. The probe's one real cross-extent call goes through the publication gate cleanly (the leaf is
 * published), so activate's non-false check is what fires: the boot must be refused with the error naming the answer
 * and what it should have been, not boot with a codec seam holding a surface that is not the wire codec's. The
 * refused-call branch (a wire that stops publishing the leaf) is compose-probe-refused's; the wired-and-activated
 * boot is compose.test's. Composed as its own file because composeTestHost refuses a second host in one process
 * (per-file worker isolation makes a second file free).
 */

import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { composeTestHost } from "@cldmv/rummage/testing";
import { removeProbeFixture, writeProbeFixture } from "./helpers/probe-fixture.mjs";

describe("a wire surface that answers the probe non-false fails the boot (CLDMV/digby#53)", () => {
	it("rejects the boot with the stand-in answer named — true for a plain Error, not false", async () => {
		const zonesDir = writeProbeFixture("standin");
		try {
			// The published stand-in's wrong answer surfaces verbatim in activate's refusal: "the errors.is boot probe
			// answered true for a plain Error, not false" — the surface answered, so the refusal names the answer, not
			// a gate refusal or a shape failure.
			await expect(
				composeTestHost({ ext: pathToFileURL(zonesDir + "/"), store: null, app: "digby" })
			).rejects.toThrow(/the errors\.is boot probe answered true for a plain Error, not false/);
		} finally {
			removeProbeFixture(zonesDir);
		}
	});
});
