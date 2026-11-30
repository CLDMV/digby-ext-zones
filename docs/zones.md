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

The DNS zones: the validated zone/rrset record store (CLDMV/digby#55), the master-file import/export, the per-view compiler, and the debounced compile that keeps a zone's serial current on `data:changed`.

## The record model

Two record types, declared in the manifest and composed under the shared `records` namespace; the framework's record apply performs every write (CAS, history, tombstones) inside the one action it is. Scope `global` — server-wide configuration. Their rules live in `src/lib/records.mjs`, and the DNS rules are NOT restated there: a write is validated by compiling the zone with the mutation applied (`previewZone`) — `src/lib/compiler.mjs` is the one source of truth. The apex NS is the one compile refusal a write allows through (a zone is built record by record; the compile enforces it when the zone is served, and the persisted compile pass reports the zone as skipped until then).

- `zone` (`name`, `kind`, `views[]`, `soa`, `serialPolicy`, `defaultTtl`, `dnssec`, `forward`, `secondary`, `disabled`; `serial` server-written; unique `name`). A primary zone carries its SOA on the zone value (an SOA-typed rrset is refused); a zone is not renamed.
- `rrset` (`zone`, `name`, `type`, `view` (null = all), `ttl`, `records[]`, `comment`, `source`; unique derived `key` = zone|name|type|view in the codec's folded form). Rdata is parsed by the codec's presentation parser. CNAME exclusivity per view rides the compile preview, on the merged data — so a manual record overrides a sourced one of the same name+type+view (the compiler drops the sourced entry), and the exclusivity is judged on what the view would actually serve.

**Source write rules** (`by.module`): a non-manual `source` is writable only by its owning module — `machines` → `@cldmv/digby-ext-machines`, `transfer` → `@cldmv/digby-ext-transfer`, `acme` → `@cldmv/digby-ext-public`. A client write has no module and never passes. A partial update that does not name `source` skips the rule (touching an owned rrset's comment is not writing its source).

## Public API

`context.extensions.get("zones")` composes at `self.zones` (first-party in the digby app):

| leaf | what it does |
|---|---|
| `list()` | every stored zone record, sorted by name |
| `get(name)` | one zone by name (case-insensitive) with its `rrsets` attached, or null |
| `record.set(mutation)` | create or update one record — an rrset value (`type` a number) or a zone value; resolved by `id`, or by natural key (an rrset's (zone, name, type, view), a zone's name). A zone write never carries `serial`. Answers the framework's apply outcome |
| `record.remove({ id, type })` | tombstone one record (`type` `"rrset"` default / `"zone"`); no cascade |
| `record.history(id, { type, limit })` | one record's history, newest first, through `self.host.records.history.list` |
| `recompile()` | run the persisted compile pass now (every zone compiled from its records, the serial written back) |
| `import.file(text)` | parse a master file (RFC 1035) into a zone value + rrsets |
| `compile(zone, rrsets, previous, options)` | compile into the frozen per-view snapshot |
| `export.zone(zone, rrsets)` / `export.snapshot(snapshot)` | render a master file / a snapshot |

The record leaves and `recompile` are the host's surface (the UI reaches them with host standing), like the settings leaves; the four published leaves are `import.file`, `compile`, `export.zone`, `export.snapshot`.

## The persisted compile

The root leaf's `activate()` subscribes to `data:changed` on the ext-host bus (`context.events.on` — the bus the record apply emits on; the manifest declares it under `subscribes`) and debounces — through `self.host.scheduler.once`, never an ad-hoc timer — a compile pass (`src/lib/compile-run.mjs`): every stored zone compiled from its rrset records, the snapshot recorded in `src/lib/state.mjs`, and the serial the compiler computed (`nextSerial`) written back onto each zone record whose content changed. A zone that refuses to compile (incomplete — no apex NS yet) is reported `{ ok: false, code }` and skipped, its last good snapshot standing. The pass converges: an unchanged content keeps the stored serial, writes nothing, announces nothing.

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
