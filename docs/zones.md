# `zones` extension

> Zones — built on @cldmv/rummage.

| | |
|---|---|
| **id** | `zones` |
| **node half** | `src/api/zones/` → `ext.<app>.zones.*` |
| **renderer half** | `src/view/zones/` (composed; folder presence opts in) |
| **required** | no |
| **activation** | `onStartup` |
| **soft deps** | — |
| **requires** | `@cldmv/digby-ext-wire` (the DNS wire codec, built by CLDMV/digby#42 — the manifest mounts and activates it before zones) |

## What it does

The DNS zones: the validated zone/rrset record store (CLDMV/digby#55), the master-file import/export, the per-view compiler, and the 250 ms compile tick that keeps a zone's serial current on `data:changed`.

## The record model

Two record types, declared in the manifest and composed under the shared `records` namespace; the framework's record apply performs every write (CAS, history, tombstones) inside the action it runs in — all-or-none when the host's atomic actions run with transactions on (tests/compose-actions.test.vitest.mjs proves the batch and the concurrency). Scope `global` — server-wide configuration (the plan's §3 names `org`; kept until that is settled). Their rules live in `src/lib/records.mjs`, and the DNS rules are NOT restated there: a write is validated by compiling the zone with the mutation applied (`previewZone`) — `src/lib/compiler.mjs` is the one source of truth. The apex NS is the one compile refusal a write allows through (a zone is built record by record; the compile enforces it when the zone is served, and the persisted compile pass reports the zone as skipped until then).

- `zone` (`name`, `kind` ∈ primary/secondary/forward/stub, `views[]`, `soa`, `serialPolicy`, `defaultTtl`, `dnssec`, `forward`, `secondary`, `disabled`; `serial` and the content `fingerprint` server-written; unique derived `key` = the name in the codec's folded form). The zone-value shapes (`soa`, `forward`, `secondary`, `dnssec`) are ruled whatever `disabled` says, and so are the REQUIRED BLOCKS BY KIND (the Q4 decision): a secondary or stub zone needs `secondary.primaries[]` (a non-empty array), a forward zone needs `forward.to[]`; a forward or stub zone carries NO `soa` on its value. An ENABLED PRIMARY carries its SOA on the zone value (an SOA-typed rrset is refused); an enabled SECONDARY need not — its transfer brings the SOA, and until then the compile reports `NOT_TRANSFERRED` and nothing is served (enabling it is not a write refusal; the preview allows the zone's writes). `forward.to[]` and `secondary.primaries[]` entries are IP literals, optionally with a port (`1.2.3.4:5353`, `[::1]:5353`, port 1-65535) — a hostname is refused. A zone is not renamed. The soa's own `serial` field is optional (the server fills it in when the SOA is served or exported) and the fingerprint excludes it, so editing it alone bumps nothing; the soa's timers are 32-bit unsigned integers.
- `rrset` (`zone` — stored in the codec's folded form, `name`, `type`, `view` (null = all), `ttl`, `records[]`, `comment`, `source`; derived `key` = zone|owner|type|view|source in the codec's folded form, the view JSON-quoted, and derived `owner` = zone|owner beside it — the folded key the owner-group reads and the owner-local preview go by, the r3 review's M7.1). Rdata is parsed by the codec's presentation parser; a type change re-checks the stored rdata against the new type. CNAME exclusivity per view rides the compile preview, on the merged data — a manual record and the sourced one it overrides are TWO records (their keys carry the source) and the compiler drops the sourced entry at compile time, so the exclusivity is judged on what the view would actually serve. The preview is OWNER-LOCAL (the r3 review's M7): every compiler refusal is per rrset or per owner name, so an rrset write compiles only its owner's group beside the zone's apex stand-ins (the SOA stand-in keeps CNAME_AT_APEX firing; the apex NS row keeps the write-allowed completeness rule from short-circuiting the other views' content rules) — and a differential test proves owner-local refuse/accept equals the full-zone preview's. A zone write keeps the full-zone preview (and runs it whatever `disabled` says — the r3 review's S-new-2); the pass's own serial/fingerprint write skips the preview (it is server-written against content the pass just compiled).

**Source write rules** (`by.module`): a non-manual `source` is writable only by its owning module — `machines` → `@cldmv/digby-ext-machines`, `transfer` → `@cldmv/digby-ext-transfer`, `acme` → `@cldmv/digby-ext-public`. A client write has no module and never passes. An rrset whose stored source is not manual belongs to its owner for EVERY write to it — an update that names no source, a source flip, and its tombstone alike — and the source never changes away from an owned source. A fresh or manual rrset may carry a non-manual `source` only from its owner.

## Public API

`context.extensions.get("zones")` composes at `self.zones` (first-party in the digby app):

| leaf | what it does |
|---|---|
| `list()` | every stored zone record, sorted by name |
| `get(name)` | one zone by name (case-insensitive) with its `rrsets` attached, or null |
| `record.set(mutation)` | create or update one record — an rrset value (`type` a number) or a zone value; resolved by `id`, or by its derived unique key through `records.find` (an rrset's (zone, name, type, view, source), a zone's folded name; the r3 review's M7.5 — never a query over the table). A zone write never carries `serial` or `fingerprint`. Answers the framework's apply outcome |
| `record.remove({ id, type })` | tombstone one record (`type` `"rrset"` default / `"zone"`); no cascade |
| `record.history(id, { type, limit })` | one record's history, newest first, through `self.host.records.history.list` |
| `recompile()` | run the persisted compile pass now (every zone compiled from its records, the serial written back) |
| `import.file(text)` | parse a master file (RFC 1035) into a zone value + rrsets |
| `compile(zone, rrsets, previous, options)` | compile into the frozen per-view snapshot — a primary or transferred secondary into the authoritative per-view snapshot, a forward/stub zone into its forwarding shape (`{ kind, views: { <view>: { forward: { to } } / { stub: { primaries } } } }`, no serial), an untransferred secondary refused `NOT_TRANSFERRED` |
| `export.zone(zone, rrsets)` / `export.snapshot(snapshot)` | render a master file / a snapshot |

The record leaves and `recompile` are the host's surface (the UI reaches them with host standing), like the settings leaves; the four published leaves are `import.file`, `compile`, `export.zone`, `export.snapshot`.

## The persisted compile

The root leaf's `activate()` pins the pass's jobs at activation and subscribes to `data:changed` on the ext-host bus (`context.events.on` — the bus the record apply emits on; the manifest declares it under `subscribes`). The jobs run as this package's own server work — activate runs with no verified caller, and the host pins a scheduler job's caller AT REGISTRATION, so a job the listener registered would run as that caller forever and its serial write would be refused; the listener only marks the changed rows' zone keys dirty, and the `every` tick — the fixed 250 ms poll AND the change's maximum wait (`DEBOUNCE_MS`) — compiles ONLY the dirty zones (the r3 review's M7.6; the frame is content-free, so the listener reads the changed row for its zone key). The boot compile is the first tick, and it runs the FULL pass. The pass (`src/lib/compile-run.mjs`) compiles the zones it is asked for from their rrset records, records the snapshot in `src/lib/state.mjs` only after its write succeeded, and writes the serial the compiler computed (`nextSerial`) plus the content fingerprint beside it back onto each zone record whose content changed; the fingerprint is a sha-256 digest of the canonical content (the r3 review's M6 — a fixed 64 hex characters, so history no longer grows by the zone's size per change). Passes run one after another — a recompile or a tick queues behind the pass in flight. A zone that refuses to compile (incomplete — no apex NS yet; an enabled secondary whose transfer has not brought its SOA, `NOT_TRANSFERRED`) is reported `{ ok: false, code }` and logged, its last good snapshot standing; a forward or stub zone's snapshot carries no serial, so the pass writes its fingerprint only (the r3 review's M7.4 skip covers it — the write names no zone-value field); a pass that REJECTS (a store not ready) stays dirty and is retried by the next tick, at most one retry every 5 s while it keeps failing, the failure logged (the r3 review's S-new-5). The pass converges: an unchanged content keeps the stored serial, writes nothing, announces nothing — and the fingerprint persisted on the zone record makes that true across a restart, not only within one host's lifetime. A zone whose record was removed loses its snapshot, and its orphaned rrsets are tombstoned by the pass as this package's own server write (the r3 review's S-new-3): a re-create of the zone's name is refused `ZONE_HAS_ORPHANS` until that sweep has run, and served records do not come back under the fresh zone.

Rows stored before the r2/r3 rounds (no folded `key`, no derived `owner`) are invisible to the folded reads and refuse the writes that would touch them. No migration is needed: nothing is deployed, and the first r3 pass replaces any r2-style whole-text fingerprint with its digest (one serial bump per zone, once).

## The sectional layout

Both halves are slothlet trees mounted at `ext.<app>.zones` — the node tree on the
ext-host, the view tree on the renderer's composed instance. Sibling leaves reach each other
through `self`; other extensions reach you through `self.ext.<app>.<slug>.*` (permission-
gated); shared non-leaf code lives in `src/lib/` (directly importable, shared across
instances). Remember the EXTENT RULE: `self`/scoped bindings only dereference inside a call
that entered through the composed api — capture what a stored closure needs during
`activate()`/your render (`context.own` is your own composed node, handed to you).

## Public API

What `context.extensions.get("zones")` returns. Document each method.

## Commands

`manifest.contributes.commands` — list each id + what it does.

## Contributes

Views (with target slots), settings, action types, source types.

## Settings

`manifest.settings` — id, type, default, what it controls.

## Notes / gotchas

Anything non-obvious.
