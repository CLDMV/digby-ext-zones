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

The DNS zones: the validated zone/rrset record store (CLDMV/digby#55), the master-file import/export, the per-view compiler, and the compile debounce tick that keeps a zone's serial current on `data:changed`.

## The record model

Two record types, declared in the manifest and composed under the shared `records` namespace; the framework's record apply performs every write (CAS, history, tombstones) inside the action it runs in — all-or-none when the host's atomic actions run with transactions on (tests/compose-actions.test.vitest.mjs proves the batch and the concurrency). Scope `org` (PLAN §3). Their rules live in `src/lib/records.mjs`, and the DNS rules are NOT restated there: a write is validated by compiling the zone with the mutation applied (`previewZone`, in the compiler's PREVIEW mode) — `src/lib/compiler.mjs` is the one source of truth. Preview mode relaxes ONLY the completeness checks (the apex NS, a missing apex SOA — the preview compiles against the stand-in — and a secondary's NOT_TRANSFERRED): the completeness rules are the SERVED compile's, never swallowed — every per-view content rule runs in every view against the stand-in SOA, so a coexistence hiding behind a zone that is still being built is refused at the write that creates it (the r4 review's M8), and the persisted compile pass reports an incomplete zone as skipped until it is complete.

- `zone` (`name`, `kind` ∈ primary/secondary/forward/stub, `views[]`, `soa`, `serialPolicy`, `defaultTtl`, `dnssec`, `forward`, `secondary`, `disabled`; `serial` and the content `fingerprint` server-written; unique derived `key` = the name in the codec's folded form). The zone-value shapes (`soa`, `forward`, `secondary`, `dnssec`) are ruled whatever `disabled` says, and so are the REQUIRED BLOCKS BY KIND (the Q4 decision): a secondary or stub zone needs `secondary.primaries[]` (a non-empty array), a forward zone needs `forward.to[]`; a forward or stub zone carries NO `soa` on its value, and NO `dnssec` either (the boolean for now — the ref shape waits for digby-ext-dnssec; a kind change to one drops it in the same write, the field set to null); and a zone carries only the blocks its kind uses — a `secondary` block on a primary or forward zone, a `forward` block on anything but a forward zone, is refused BAD_ZONE on that field, so a kind change drops the old block in the same write. An ENABLED PRIMARY carries its SOA on the zone value (an SOA-typed rrset is refused); an enabled SECONDARY need not — its transfer brings the SOA, and until then the compile reports `NOT_TRANSFERRED` and nothing is served (enabling it is not a write refusal; the preview allows the zone's writes). `forward.to[]` and `secondary.primaries[]` entries are IP literals, optionally with a port (`1.2.3.4:5353`, `[::1]:5353`, port 1-65535) — a hostname, a bracketed IPv4 (`[1.2.3.4]:53`) and an IPv6 zone id (`fe80::1%eth0`) are refused. `forward.views[]` (optional, forward zones only) narrows the covered views to a subset of the zone's `views[]` — on a zone with no views it must be empty, and the subset rule runs whatever `disabled` says. A zone is not renamed. The soa's own `serial` field is optional (the server fills it in when the SOA is served or exported) and the fingerprint excludes it, so editing it alone bumps nothing; the soa's timers are 32-bit unsigned integers.
- `rrset` (`zone` — stored in the codec's folded form, `name`, `type`, `view` (null = all), `ttl`, `records[]`, `comment`, `source`; derived `key` = zone|owner|type|view|source in the codec's folded form, the view JSON-quoted, and derived `owner` = zone|owner beside it — the folded key the owner-group reads and the owner-local preview go by, the r3 review's M7.1). Rdata is parsed by the codec's presentation parser; a type change re-checks the stored rdata against the new type. An rrset's ZONE cannot change: an update whose `zone` differs from the stored row's (after folding) is refused `ZONE_IMMUTABLE` on the `zone` field, the way a zone is not renamed — the old zone would keep serving the record, because the change frame names only the new zone (the r4 review's M10). To move a record: delete it and create it in the new zone. CNAME exclusivity per view rides the compile preview, on the merged data — a manual record and the sourced one it overrides are TWO records (their keys carry the source) and the compiler drops the sourced entry at compile time, so the exclusivity is judged on what the view would actually serve. The preview is OWNER-LOCAL over the PRODUCTION read (the r3 review's M7, the r4 review's M8): every compiler refusal is per rrset or per owner name, so an rrset write compiles only its owner's group — exactly the rows `find("rrset", { owner })` returns — beside the zone's apex SOA stand-in (which keeps CNAME_AT_APEX firing); preview mode runs every per-view content rule in every view, so nothing hides behind a missing apex NS or an untransferred secondary. And the group the row is LEAVING is previewed too (the r4 review's M9): a rename previews the departing owner's rows (the leaf's second keyed read; a unit store without it falls back to the write's own zone read, filtered to the departing owner) and a delete previews the write's own owner read, both with the row gone from it — a removal that exposes a refusal (the manual override that hid a two-record CNAME) is refused at the write. A differential test proves owner-local refuse/accept equals the full-zone preview's over the production read (tests/zones/records.test.vitest.mjs). A zone write keeps the full-zone preview (and runs it whatever `disabled` says — the r3 review's S-new-2); the pass's own serial/fingerprint write skips the preview (it is server-written against content the pass just compiled).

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
| `import.parse(text, { kind, lines })` | parse a master file (RFC 1035) into a zone value + rrsets — pure, unpersisted; `lines: true` adds the rrsets' first lines as a parallel array |
| `import.file(text, options)` | import a master file into the store — the parsed zone and its rrsets written in ONE action (see "Import and export" below) |
| `export.file(name, { view })` | one stored zone as a master file, rendered from its last good compiled snapshot (see "Import and export" below); null when the zone is not stored |
| `check(name)` | check one stored zone — every compiler refusal per owner group and the four warnings (see "Import and export" below); null when the zone is not stored |
| `compile(zone, rrsets, previous, options)` | compile into the frozen per-view snapshot — a primary or transferred secondary into the authoritative per-view snapshot, a forward/stub zone into its forwarding shape (`{ kind, views: { <view>: { forward: { to } } / { stub: { primaries } } } }`, no serial), an untransferred secondary refused `NOT_TRANSFERRED` |
| `export.zone(zone, rrsets)` / `export.snapshot(snapshot)` | render a master file / a snapshot |

