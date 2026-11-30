/*
 * @cldmv/digby-ext-zones — the NODE half's root leaf. The ext-host mounts this package's
 * src/api tree at ext.<app>.zones (filename-matches-folder flatten:
 * this file's exports land on the mount root). Sibling leaves reach each other
 * through slothlet's `self` — never by raw import (a raw import is a SECOND
 * module instance outside composition).
 *
 * Storage: this scaffold wires the storage tiers. If you don't need
 * persistence, delete sql/ and the setupSettings call below — the
 * extension still works without them.
 */

import { self } from "@cldmv/rummage/runtime";
import { setupSettings } from "@cldmv/rummage/storage";
import { settings as _settingsSchema } from "../../../sql/settings.mjs";
// Uncomment when you have tables to query:
// import { eq } from "@cldmv/rummage/storage";
// import { someTable } from "../../../sql/schema.mjs";
import { setWire } from "../../lib/codec.mjs";
import { compileAll } from "../../lib/compile-run.mjs";
import { clearSnapshots } from "../../lib/state.mjs";

/** How long a burst of record writes is quiet before the debounced compile runs (the pass reads the store once). */
const DEBOUNCE_MS = 250;
/** The scheduler job names — the harness fires them by name, and `deactivate` cancels the pending one. */
const BOOT_JOB = "digby-ext-zones.compile.boot";
const CHANGED_JOB = "digby-ext-zones.compile.changed";

/** This activation's teardown: the data:changed subscription, the pending debounced compile. */
const _offs = [];
let _pending = null;

export function activate(context) {
	// Wire this extension's settings declaration to its storage scope so the
	// sibling leaves at src/api/zones/settings/*.mjs can resolve what they
	// validate against + which scope to read/write. Must run before any
	// cross-extension call into our settings leaves.
	setupSettings({ settings: _settingsSchema, scope: context.storage, extId: context.extId });

	// Capture the wire extension's surface into the codec seam (src/lib/codec.mjs). The wire extension (manifest
	// `requires: ["@cldmv/digby-ext-wire"]`) is mounted and activated BEFORE this leaf runs. `self` is in-call-only —
	// activate is a call, so this is the one place `self.wire` resolves; the seam holds the capture and every lib read
	// resolves it per call. Fail fast, loudly, with the surface named: a missing or unpublished wire extension is a
	// mount-time error, not a decode-time one (the same pattern the server extension's activate uses).
	let wire;
	try {
		wire = self.wire;
	} catch (err) {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — reading its surface (self.wire) failed (${err?.message ?? err}). Is wire in the app, and does this package declare it in its package.json dependencies?`
		);
	}
	// A host that never mounted wire (the fixture host whose manifest drops `requires`) reads `self.wire` as undefined
	// INSIDE a composed extent — the off-extent refusal is the branch above, this one is the undefined surface — so
	// name it before setWire's shape check, which would only say "must be an object" (the server extension's activate
	// has the same second branch).
	if (typeof wire?.errors?.is !== "function") {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — self.wire.errors.is is ${wire === undefined ? "undefined" : typeof wire?.errors?.is}, not a function: the wire surface is not mounted or does not publish errors.is`
		);
	}
	// THE BOOT PROBE: setWire's shape check reads properties, and property READS are not gated — so it alone guards
	// against two surfaces it cannot tell apart, and one real cross-extent call at boot catches both at mount time
	// (compose-probe-refused / compose-probe-standin drive the two branches). A wire whose manifest stopped publishing
	// a required leaf still hands zones a function object whose every CALL is refused (PERMISSION_DENIED) at decode
	// time — the probe's call is refused first, naming the unpublished leaf. And a stand-in surface (published,
	// callable) answers whatever it likes — the probe's answer check refuses anything but the codec's own predicate
	// answer. `errors.is` on a plain Error is a pure read-side call (it answers false and touches nothing) that must
	// go through the publication gate AND answer false.
	let probe;
	try {
		probe = wire.errors.is(new Error("digby-ext-zones boot probe"));
	} catch (err) {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — the errors.is leaf refused the boot probe call (${err?.message ?? err}). Is wire's manifest still publishing errors.is?`
		);
	}
	if (probe !== false) {
		throw new Error(
			`digby-ext-zones requires the @cldmv/digby-ext-wire extension — the errors.is boot probe answered ${String(probe)} for a plain Error, not false: the captured surface is not the wire codec's`
		);
	}
	// setWire fails fast on a wrong-shaped surface (a missing or mistyped leaf), BEFORE replacing the capture.
	setWire(wire);

	// THE PERSISTED COMPILE, DEBOUNCED ON data:changed (CLDMV/digby#55). Every write to the `zone`/`rrset` records is
	// announced content-free on the framework bus after it commits; a burst of writes coalesces into one compile pass
	// (every stored zone compiled from its rrsets, the serial the compiler computed written back — src/lib/compile-run.mjs).
	// The debounce rides the HOST SCHEDULER (`self.host.scheduler.once`, cancelled and re-registered per change), never an
	// ad-hoc timer: the host cancels its jobs at shutdown and tears the extension down, so nothing leaks into the tests.
	// Everything the job and the listener touch is captured here at entry — `self` is in-call-only, a stored closure has
	// none — and the pass runs as this package's own work (the job registered at activate carries its server principal;
	// the compile's serial write is the one writer the zone validate admits).
	clearSnapshots();
	const recordsQuery = self.host.records.query;
	const recordsApply = self.host.records.apply;
	const schedulerOnce = self.host.scheduler.once;
	const run = () =>
		compileAll({
			query: (type) => recordsQuery(type),
			apply: (mutation) => recordsApply(mutation)
		});
	const schedule = (delay, name) => {
		_pending?.cancel();
		_pending = schedulerOnce(delay, () => {
			_pending = null;
			return run();
		}, { name });
	};
	const changed = self.slothlet.event.on("data:changed", (frame) => {
		if (frame?.type === "zone" || frame?.type === "rrset") schedule(DEBOUNCE_MS, CHANGED_JOB);
	});
	_offs.push(changed.off);
	/* v8 ignore next 3 -- defensive mount-time guard: the manifest pins `subscribes: ["data:changed"]`
	   (tests/manifest.test.vitest.mjs), so the "allow" level is what a booted host answers; the branch exists only
	   for the host that boots with the declaration dropped, where hearing nothing is the failure to name. */
	if (changed.level !== "allow") {
		throw new Error(`digby-ext-zones: the 'data:changed' payload is not delivered to this package (level '${changed.level}') — the manifest must declare it in 'subscribes'`);
	}
	// The first compile from the store at boot: the snapshots a consumer reads exist without waiting for a first write.
	schedule(0, BOOT_JOB);

	// Reading own settings (fast — the storage tier directly, no access check for self):
	// const theme = await context.storage.settings.get("theme");
	// Reading own custom tables:
	// const rows = await context.storage.db.select().from(someTable).all();

	// Register node-side commands here (the renderer reaches them via
	// context.ext.invoke("zones.<cmd>", …)). Track disposables on context.
	// context.commands.register("zones.hello", () => ({ ok: true }));
}

export function deactivate() {
	// Tear down anything not auto-disposed: the data:changed subscription and the pending debounced compile.
	while (_offs.length) _offs.pop()?.();
	_pending?.cancel();
	_pending = null;
}
