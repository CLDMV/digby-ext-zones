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

Two record types, declared in the manifest and composed under the shared `records` namespace; the framework's record apply performs every write (CAS, history, tombstones) inside the action it runs in — all-or-none when the host's atomic actions run with transactions on (tests/compose-actions.test.vitest.mjs proves the batch and the concurrency). Scope `global` — server-wide configuration (the plan's §3 names `org`; kept until that is settled). Their rules live in `src/lib/records.mjs`, and the DNS rules are NOT restated there: a write is validated by compiling the zone with the mutation applied (`previewZone`) — `src/lib/compiler.mjs` is the one source of truth. The apex NS is the one compile refusal a write allows through (a zone is built record by record; the compile enforces it when the zone is served, and the persisted compile pass reports the zone as skipped until then).

- `zone` (`name`, `kind`, `views[]`, `soa`, `serialPolicy`, `defaultTtl`, `dnssec`, `forward`, `secondary`, `disabled`; `serial` and the content `fingerprint` server-written; unique derived `key` = the name in the codec's folded form). An ENABLED zone of every kind carries its SOA on the zone value (an SOA-typed rrset is refused) — a pre-transfer secondary, or a forward/stub zone awaiting its shape, is created disabled, half-built, and the rule holds only enabled. The zone-value shapes (`soa`, `forward`, `secondary`, `dnssec`) are ruled whatever `disabled` says. A zone is not renamed.
- `rrset` (`zone` — stored in the codec's folded form, `name`, `type`, `view` (null = all), `ttl`, `records[]`, `comment`, `source`; unique derived `key` = zone|owner|type|view|source in the codec's folded form, the view JSON-quoted). Rdata is parsed by the codec's presentation parser; a type change re-checks the stored rdata against the new type. CNAME exclusivity per view rides the compile preview, on the merged data — a manual record and the sourced one it overrides are TWO records (their keys carry the source) and the compiler drops the sourced entry at compile time, so the exclusivity is judged on what the view would actually serve.

**Source write rules** (`by.module`): a non-manual `source` is writable only by its owning module — `machines` → `@cldmv/digby-ext-machines`, `transfer` → `@cldmv/digby-ext-transfer`, `acme` → `@cldmv/digby-ext-public`. A client write has no module and never passes. An rrset whose stored source is not manual belongs to its owner for EVERY write to it — an update that names no source, a source flip, and its tombstone alike — and the source never changes away from an owned source. A fresh or manual rrset may carry a non-manual `source` only from its owner.

## Public API

`context.extensions.get("zones")` composes at `self.zones` (first-party in the digby app):

| leaf | what it does |
|---|---|
| `list()` | every stored zone record, sorted by name |
| `get(name)` | one zone by name (case-insensitive) with its `rrsets` attached, or null |
| `record.set(mutation)` | create or update one record — an rrset value (`type` a number) or a zone value; resolved by `id`, or by natural key (an rrset's (zone, name, type, view, source), a zone's name). A zone write never carries `serial` or `fingerprint`. Answers the framework's apply outcome |
| `record.remove({ id, type })` | tombstone one record (`type` `"rrset"` default / `"zone"`); no cascade |
| `record.history(id, { type, limit })` | one record's history, newest first, through `self.host.records.history.list` |
| `recompile()` | run the persisted compile pass now (every zone compiled from its records, the serial written back) |
| `import.file(text)` | parse a master file (RFC 1035) into a zone value + rrsets |
| `compile(zone, rrsets, previous, options)` | compile into the frozen per-view snapshot |
| `export.zone(zone, rrsets)` / `export.snapshot(snapshot)` | render a master file / a snapshot |

The record leaves and `recompile` are the host's surface (the UI reaches them with host standing), like the settings leaves; the four published leaves are `import.file`, `compile`, `export.zone`, `export.snapshot`.

## The persisted compile

The root leaf's `activate()` pins the pass's jobs at activation and subscribes to `data:changed` on the ext-host bus (`context.events.on` — the bus the record apply emits on; the manifest declares it under `subscribes`). The jobs run as this package's own server work — activate runs with no verified caller, and the host pins a scheduler job's caller AT REGISTRATION, so a job the listener registered would run as that caller forever and its serial write would be refused; the listener only marks the state dirty (a flag), and the `every` tick — the debounce AND its maximum wait (`DEBOUNCE_MS`) — compiles when something changed. The boot compile is the first tick. The pass (`src/lib/compile-run.mjs`) compiles every stored zone from its rrset records, records the snapshot in `src/lib/state.mjs` only after its write succeeded, and writes the serial the compiler computed (`nextSerial`) plus the content fingerprint beside it back onto each zone record whose content changed. Passes run one after another — a recompile or a tick queues behind the pass in flight. A zone that refuses to compile (incomplete — no apex NS yet) is reported `{ ok: false, code }` and logged, its last good snapshot standing. The pass converges: an unchanged content keeps the stored serial, writes nothing, announces nothing — and the fingerprint persisted on the zone record makes that true across a restart, not only within one host's lifetime. A zone whose record was removed loses its snapshot; its orphaned rrsets are named in the pass's log and stay until their own removes (an orphan can be deleted, never updated).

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
