/**
 *
 *	@Project: @cldmv/digby-ext-zones
 *	@Filename: rummage.manifest.mjs
 *	@Date: 2026-10-31T21:58:46-07:00 (1793509126)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-20T15:09:44-08:00 (1797808184)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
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
	// (self.wire) into the codec seam at activate (src/lib/codec.mjs). Built by CLDMV/digby#42. The server takes the
	// compiled zones: the root leaf captures its `snapshot.zones.set` at activate and pushes to it (CLDMV/digby#13).
	requires: ["@cldmv/digby-ext-wire", "@cldmv/digby-ext-server"],
	// The validated zone/rrset store (CLDMV/digby#55, the plan's §6.4): the two record types the ext-host composes
	// under the shared `records` namespace, their rules as leaves at src/api/records/<type>/validate.mjs. The store
	// partition is this package's own; the framework's record apply performs every write (its CAS/merge policy, the
	// record's history) inside the action it runs in — all-or-none with the host's atomic actions on transactions.
	// Scope `org` (PLAN §3): server-wide configuration the org's members hear about. Both types are unique on their DERIVED folded
	// `key` (the r2 review's S1/M2): the zone's key is its name in the codec's canonical folded form, so `EXAMPLE.`
	// and `example.` are one zone; an rrset's key is zone|owner|type|view|source, so a manual override stands BESIDE
	// the sourced row it overrides instead of colliding with it.
	// Every field a `records.find` names is declared and has an index of its own (CLDMV/digby#58). The indexes are
	// this package's migration (sql/migrations, printed by rummage's storeIndex): a change here needs a new one.
	records: {
		zone: { scope: "org", title: "{name}", unique: ["key"], fields: { key: { type: "text" } }, indexes: [["key"]] },
		rrset: {
			scope: "org",
			title: "{name}",
			unique: ["key"],
			fields: { key: { type: "text" }, owner: { type: "text" }, zone: { type: "text" } },
			indexes: [["key"], ["owner"], ["zone"]]
		}
	},
	// The 250 ms compile tick (the root leaf's activate) hears the records' content-free change announcements on the
	// ext-host bus (`context.events.on("data:changed")` — the bus the record apply emits on). Declared here so the
	// package's bus posture is stated with its framework-bus listeners; the listener itself marks the changed rows'
	// zone keys dirty (the r3 review's M7.6).
	subscribes: ["data:changed"],
	// The live state the page reads (CLDMV/digby#77): the records that are set aside. A change is announced without content.
	state: {
		"zone-aside": { scope: "org", read: "zones.aside.state" }
	},
	// The peer-callable surface (rummage composes default-deny — without an entry a peer's
	// self.<mount>.<leaf> call is refused with PERMISSION_DENIED): the four leaves another
	// extension may call, the same four the compose suite exercises as a peer through t.run.
	// Nothing else is published: the settings leaves are the host's (the settings UI reaches
	// them with host standing), and activate/deactivate stay the host's.
	public: ["import.parse", "compile", "export.zone", "export.snapshot"],
	// The in-use report views' remove flow reads (CLDMV/digby#15 §11.1): views alone may ask which
	// zones reference a view name. The entry is relative to this package's OWN mount (the slug):
	// rummage resolves it as mountPathOf(ext) + "." + entry, so "view.references" opens
	// zones.view.references — "zones.view.references" would open zones.zones.view.references, a leaf
	// that does not exist, and nothing refuses it at boot (the S1 review's M1, §11.1's corrected block).
	// Not in `public`: every other caller is refused PERMISSION_DENIED by the host.
	callers: { "view.references": ["@cldmv/digby-ext-views"], "view.resolve": ["@cldmv/digby-ext-views"] }
};
