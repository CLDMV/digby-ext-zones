/**
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: /rummage.manifest.mjs
 */

/*
 * THE manifest — rummage discovers this package by this file's PRESENCE and reads
 * its default export. Almost everything is derived, so this stays small:
 *
 *   id / slug     from the package name        version   from package.json
 *   main          from package.json `main`     browser   the "./view" exports subpath
 *   activationEvents  defaults to ["onStartup"]
 *   contributes   auto-loaded from rummage.manifest.jsonv when that file exists
 *   displayName / description  from <i18n.prefix>.displayName / .description
 *
 * THE SECTIONAL LAYOUT (every extension, and any separable core section, uses it):
 *   src/api/zones/   node slothlet leaves — the ext-host mounts them at
 *                       ext.<app>.zones.*; siblings reach each other via `self`
 *   src/view/zones/  composed RENDERER leaves — the folder's presence opts the
 *                       package into view composition (same mount, renderer instance)
 *   src/lib/            internal shared code + framework-called hooks (server-attach)
 *   sql/                declarative schema + settings (drizzle; `rummage generate`)
 *
 * Declare only what rummage cannot know:
 *   protocol.version   which extension protocol this targets (absent FAILS CLOSED)
 *   i18n.prefix        your app's i18n namespace; {slug} is expanded
 *   required           true if the user must not be able to disable it
 *   platforms          ["desktop"] etc. — omit to activate everywhere
 *   server.attach      an exports subpath exporting attachServer(app, host), for web
 *   requires           EXTENSION package names the loader mounts and activates BEFORE this one
 */

export default {
	protocol: { version: "1.0" },
	i18n: { prefix: "zones" },
	// The DNS wire codec lives in the wire extension; the root leaf captures its surface
	// (self.wire) into the codec seam at activate (src/lib/codec.mjs). Built by CLDMV/digby#42.
	requires: ["@cldmv/digby-ext-wire"],
	// The validated zone/rrset store (CLDMV/digby#55, the plan's §6.4): the two record types the ext-host composes
	// under the shared `records` namespace, their rules as leaves at src/api/records/<type>/validate.mjs. The store
	// partition is this package's own; the framework's record apply performs every write (its CAS/merge policy, the
	// record's history) inside the action it runs in — all-or-none with the host's atomic actions on transactions.
	// Server-wide configuration, one per scope: `global` (kept
	// until the plan's scope question — §3 names `org` — is settled). Both types are unique on their DERIVED folded
	// `key` (the r2 review's S1/M2): the zone's key is its name in the codec's canonical folded form, so `EXAMPLE.`
	// and `example.` are one zone; an rrset's key is zone|owner|type|view|source, so a manual override stands BESIDE
	// the sourced row it overrides instead of colliding with it.
	records: {
		zone: { scope: "global", title: "{name}", unique: ["key"] },
		rrset: { scope: "global", title: "{name}", unique: ["key"] }
	},
	// The 250 ms compile tick (the root leaf's activate) hears the records' content-free change announcements on the
	// ext-host bus (`context.events.on("data:changed")` — the bus the record apply emits on). Declared here so the
	// package's bus posture is stated with its framework-bus listeners; the listener itself marks the changed rows'
	// zone keys dirty (the r3 review's M7.6).
	subscribes: ["data:changed"],
	// The peer-callable surface (rummage composes default-deny — without an entry a peer's
	// self.<mount>.<leaf> call is refused with PERMISSION_DENIED): the four leaves another
	// extension may call, the same four the compose suite exercises as a peer through t.run.
	// Nothing else is published: the settings leaves are the host's (the settings UI reaches
	// them with host standing), and activate/deactivate stay the host's.
	public: ["import.file", "compile", "export.zone", "export.snapshot"]
};