The record leaves and `recompile` are the host's surface (the UI reaches them with host standing), like the settings leaves; the four published leaves are `import.parse`, `compile`, `export.zone`, `export.snapshot`.

## Import and export (digby#14)

The io round: a master file into the store and back out, and a check that reports a zone's problems without fixing anything. The logic lives in `src/lib/import.mjs` and `src/lib/check.mjs`; the leaves (`src/api/zones/import/file.mjs`, `src/api/zones/export/file.mjs`, `src/api/zones/check.mjs`) validate option shapes and wire `self.host.records.*`. None of the three is published — the operator's surface, reached with host standing like the record leaves; `import.parse` stays published in the old entry's place.

### `import.file(text, options)` — options `{ name?, views?, mode = "create" | "replace", dryRun? }`

The reader parses (`lines: true`, so a refusal names its master-file line) and the rrsets are **merged by folded (name, type)** before anything else: the reader groups consecutive records only, so non-adjacent records with the same name and type would collide on the derived key — records concatenate in file order, the first TTL and comment win, and a differing TTL inside one merged rrset warns `TTL_MERGED` with the owner, the type and the group's first line. A merged file carrying **more than 500 rrsets refuses `IMPORT_TOO_LARGE`** (field `text`) — the cap lifts with digby#58's indexed lookups, and no deadline override or chunked commit substitutes for it.

