/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/manifest.test.vitest.mjs
 *	@Date: 2026-11-28T01:57:56-08:00 (1795859876)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:51-08:00 (1797808191)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import manifest from "../rummage.manifest.mjs";

describe("rummage.manifest.mjs", () => {
	it("declares the extension protocol and the i18n prefix", () => {
		expect(manifest.protocol).toEqual({ version: "1.0" });
		expect(manifest.i18n).toEqual({ prefix: "zones" });
	});

	it("requires the wire extension — the DNS codec lives there (CLDMV/digby#42)", () => {
		expect(manifest.requires).toEqual(["@cldmv/digby-ext-wire", "@cldmv/digby-ext-server"]);
	});

	it("requires only packages the package.json declares — a dropped dependency must fail here, not at a fresh install", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		for (const name of manifest.requires ?? []) {
			expect(pkg.dependencies ?? {}, `manifest requires '${name}', which package.json 'dependencies' does not declare — the link left in node_modules hides it until a fresh install`).toHaveProperty(name);
		}
	});

	it("publishes exactly the four peer-callable leaves — the list the compose suite's peer calls exercise", () => {
		expect(manifest.public).toEqual(["import.parse", "compile", "export.zone", "export.snapshot"]);
	});

	it("opens view.references only to the views extension, slug-relative and not public (CLDMV/digby#15 §11.1)", () => {
		// The entry is relative to the package's OWN mount (the slug): rummage resolves it as
		// mountPathOf(ext) + "." + entry, so "view.references" opens zones.view.references. Nothing is public
		// beside the four leaves above — the grantee is views' alone.
		expect(manifest.callers).toEqual({ "view.references": ["@cldmv/digby-ext-views"], "view.resolve": ["@cldmv/digby-ext-views"] });
	});

	it("declares the zone/rrset record types over the shared records namespace (CLDMV/digby#55)", () => {
		// Both types are unique on their DERIVED folded `key` (the r2 review's S1/M2): the zone's name folded, so
		// `EXAMPLE.` and `example.` are one zone; the rrset's zone|owner|type|view|source, so a manual override stands
		// beside the sourced row it overrides. Scope `org` (PLAN §3).
		expect(manifest.records).toEqual({
			zone: { scope: "org", title: "{name}", unique: ["key"] },
			rrset: { scope: "org", title: "{name}", unique: ["key"] }
		});
	});

	it("subscribes to data:changed — the compile debounce tick hears the records' change announcements", () => {
		expect(manifest.subscribes).toEqual(["data:changed"]);
	});
});
