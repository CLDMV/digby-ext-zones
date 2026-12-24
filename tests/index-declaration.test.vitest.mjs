/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/index-declaration.test.vitest.mjs
 *	@Date: 2026-12-24T01:30:00-08:00 (1798104600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-24T01:30:00-08:00 (1798104600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The record indexes as written (CLDMV/digby#58): every field this package looks a record up by is
 * declared and has an index of its own, and `sql/migrations` holds exactly what rummage's storeIndex prints for the
 * declaration.
 */

import { describe, expect, it } from "vitest";
import { storeIndex } from "@cldmv/rummage/storage";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import manifest from "../rummage.manifest.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const filesUnder = (dir) =>
	readdirSync(dir, { recursive: true })
		.map(String)
		.filter((name) => statSync(path.join(dir, name)).isFile())
		.sort();

describe("the record indexes (CLDMV/digby#58)", () => {
	it("declares and indexes every field a records.find names in src/", () => {
		const src = path.join(root, "src");
		const text = filesUnder(src)
			.filter((name) => name.endsWith(".mjs"))
			.map((name) => readFileSync(path.join(src, name), "utf8"))
			.join("\n");
		const lookups = new Set();
		for (const [, type, filter] of text.matchAll(/\bfind\(\s*"(\w+)"\s*,\s*\{([^{}]*)\}/g)) {
			expect(filter.split(",").length, `find("${type}", {${filter}}) names several fields: it needs an index over them`).toBe(1);
			lookups.add(`${type}.${filter.split(":")[0].trim()}`);
		}
		expect([...lookups].sort()).toEqual(["rrset.key", "rrset.owner", "rrset.zone", "zone.key"]);
		// A lookup whose type is not written out would slip past the list above.
		expect(text).not.toMatch(/records\.find\(\s*[^"\s)]/);
		for (const lookup of lookups) {
			const [type, field] = lookup.split(".");
			expect(manifest.records[type].fields?.[field], lookup).toEqual({ type: "text" });
			expect(manifest.records[type].indexes, lookup).toContainEqual([field]);
		}
	});

	it("ships exactly the statements storeIndex prints for the declared indexes, and nothing else under sql/migrations", () => {
		const migrations = path.join(root, "sql", "migrations");
		expect(filesUnder(migrations)).toEqual([".gitkeep", "20261224000000_record_indexes/migration.sql"]);
		const printed = Object.entries(manifest.records).flatMap(([type, { indexes = [] }]) => indexes.map((fields) => storeIndex("@cldmv/digby-ext-zones", type, fields)));
		expect(printed).toHaveLength(4);
		expect(readFileSync(path.join(migrations, "20261224000000_record_indexes", "migration.sql"), "utf8")).toBe(`${printed.join("\n--> statement-breakpoint\n")}\n`);
	});
});