`name`, when given, must fold to the file's origin (`IMPORT_NAME_MISMATCH`, field `name`). `mode: "create"` refuses `ZONE_EXISTS` on a stored zone; `mode: "replace"` refuses `ZONE_NOT_FOUND` without one. The soa is stored **exactly as parsed, serial included** — the file's serial stays in `soa.serial`, is reported as `fileSerial`, and is never written to the zone's `serial` field (that field is server-written) — the compile pass seeds its first compile from the stored soa's serial, so the first compiled serial is strictly greater than the file's under either policy. A replace compares the soa **without** its serial, updates `defaultTtl` when it differs, and updates the stored `views` only when the `views` option is given and different; the zone's `kind` and `disabled` are never touched.

The **replace diff** matches the file's rrsets against the stored rows by the derived unique key (never touching view-tagged or sourced rows): **removes first** (a stored manual view-null rrset absent from the file), then **updates** (an update names only `ttl`, `records` and `comment`, and carries `ifRevision`), then **creates** (`UUID.TB()` ids, as record.set does). Records compare canonically — each record formatted through the codec, the sorted strings compared. A file rrset **equal** to a stored sourced view-null rrset with the same owner and type is skipped and counted `sourced` in the plan — the file restates what the owning module wrote, and a manual override must not appear; a file rrset that only differs from the sourced one IS a manual create (the operator's data wins).

