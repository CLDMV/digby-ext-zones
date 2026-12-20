/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/compose-probe-refused.test.vitest.mjs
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
 * @fileoverview The boot probe's refused-call branch, composed: a host whose wire package NO LONGER PUBLISHES
 * `errors.is` — the leaf still sits on the composed tree, so activate's shape check reads a function off it (property
 * reads are not gated) and setWire's check would pass — but the probe's one real cross-extent CALL is refused by the
 * publication gate (PERMISSION_DENIED, the same refusal compose.test's peer-denial test records), and activate() must
 * fail the mount with the error naming the leaf and the gate's refusal, not boot into a codec whose every wire call
 * would die the same way at decode time. The fixture (tests/helpers/probe-fixture.mjs) gives the stand-in wire the
 * codec's own behavior (false for a plain Error) and leaves it unpublished, so a refusal proves the gate refused the
 * call — the leaf never throws. The stand-in-answer branch is compose-probe-standin's; the wired-and-activated boot
 * is compose.test's. Composed as its own file because composeTestHost refuses a second host in one process (one boot
 * per file; per-file worker isolation makes a second file free).
 */

import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { composeTestHost } from "@cldmv/rummage/testing";
import { removeProbeFixture, writeProbeFixture } from "./helpers/probe-fixture.mjs";

describe("a wire that stops publishing errors.is fails the boot probe (CLDMV/digby#53)", () => {
	it("rejects the boot with the probe-call refusal carrying the gate's refusal inside it", async () => {
		const zonesDir = writeProbeFixture("unpublished");
		try {
			// One boot (a second host in one process is refused): activate's wrapped error reads "the errors.is leaf
			// refused the boot probe call (<the gate's refusal>)" — and the parenthetical is asserted to be the
			// publication gate's own refusal verbatim ("[PERMISSION_DENIED] Access denied: caller 'zones.activate' is
			// not permitted to access 'wire.errors.is'"), so a throw from the leaf itself (or from anything else) cannot
			// pass as this branch.
			const err = await composeTestHost({ ext: pathToFileURL(zonesDir + "/"), store: null, app: "digby" }).then(
				() => null,
				(e) => e
			);
			expect(err, "the boot must reject").toBeInstanceOf(Error);
			expect(err.message).toMatch(
				/the errors\.is leaf refused the boot probe call \(\[PERMISSION_DENIED\] Access denied: caller 'zones\.activate' is not permitted to access 'wire\.errors\.is'\)/
			);
		} finally {
			removeProbeFixture(zonesDir);
		}
	});
});
