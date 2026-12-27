/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/extension-texts.test.vitest.mjs
 *	@Date: 2026-12-25T23:06:12-08:00 (1798268772)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-25T23:06:12-08:00 (1798268772)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/* The labels and descriptions of what a person sees on the settings page (CLDMV/digby#107), read from what the package ships. */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadJsonv } from "@cldmv/rummage/jsonv";
import { describe, expect, it } from "vitest";
import { settings } from "../sql/settings.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

describe("the extension's settings texts", () => {
	it("are in a file the package ships", () => {
		const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }));
		expect(pack.files.map((file) => file.path), "the texts are shipped").toContain("i18n/en-us.jsonv");
	});

	it("has a label and a description for what it offers on the settings page", async () => {
		const all = await loadJsonv(new URL("../i18n/en-us.jsonv", import.meta.url));
		for (const name of ["privateRanges"]) {
			for (const field of ["label", "description"]) {
				const key = settings[name][field].i18nKey;
				const text = key.split(".").reduce((node, part) => node?.[part], all);
				expect(text, `a text for ${key}`).toEqual(expect.stringMatching(/\S/));
			}
		}
	});
});