**The pre-check**: the final merged state — the zone value with the diff applied, every surviving stored row, the creates — runs through the lib check BEFORE any write. Any error refuses `IMPORT_REFUSED` with the first error's owner, type, line and rule (all strings in the answer's `fields`, the count in the message) and nothing written. After every apply the result status must be `applied`/`rebased`/`tombstoned`/`noop` — anything else is `IMPORT_REFUSED` with the item's owner and type; an answer from the store is wrapped the same way. The validate leaves stay as the backstop. **All-or-none needs `actions.transactions` on (the digby app has it)**: with it on, every write joins the caller's action and commits all or none; with it off, the pre-check makes a refusal very unlikely, but a store fault partway can leave a partial zone. The rrsets write in batches of at most 200 (rummage's BATCH_MAX), removes before updates before creates.

`dryRun: true` runs the parse, the diff and the pre-check and writes nothing — the result carries the plan and the check (errors and warnings) instead. The result otherwise: `{ zone, mode, dryRun, fileSerial, plan: { zone: "create"|"update"|"noop", create, update, remove, unchanged, sourced }, warnings }`.

### `export.file(name, { view })`

The export renders the zone's **last good compiled snapshot** — what the server serves now, which can lag a fresh write by the compile tick's debounce. A stored-records export was deliberately dropped: it would re-import sourced data as the operator's own, and the snapshot is the one state the compiler already merged. A zone that is not stored answers `null`; a forward or stub zone refuses `KIND_HAS_NO_DATA`; a disabled one `ZONE_DISABLED`; no snapshot yet `NOT_COMPILED` (run `self.zones.recompile`); with no `view` named, the zone's only view — or `"all"` for a viewless zone; several views and no `view` refuses `VIEW_REQUIRED`; an unknown one `BAD_VIEW`.

### `check(name)`

The check validates the zone value once up front (a failure reports that one error and stops), then compiles the **apex owner group with the completeness rules** (`preview: false`) and **every other owner group in the compiler's preview**, over `{ ...zone, disabled: false }` — a disabled zone checks as if enabled. The compiler stops at its first refusal, so the check reports **the FIRST refusal per owner group** — one honest refusal per owner is what the operator fixes by. When there are no errors, the warnings are computed from a successful full compile:

- **W1 `DANGLING_TARGET`** — an in-zone CNAME/MX/NS/SRV target with no usable data in that view: an MX, NS or SRV target needs A/AAAA at the name, a CNAME target needs any data at all. Targets at or below a delegation cut are skipped (the child zone owns the name space), a wildcard that could match the target (RFC 4592's source of synthesis — `*` over the target's first label) absorbs the warning, and the null target `.` is ignored.
- **W2 `TARGET_IS_ALIAS`** — an MX, NS or SRV target that is a CNAME owner in that view (RFC 2181 §10.3). The alias is the diagnosis: where W2 fires, W1 stays out of the way.
- **W3 `MISSING_GLUE`** — an NS target inside its own delegation's bailiwick with no A/AAAA there, named at the cut. An apex NS target without an address is W1, not W3.
- **W4 `OVERRIDE_ACTIVE`** — a manual rrset overriding a sourced one, computed from the rrset list (the compiled snapshot has already dropped the overridden entry). Informational.

`forward` and `stub` zones check only that the zone value validates (they carry no record content). The result: `{ zone, ok, errors: [{ code, owner?, type?, view?, message }], warnings: [...] }`; a zone that is not stored answers `null`.

## The persisted compile

The root leaf's `activate()` pins the pass's jobs at activation and subscribes to `data:changed` on the ext-host bus (`context.events.on` — the bus the record apply emits on; the manifest declares it under `subscribes`). The jobs run as this package's own server work — activate runs with no verified caller, and the host pins a scheduler job's caller AT REGISTRATION, so a job the listener registered would run as that caller forever and its serial write would be refused; the listener only marks the changed rows' zone keys dirty, and the `every` tick — the fixed 250 ms poll behind a REAL DEBOUNCE with a maximum wait (the r4 review's M11): a dirty zone compiles once the writes have been quiet for `QUIET_MS` (250 ms), and no later than `MAX_WAIT_MS` (5 s) after its first unserved mark — the window is GLOBAL, one debounce over the org's writes rather than one per zone, so a zone whose own writes stopped can still wait the full 5 s while another zone keeps being written (DB4) — compiles ONLY the dirty zones (the r3 review's M7.6; the frame is content-free, so the listener reads the changed row for its zone key). A burst of writes coalesces into one compile a quiet 250 ms later; a sustained import compiles a zone at most once every 5 s — one serial bump, one zone version, one push to the org — never once per 250 ms poll. The boot compile is the first tick, and it runs the FULL pass. The dirty pass reads each dirty zone's rrset rows by the stored folded `zone` field (`find("rrset", { zone })`, the r4 review's M11) — never a full read of the rrset table with a fold per row, so a dirty zone's pass costs O(its own rows) in zones' own code whatever the store holds. The pass (`src/lib/compile-run.mjs`) compiles the zones it is asked for from those rows, records the snapshot in `src/lib/state.mjs` only after its write succeeded, and writes the serial the compiler computed (`nextSerial`) plus the content fingerprint beside it back onto each zone record whose content changed; the fingerprint is a sha-256 digest of the canonical content (the r3 review's M6 — a fixed 64 hex characters, so history no longer grows by the zone's size per change). Passes run one after another — a recompile or a tick queues behind the pass in flight. A zone that refuses to compile (incomplete — no apex NS yet; an enabled secondary whose transfer has not brought its SOA, `NOT_TRANSFERRED`) is reported `{ ok: false, code }` and logged, its last good snapshot standing; a forward or stub zone's snapshot carries no serial (disabled ones included — the r4 review's should-fix 1), so the pass writes its fingerprint only (the r3 review's M7.4 skip covers it — the write names no zone-value field); a pass that REJECTS (a store not ready) stays dirty and is retried by the next tick, at most one retry every 5 s while it keeps failing, the failure logged (the r3 review's S-new-5). The pass converges: an unchanged content keeps the stored serial, writes nothing, announces nothing — and the fingerprint persisted on the zone record makes that true across a restart, not only within one host's lifetime. A zone whose record was removed loses its snapshot, and its orphaned rrsets are tombstoned by the pass as this package's own server write (the r3 review's S-new-3): a re-create of the zone's name is refused `ZONE_HAS_ORPHANS` until that sweep has run, and served records do not come back under the fresh zone.

**A transferred secondary's serial, deferred (the r4 review's should-fix 2):** a secondary will serve the PRIMARY's SOA serial once the transfer slice lands (`@cldmv/digby-ext-transfer`) — a secondary has to answer with the primary's serial, or downstream refresh breaks. Until then the compiler applies the zone's own serial policy (`date` by default) to the SOA the transfer brought, and nothing depends on it: the transfer slice replaces this.

## Error handling

