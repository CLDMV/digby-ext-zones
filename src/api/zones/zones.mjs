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

/** The compile cadence: a burst of record writes coalesces into the next tick, and steady writes compile every
 * interval — the debounce AND its maximum wait, so a quiet stretch never delays a compile past one tick (the r2
 * review's S5). */
const DEBOUNCE_MS = 250;
/** The scheduler job names — the harness fires them by name, and `deactivate` cancels both. */
const BOOT_JOB = "digby-ext-zones.compile.boot";
const CHANGED_JOB = "digby-ext-zones.compile.changed";

/** This activation's teardown: the data:changed subscription and this activation's two scheduler jobs. */
const _offs = [];
let _bootJob = null;
let _changedJob = null;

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

	// THE PERSISTED COMPILE, PINNED AT ACTIVATE (CLDMV/digby#55; the r2 review's M1). Every write to the `zone`/`rrset`
	// records is announced content-free on the framework bus after it commits; a burst of writes coalesces into one
	// compile pass (every stored zone compiled from its rrsets, the serial and content fingerprint the compiler
	// computed written back — src/lib/compile-run.mjs). The pass runs from a job registered HERE, at activate — NOT
	// from a job the listener registers: a scheduler job registered inside a caller's flow is pinned to that caller for
	// its whole lifetime (the host records the registration's verified caller — rummage#119), and a pass running under
	// a signed-in caller cannot write the serial (the zone record's own rule admits only this package's uncalled
	// server work — that was the r1 review's swallowed `SERIAL_SERVER_WRITTEN`). Activate runs with no verified
	// caller, so both jobs are this package's own server work forever, and the listener below only marks the state
	// dirty. The changed job is an `every` tick — the debounce AND its maximum wait (a burst coalesces into the next
	// tick; a quiet stretch never delays the compile past one interval, the r2 review's S5) — and the boot job is the
	// first tick, so the snapshots a consumer reads exist without a first write. Everything the jobs and the listener
	// touch is captured here at entry — `self` is in-call-only, a stored closure has none.
	clearSnapshots();
	const recordsQuery = self.host.records.query;
	const recordsApply = self.host.records.apply;
	const schedulerEvery = self.host.scheduler.every;
	const schedulerOnce = self.host.scheduler.once;
	const run = () =>
		compileAll({
			query: (type) => recordsQuery(type),
			apply: (mutation) => recordsApply(mutation)
		});
	// The tick body: one pass when something changed, nothing otherwise. `dirty` starts true — the boot compile is the
	// first tick (through the boot job's 0 ms timer), and a tick that finds nothing dirty is a no-op.
	const dirty = { value: true };
	const tick = () => {
		if (!dirty.value) return undefined;
		dirty.value = false;
		return run();
	};
	_changedJob = schedulerEvery(DEBOUNCE_MS, tick, { name: CHANGED_JOB });
	_bootJob = schedulerOnce(0, tick, { name: BOOT_JOB });
	// The subscription is on the EXT-HOST BUS — `context.events.on` — because that is the bus the record apply's
	// `data:changed` goes out on (emitHost: the ext-host's own listeners hear every emit whatever its addressee).
	// slothlet's own event bus (`self.slothlet.event.on`) carries the host's framework-bus emits
	// (`settings:changed:<owner>`, `action:settled`), not the record changes. The listener only sets a flag: no
	// scheduler registration happens inside a caller's flow, so nothing here pins a caller.
	_offs.push(context.events.on("data:changed", (frame) => {
		if (frame?.type === "zone" || frame?.type === "rrset") dirty.value = true;
	}));

	// Reading own settings (fast — the storage tier directly, no access check for self):
	// const theme = await context.storage.settings.get("theme");
	// Reading own custom tables:
	// const rows = await context.storage.db.select().from(someTable).all();

	// Register node-side commands here (the renderer reaches them via
	// context.ext.invoke("zones.<cmd>", …)). Track disposables on context.
	// context.commands.register("zones.hello", () => ({ ok: true }));
}

export function deactivate() {
	// Tear down anything not auto-disposed: the data:changed subscription and this activation's two jobs (the host
	// scheduler is shared across extensions — its jobs are not cancelled at an extension's deactivate, only at host
	// shutdown).
	while (_offs.length) _offs.pop()?.();
	_bootJob?.cancel();
	_bootJob = null;
	_changedJob?.cancel();
	_changedJob = null;
}
