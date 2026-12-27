/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: tests/zones/dname.test.vitest.mjs
 *	@Date: 2026-12-23T21:41:52-08:00 (1798090912)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T21:41:52-08:00 (1798090912)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A zone takes a DNAME in the generic form only (CLDMV/digby#16, until #70), with a codec that holds it as
 * `{ data }` and with one that types it as `{ target }`. Both are stand-ins over the real wire that differ only for type
 * 39, so the rows say the same whichever codec is installed: the untyped one treats 39 as an unknown type, the typed one
 * as a CNAME's one name with the generic text form.
 */

// The REAL wire, captured before anything else evaluates; each codec below is built over it.
import { wire } from "../helpers/real-wire.mjs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TYPE, setWire } from "../../src/lib/codec.mjs";
import { foldKey } from "../../src/lib/compiler.mjs";
import { ZoneError, ZoneErrorCode } from "../../src/lib/errors.mjs";
import { exportZone } from "../../src/lib/export.mjs";
import { importZoneFile } from "../../src/lib/import.mjs";
import { normalizeValue, rrsetValueOf, validateRrsetWrite, zoneValueOf } from "../../src/lib/records.mjs";

const DNAME = 39;
const UNKNOWN = 65534;
// new.example.com. as the generic form's octets
const GENERIC = "\\# 17 036E6577076578616D706C6503636F6D00";
const OCTETS = Uint8Array.from(Buffer.from("036e6577076578616d706c6503636f6d00", "hex"));

const untyped = () => ({
	parse: (text) => wire.rdata.parse(UNKNOWN, text),
	format: (data) => wire.rdata.format(UNKNOWN, data),
	encode: (data) => wire.rdata.encode(UNKNOWN, data),
	decode: (octets) => wire.rdata.decode(UNKNOWN, octets)
});
const typed = () => {
	const cname = () => wire.constants.type().CNAME;
	return {
		parse: (text) => wire.rdata.decode(cname(), wire.rdata.parse(UNKNOWN, text).data),
		format: (data) => wire.rdata.format(UNKNOWN, { data: wire.rdata.encode(cname(), data) }),
		encode: (data) => wire.rdata.encode(cname(), data),
		decode: (octets) => wire.rdata.decode(cname(), octets)
	};
};

/** The real surface with type 39 handled by `dname`. */
function surface(dname) {
	const rdata = (verb) => (type, ...rest) => (type === DNAME ? dname[verb](...rest) : wire.rdata[verb](type, ...rest));
	return {
		constants: { type: () => wire.constants.type(), class: () => wire.constants.class() },
		errors: { is: (err) => wire.errors.is(err), codes: () => wire.errors.codes() },
		record: {
			parse: (line, options) => {
				const record = wire.record.parse(line, options);
				if (record.type !== DNAME) return record;
				return { ...record, data: dname.decode(wire.rdata.encode(DNAME, record.data)) };
			},
			format: (...args) => wire.record.format(...args)
		},
		domain: {
			parse: (...args) => wire.domain.parse(...args),
			format: (...args) => wire.domain.format(...args),
			canonical: (...args) => wire.domain.canonical(...args),
			key: (...args) => wire.domain.key(...args)
		},
		ttl: { parse: (...args) => wire.ttl.parse(...args) },
		address: { private: (...args) => wire.address.private(...args), inner: (...args) => wire.address.inner(...args) },
		rdata: { parse: rdata("parse"), format: rdata("format"), encode: rdata("encode"), decode: rdata("decode") },
		type: { mnemonic: (...args) => wire.type.mnemonic(...args) },
		class: { mnemonic: (...args) => wire.class.mnemonic(...args) }
	};
}

const FILE =
	[
		"$ORIGIN example.com.",
		"$TTL 3600",
		"@ SOA ns1.example.com. hostmaster.example.com. 1 7200 900 1209600 3600",
		"@ NS ns1.example.com.",
		"ns1 A 10.0.10.1",
		`old DNAME ${GENERIC}`
	].join("\n") + "\n";

function fakeStore() {
	const zones = [];
	const rrsets = [];
	const applyOne = async (m) => {
		const list = m.recordType === "zone" ? zones : rrsets;
		if (m.op === "create") list.push({ id: m.id, rowVersion: 1, ...m.fields });
		else if (m.op === "update") Object.assign(list.find((r) => r.id === m.id), m.fields);
		else list.splice(list.findIndex((r) => r.id === m.id), 1);
		return { status: m.op === "delete" ? "tombstoned" : "applied" };
	};
	return {
		zones,
		rrsets,
		zoneOf: async (name) => zones.find((z) => foldKey(z.name) === foldKey(name)) ?? null,
		rrsetsOf: async (name) => rrsets.filter((r) => foldKey(r.zone) === foldKey(name)),
		apply: async (mutation) => {
			if (mutation.op !== "batch") return applyOne(mutation);
			const results = [];
			for (const item of mutation.items) results.push(await applyOne({ ...item, recordType: mutation.recordType }));
			return { status: "applied", results };
		}
	};
}

const dnameRecords = (store) => store.rrsets.find((r) => r.type === DNAME).records;

const SOA = { mname: "ns1.example.com.", rname: "hostmaster.example.com.", serial: 1, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 };
const zoneRow = { id: "z1", rowVersion: 1, name: "example.com.", kind: "primary", soa: SOA, defaultTtl: 3600, disabled: false };
const row = (type, records) => ({ id: "r1", rowVersion: 1, zone: "example.com.", name: "old.example.com.", type, view: null, ttl: null, records, comment: null, source: "manual" });

const write = (mutation, current) =>
	validateRrsetWrite(mutation, current, { caller: null, module: "@cldmv/digby-ext-zones" }, { zoneOf: () => zoneRow, rrsetsOf: () => (current ? [current] : []) });
const create = (records) => write({ op: "create", fields: { zone: "example.com.", name: "old.example.com.", type: DNAME, records } }, null);

const refusal = (fn) => {
	try {
		fn();
	} catch (err) {
		if (!(err instanceof ZoneError)) throw err;
		return err;
	}
	return { code: "no refusal", message: "" };
};

describe.each([
	["a codec that holds DNAME as { data }", untyped, true],
	["a codec that types DNAME as { target }", typed, false]
])("DNAME in a zone, with %s", (_, codec, takesData) => {
	beforeAll(() => setWire(surface(codec())));
	afterAll(() => setWire(wire));

	it("imports a DNAME written in the generic form and stores that text", async () => {
		const store = fakeStore();
		await importZoneFile(FILE, {}, store);
		expect(dnameRecords(store)).toEqual([GENERIC]);
	});

	it("imports its own export again with the same stored text", async () => {
		const first = fakeStore();
		await importZoneFile(FILE, {}, first);
		const text = exportZone(zoneValueOf(first.zones[0]), first.rrsets.map(rrsetValueOf));
		expect(text).toContain(`DNAME ${GENERIC}`);
		const second = fakeStore();
		await importZoneFile(text, {}, second);
		expect(dnameRecords(second)).toEqual([GENERIC]);
	});

	it("counts an unchanged DNAME as unchanged in a replace import", async () => {
		const store = fakeStore();
		await importZoneFile(FILE, {}, store);
		const out = await importZoneFile(FILE, { mode: "replace" }, store);
		expect(out.plan).toEqual({ zone: "noop", create: 0, update: 0, remove: 0, unchanged: 3, sourced: 0 });
	});

	it("refuses a DNAME given as { target }", () => {
		expect(refusal(() => normalizeValue(DNAME, { target: "new.example.com." })).code).toBe(ZoneErrorCode.BAD_RECORD);
		expect(refusal(() => create([{ target: "new.example.com." }])).code).toBe(ZoneErrorCode.BAD_RECORD);
	});

	it("refuses a value that carries a target beside its data", () => {
		expect(refusal(() => normalizeValue(DNAME, { data: OCTETS, target: "new.example.com." })).code).toBe(ZoneErrorCode.BAD_RECORD);
	});

	it("takes the generic text and refuses a name written as text", () => {
		expect(create([GENERIC.toLowerCase()]).fields.records).toEqual([GENERIC]);
		expect(refusal(() => create(["new.example.com."])).code).toBe(ZoneErrorCode.BAD_RECORD);
	});

	it("hands a { data } value to the codec", () => {
		if (takesData) expect(normalizeValue(DNAME, { data: OCTETS })).toBe(GENERIC);
		else expect(refusal(() => normalizeValue(DNAME, { data: OCTETS })).code).toBe(ZoneErrorCode.BAD_RECORD);
	});

	it("refuses to carry stored NS records over into a DNAME", () => {
		const current = row(TYPE.NS, ["new.example.com."]);
		expect(refusal(() => write({ op: "update", fields: { type: DNAME } }, current)).code).toBe(ZoneErrorCode.BAD_RECORD);
	});

	it("refuses to carry the stored records of a DNAME over into another type, and says what to do", () => {
		const current = row(DNAME, [GENERIC]);
		for (const type of [TYPE.CNAME, TYPE.NS, TYPE.PTR, UNKNOWN])
			for (const fields of [{ type }, { type, records: [GENERIC] }]) {
				const err = refusal(() => write({ op: "update", fields }, current));
				expect(err.code, `type ${type}`).toBe(ZoneErrorCode.BAD_RECORD);
				expect(err.message, `type ${type}`).toContain("give the new records");
			}
	});

	it("takes a type change from DNAME that gives new records", () => {
		const out = write({ op: "update", fields: { type: TYPE.CNAME, records: ["new.example.com."] } }, row(DNAME, [GENERIC]));
		expect(out.fields.records).toEqual(["new.example.com."]);
	});
});