Every catch in this package's `src/` FAILS CLOSED (digby#59 part 3): a catch may swallow only what the name-parse allowlist allows, always rethrow, or sit under an explicit exemption. A name the codec refuses — and only that — is swallowed: the wire failure's code must be one of `BAD_PRESENTATION`, `RELATIVE_NAME`, `LABEL_TOO_LONG`, `NAME_TOO_LONG` (the codes wire's presentation `parseName` raises for a name that does not parse — digby-ext-wire `src/lib/names.mjs:78`), checked by the `isNameParseFailure` predicate in `src/lib/codec.mjs`; the set of codes is module-private, so the only way in is the predicate. Everything else propagates: a ZoneError escaping the seam (the wiring refusal `WIRE_NOT_READY`), a TypeError from a broken wire leaf, and a wire error with any other code. In the compile pass the same split classifies a per-zone failure through ONE shared predicate (`classifyPassError` in `src/lib/compile-run.mjs`, called by both the zone-write catch and the removed-zone sweep's catch): a REFUSAL — a ZoneError, or an answer whose code is not transient — is reported `{ ok: false, code }` and never retried (the zone's next record write re-marks it); an OPERATIONAL FAULT — an apply rejection, a store error, a TypeError, WIRE_NOT_READY, or a TRANSIENT answer (`conflict`, rummage's own ifRevision race answer, src/ext-host/records.mjs:403) — is reported `{ ok: false, fault: true, error }` and the tick keeps the zone dirty with the 5 s backoff, exactly as for a rejected pass. The pass's serial write carries `base` — the zone row as the pass read it (rummage-ext-store src/lib/repository.mjs:645-656) — so a backup restore does not answer every later write with a review and loop the pass on `conflict` forever.

The rule is ENFORCED by `tests/catch-sites.test.vitest.mjs`: it parses every `.mjs` under `src/` (Vite's exported `parseAst` — never a regex) and requires every try/catch handler, every `.catch(fn)` and every `.then(ok, fn)` rejection handler — reached however they are written (plain, computed `x["catch"]`, a template-literal key, optional chaining, or `.call`/`.apply` — the handler positions: `.catch.call(thisArg, h)` argument 1, `.then.call(thisArg, ok, h)` argument 2, `.catch.apply(thisArg, [h])` element 0, `.then.apply(thisArg, [ok, h])` element 1 — to (a) gate on `isNameParseFailure`/`isWireError` as its first statement, the binding imported from this package's own `src/lib/codec.mjs` (resolved against the importing file — a suffix match is not enough) with no other declaration of the name anywhere in the file (a function, class, variable, destructured const/let, any parameter including a destructured one, or a catch parameter shadows it and fails); (b) always throw — the last statement a throw, and no `return`, `break` or `continue` anywhere in the body; or (c) carry a `// catch-exempt: <reason>` comment directly above the catch, the reason at least three words of at least three LETTERS each. The handler argument of `.catch(...)` and the second argument of `.then(...)` must be an INLINE function — a named reference, a member expression or a conditional fails. The exempted sites are pinned in the test by file and function (adding an exemption is a review-visible test diff), and the broader `isWireError` gate is pinned to the N3 conversion sites plus the reader's master-file decorator. The same file also fails on a RegExp literal used as a property value inside `toMatchObject(...)` anywhere in `tests/` — such an assertion matches anything (vitest 5.1.1), so a message is asserted with `toMatch`.

Known limits, recorded not built: `Reflect.apply`, `.bind`, spread call arguments, and a `finally` that throws are not detected — a handler reached through one of those slips past the checker. The current exemptions are the ones the #59 reviews proved safe: the pass's logger, the pass's per-zone failure report, the removed-zone sweep's classified report, the pass queue's two bookkeeping handlers, the tick's rejection handler, the faulted-zones fold guard, and the data:changed listener's mark-all.

## Known limits

- **The hot-enable pin (tracked in CLDMV/rummage#1196).** If zones is activated inside a client request (a hot enable from the UI), its compile jobs are pinned to THAT client and the serial writes are refused — serials stop persisting until the extension is activated without a caller. In the digby app zones activates `onStartup`, so the pinned path is not taken there; the limit matters for hosts that enable the extension at runtime.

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
