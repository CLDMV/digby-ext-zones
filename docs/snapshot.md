# The compiled snapshot

The zone compiler (`src/lib/compiler.mjs`) turns one zone value plus its rrset values — the record shapes of CLDMV/digby#14, already parsed by the reader — into a single immutable snapshot: `{ zone, kind, disabled, serial, fingerprint, defaultTtl, soa, variants }`, deeply frozen, shaped for the server's authoritative lookup. The server consumes it through `self.server.snapshot.zones.set`. This document is the shape contract; the compiler is its implementation.

Compilation is pure: no I/O, no rummage calls, no filesystem. One call, `compileZone(zone, rrsets, previous, { now?, preview? })`, returns the snapshot or throws one `ZoneError` (codes below). `previous` is the zone's previous snapshot (or null on first compile) and drives the serial. `now` pins the clock for the `date` serial policy; production uses the real clock. `preview: true` (the r4 review's M8 — the record writes' validation mode) relaxes ONLY the completeness checks: a missing apex SOA compiles against the stand-in, the apex NS is required in NO variant, and a secondary whose transfer has not brought its SOA is not refused — every content, kind and shape rule still runs in every variant, and the compiled variants are returned for discard (the verdict is the refusals). The served compile never passes it.

## The record-level views model (CLDMV/digby#64)

Every zone exists in every view. `zone.views` is gone: the compiler never reads it, and a stored row that still carries it is ignored (`zoneValueOf` drops the field; the row loses it on its next write). The snapshot's per-view content is the **`variants`** map:

- **`all`** — built from the view-null rrsets only. It is what the server serves when the client's view has no variant of its own (`variants[V] ?? variants.all`), so it is always present, even for a zone whose rrsets are all tagged.
- **one variant per distinct tag** — the tags its rrsets carry, each built with the override below. The tags are exactly what the rrsets carry: a tag no live view has still compiles (views' `check` reports it `DANGLING_ZONE_VIEW` — zones cannot see views' records), and a tag an rrset carries but no view names is inert data the server never selects.

An rrset's `view` only has to match the view-name grammar (ZR-1, below) and never be `all`. The old rules that tied tags to a zone list — tag-must-be-listed, the can't-drop-a-tagged-view rule, the `forward.views` subset rule, the import's `views` option and export's `VIEW_REQUIRED` — are gone.

**The apex NS must have a view-null rrset (ZR-5).** A content-bearing zone with any apex NS must have a view-null apex NS rrset: the `all` variant is always built, and if tags alone carried the apex NS, every view without its own data would stop serving the zone. A tagged apex NS may override the view-null one in its variant (the override below), but is never the only apex NS. The rule is refused at write time through the preview — which otherwise relaxes only the apex NS completeness — and at compile, enabled or disabled.

## Shape

```js
{
  zone: "example.com.",         // the zone name in the codec's form (absolute, trailing dot), case kept
  kind: "primary",              // primary | secondary | forward | stub
  disabled: false,              // true => variants is {} and soa is null (below)
  serial: 2026112201,           // this compile's serial (the SOA serial to serve)
  fingerprint: "…",             // this compile's whole-content fingerprint — a sha-256 DIGEST, 64 hex characters
                                //   (below; the persisted compile pass writes it beside the serial so a restart
                                //   compares against it)
  defaultTtl: 3600,             // zone.defaultTtl, or 3600 when the zone has none
  soa: {                        // the apex SOA, synthesized from zone.soa (see "The SOA")
    ttl: 3600, records: [ /* the zone.soa rdata value */ ], source: "manual", comment: null
  },
  variants: {
    "all": { nodes: { … } },    // the view-null rrsets; always present
    "<view name>": { nodes: { … } } // one entry per distinct tag, sorted by name
  },
  stripped: {                   // the non-LAN copies (below), or null when the zone holds no private address
    "all": { nodes: { … } },
    "<view name>": { nodes: { … } }
  },
  privateAddresses: "local",    // the zone's setting: "local" | "everyone"
  visibility: {                 // the §10.5 report: the locked settings, or `auto` derived (see "Zone visibility")
    setting: "local", effective: "private", reason: "AUTO_ALL_PRIVATE", detail: "all 1 address records are private"
  },
  held: "outside",              // ONLY when nobody can say whether the zone is private (see "Zone visibility")
  aside: [ /* … */ ]            // ONLY when records are set aside (see "Records that are set aside")
}
```

A variant entry is `{ nodes }`, and a node is:

```js
"<name>": {              // node keys are case-folded absolute names (see "Name keys")
  ent: false,            // empty non-terminal: the name exists, carries no records
  delegation: false,     // zone cut: a non-apex name with an NS rrset
  glue: false,           // the name lies strictly below a zone cut in this variant
  rrsets: {
    "<type>": {          // the rrset's type NUMBER as a decimal object key (see "Type numbers")
      ttl: 3600,         // explicit ttl, else the zone's defaultTtl
      records: [ /* codec-parsed rdata values, in input order */ ],
      source: "manual",  // manual | machines | transfer | acme
      comment: null,     // first non-null comment among the merged rrsets
      glue: true         // ONLY on A/AAAA at a delegation name
    }
  }
}
```

A variant entry is `{ nodes }` — the compiled content one view serves — and so is a `stripped` entry: the same shape with the private addresses taken out (see "Private-address protection and the stripped copies"). Per-type rrset entries appear under the rrset's type number as a decimal object key — `rrsets["1"]` is the A entry, `rrsets["2"]` NS, `rrsets["5"]` CNAME, `rrsets["12"]` PTR, and so on (the constants are the wire extension's `TYPE`, reached through the seam `src/lib/codec.mjs`; an object key is necessarily the number's decimal string). Types are numeric end to end: the rrset value's `type` field is a non-negative integer ≤ 65535 straight from the codec's `parseRecord`, and mnemonics are presentation-only (`typeToString`). Node keys and the variant map are plain frozen objects (not `Map`s) so snapshots stay JSON-dumpable for the history drawer.

### Name keys

Node keys are lowercase absolute names: the codec's canonical form (`formatName(parseName(name))`, escape-normalized) with ASCII case folded. For ordinary names that is simply the lowercase name (`app.example.com.`). The server lowercases a query name the same way before lookup, so a snapshot lookup is a plain property read. The zone name itself is stored on `snapshot.zone` in the codec's form, `formatName(parseName(name))`, with its case kept (`my home.` is `my\032home.`); only the keys are folded. The server checks that the key of a pushed zone is the folded `snapshot.zone`, so a name written some other way would get the whole push refused.

### The SOA

The SOA belongs to the zone value (`zone.soa`, one rdata value), never to an rrset: the compiler ignores any SOA-typed rrset on input and synthesizes the apex SOA from `zone.soa` — ttl `zone.defaultTtl` (or 3600), `records: [zone.soa]`, `source: "manual"`. The same frozen object is placed in `snapshot.soa` and in every variant's apex node under the SOA type number (the same decimal-key rule as every rrset). `snapshot.serial` is the serial to serve; the server writes it into the SOA rdata's serial field when encoding answers — the rdata value in the snapshot keeps whatever serial it was parsed with.

## A worked example

Input — a primary zone whose rrsets carry a `lan` tag, a delegation with glue, a wildcard, an empty non-terminal, and a manual record scoped to `lan` over a machines record that serves every view:

```js
const zone = {
	name: "example.com.",
	kind: "primary",
	soa: { mname: "ns1.example.com.", rname: "host.example.com.", serial: 2026120100, refresh: 7200, retry: 900, expire: 1209600, minimum: 3600 },
	serialPolicy: "date",
	defaultTtl: 3600,
	disabled: false
};

const rrsets = [
	{ zone: "example.com.", name: "example.com.", type: 2, view: null, ttl: 86400, records: [{ target: "ns1.example.com." }, { target: "ns2.example.com." }], source: "manual" },
	{ zone: "example.com.", name: "gw.example.com.", type: 1, view: null, ttl: null, records: [{ address: "192.0.2.1" }], source: "manual" },
	{ zone: "example.com.", name: "app.example.com.", type: 1, view: "lan", ttl: 300, records: [{ address: "192.0.2.2" }], source: "manual", comment: "app box" },
	{ zone: "example.com.", name: "app.example.com.", type: 1, view: null, ttl: null, records: [{ address: "198.51.100.9" }], source: "machines" },
	{ zone: "example.com.", name: "sub.example.com.", type: 2, view: null, ttl: 86400, records: [{ target: "ns1.sub.example.com." }], source: "manual" },
	{ zone: "example.com.", name: "ns1.sub.example.com.", type: 1, view: null, ttl: 86400, records: [{ address: "192.0.2.53" }], source: "manual" },
	{ zone: "example.com.", name: "*.labs.example.com.", type: 1, view: null, ttl: null, records: [{ address: "203.0.113.100" }], source: "manual" },
	{ zone: "example.com.", name: "deep.labs.example.com.", type: 1, view: null, ttl: null, records: [{ address: "203.0.113.101" }], source: "manual" }
];
```

Output — `snapshot.variants` is `{ all, lan }` (the tags the rrsets carry):

```
variants.all.nodes                    (what a view with no tags here — tailnet, say — serves)
"example.com."                       apex: SOA (synthesized) + NS, ent:false delegation:false glue:false
"gw.example.com."                    A ttl 3600 (defaultTtl — the rrset's ttl was null) [192.0.2.1]
"app.example.com."                   A ttl 3600 [198.51.100.9] source "machines" — the view-null record
"sub.example.com."                   NS, delegation:true — the zone cut
"ns1.sub.example.com."               node glue:true (below the cut); A carries no rrset-level glue flag, ttl 86400 [192.0.2.53]
"*.labs.example.com."                A ttl 3600 [203.0.113.100] — stored literally; matching is the server's job
"labs.example.com."                  ent:true, rrsets:{} — empty non-terminal (deep.labs has records)
"deep.labs.example.com."             A ttl 3600 [203.0.113.101]

variants.lan.nodes                   (the override: the lan-tagged record replaces the untagged one)
"app.example.com."                   A ttl 300 [192.0.2.2] source "manual" comment "app box"
…everything else as in all
```

Notes the example shows:

- **`app` in `lan` holds ONLY the lan-tagged record.** The override (below) is the most specific match winning: the tagged A replaces the untagged machines A in `lan`, and every other variant serves the machines record.
- **`gw`'s ttl is the zone default.** The rrset said `ttl: null`.
- **`ns1.sub` is glue, not an empty non-terminal.** Names at or below a cut are never ENTs — the child zone owns that name space.
- **`sub`'s NS rrset is served** (delegation NS); the A at `ns1.sub` is marked `glue: true` and must not participate in normal answer synthesis — the server offers it only in the referral's additional section.

## Per-variant compilation

Each variant compiles independently. The `all` variant is built from the view-null rrsets; a tagged variant is built from its own tagged rrsets plus the view-null ones, with the override applied. An rrset tagged `view: "lan"` lands only in `lan`; one tagged `view: null` lands in every variant.

## The override: the most specific match wins (CLDMV/digby#64 §10.3)

In a variant V, at one owner, let T be the rrsets tagged V and U the view-null ones:

1. **A tagged CNAME replaces ALL of U in V.**
2. **Otherwise, when T is non-empty and U holds a CNAME, the untagged CNAME is dropped in V** — the other untagged types stay.
3. **Otherwise the override is per type: a tagged type replaces only the untagged rrset of the same type** — whatever its source (the tagged record is the more specific match, the issue's decision) — **and the other untagged types stay.**
4. **Manual-over-sourced then runs inside the surviving tag:** within one (owner, type) group — every entry in it carries one tag after the override — a `manual` rrset drops the `machines`/`transfer`/`acme` rrsets carrying the same tag.

This replaces the old tagged-and-null merge. It is the split-horizon primitive: a tagged A beside an untagged CNAME compiles (the view sees the A, every other variant the CNAME), and so does a tagged CNAME beside an untagged A. The principle, in views' words: the more specific match decides, never a union — the same idea as views' longest-prefix rule.

So:

- a tagged A next to an untagged CNAME: V serves the A, every other variant the CNAME;
- a tagged CNAME next to an untagged A: V serves the CNAME, every other variant the A.

## Refusals

Every refusal throws `ZoneError` — the package's own error type (`src/lib/errors.mjs`), extending `Error` directly, NOT the wire's `WireError` — carrying `code`, `message`, and `zone` / `owner` / `view` / `type` context; a wire failure underneath a refusal arrives as the standard `cause`. Codes:

| Code | Refuses |
|---|---|
| `BAD_ZONE` | a malformed zone value: missing/invalid name or kind, a bad `defaultTtl`, a required block by kind missing (`secondary.primaries[]` for a secondary or stub zone, `forward.to[]` for a forward zone), a block the kind does not use (a `secondary` block on a primary or forward zone, a `forward` block on anything but a forward zone — the r4 review's nit; a kind change drops the old block in the same write), a `soa` on a forward or stub zone, a forwarder or primary address that is not an IP literal (optionally with a port; a bracketed IPv4 and an IPv6 zone id are refused — the r4 review's nit) |
| `NOT_TRANSFERRED` | an ENABLED secondary zone whose transfer has not brought its `zone.soa` yet — the completeness gate for a secondary (nothing is served until then; a write allows it through, like the apex NS) |
| `KIND_HAS_NO_DATA` | any rrset in a forward or stub zone — those kinds carry no record content |
| `BAD_SERIAL_POLICY` | `serialPolicy` is neither `"date"` nor `"increment"` |
| `APEX_SOA_REQUIRED` | an enabled zone with no `zone.soa` rdata |
| `APEX_NS_REQUIRED` | an enabled zone with no NS rrset at its apex (in any variant — each needs it) |
| `APEX_NS_TAGGED_ONLY` | (ZR-5, CLDMV/digby#64) a content-bearing zone with any apex NS but no view-null apex NS rrset — a tagged apex NS may override the view-null one in its variant, but is never the only apex NS. Refused at write time through the preview (which otherwise relaxes the apex NS completeness) and at compile, enabled or disabled |
| `BAD_OWNER` | an rrset whose name does not parse, is not inside the zone, claims a different zone, or is missing |
| `BAD_TTL` | a ttl that is neither null/absent nor a non-negative integer (on the rrset or `zone.defaultTtl`) |
| `BAD_VIEW` | (ZR-1/ZR-2, CLDMV/digby#64, the list made required by the M6 amendment) an rrset tagged a name that does not match the view-name grammar, or tagged `all`; a view-list entry (`forward.views`, or a stub's `secondary.views`) that is not a view name, is `all`, is `*` beside other entries, or appears twice; a forward or stub zone whose list is missing |
| `BAD_SOURCE` | a source outside `manual`/`machines`/`transfer`/`acme`, or (`view.resolve`) a record another extension writes |
| `BAD_RECORD` | an rrset with no records, a non-array `records`, a `type` that is not a number in 0-65535, or not an object |
| `BAD_WILDCARD` | a `*` anywhere but the owner's first label, or an NS rrset at a wildcard owner (a wildcard cannot delegate, RFC 4592 section 4.2; the answer's field is `type`) (see the wildcard rule) |
| `CNAME_AT_APEX` | a CNAME at the zone apex |
| `CNAME_COEXISTENCE` | a CNAME beside any other data for the same name in the same variant — judged AFTER the override (ZR-6) |
| `CNAME_MULTIPLE` | more than one CNAME record for the same name in the same variant |

One `ZoneError` code is not a content refusal: `WIRE_NOT_READY` is thrown when a call reaches the wire before the root leaf's `activate()` captured the wire surface (`setWire`, `src/lib/codec.mjs` — the test setup captures a fake).

### The view-name grammar (ZR-1/ZR-2)

A tag or view-list entry (`forward.views`, or a stub's `secondary.views`) is a view name per the grammar digby-ext-views' `src/lib/names.mjs` defines (the regex is duplicated in the compiler with the source named): 1–32 characters, a lowercase letter first, no trailing hyphen. `all` is never a tag or a list entry — it is the all-variants key. `*` is a list entry only standing alone: `["*"]` means every recursion-on view; beside any other entry it is refused. Uppercase is refused, not folded.

### The wildcard rule

A `*` may appear ONLY as the sole character of the owner's first label — the ordinary `*.example.` form, one or more labels below the apex. Refused: a `*` in any other label (`foo.*.example.`), a `*` inside a label (`ab*d.example.`), and any second `*` anywhere. The zone's own labels are checked too, so a zone named `a.*.example.` can hold no records. Escapes do not hide a star: the name parser decodes `\*` and `\042` to the byte 0x2a before the rule runs, so they are the wildcard like any other `*`. Wildcard nodes are stored under their literal name; expanding `*` against query names is the server's lookup, not the compiler's. A wildcard cannot delegate: an NS rrset whose owner's first label is a lone `*` is refused `BAD_WILDCARD` with the answer field `type`, whatever its view tag, ttl or source (RFC 4592 section 4.2 leaves a wildcard delegation undefined, and the engine would answer SERVFAIL for every name it matches). Put the NS records on the subdomain's own name instead. Every other type stays allowed at a wildcard, and so does the apex NS of a zone that is itself named `*.example.` (RFC 4592 section 4.1): that is no delegation.

### The CNAME rules

RFC 1034 exclusivity, per variant, checked on the MERGED data — after the override (ZR-6), so the override decides which of a tagged and an untagged record a variant serves before the exclusivity judges what is left: a name in a variant may carry at most one CNAME record and nothing else beside it. The exact rule, in the order checked:

1. CNAME at the apex — refused, full stop (`CNAME_AT_APEX`).
2. More than one CNAME record for a name in a variant — refused (`CNAME_MULTIPLE`). This catches both two CNAME rrsets (e.g. a manual and a machines one that merge inside one tag) and one rrset carrying two CNAME records.
3. A CNAME beside any other rrset type for the same name in the same variant — refused (`CNAME_COEXISTENCE`).

**No DNSSEC exception.** The compiler sees only rrset values; RRSIG/NSEC/etc. come from the `dnssec` subsystem and are not inputs here. So the rule refuses a CNAME beside ANY other compiled rrset, with no type exception — and the compiler makes no claim about coexistence with types it cannot see. If DNSSEC records ever become compiler inputs, rule 3 gains the RFC 4035 carve-outs explicitly.

## Private-address protection and the stripped copies (CLDMV/digby#64 §10.4)

**`privateAddresses: "local" | "everyone"`** (the zone's setting, default `"local"`): with `"local"`, private A/AAAA records — and the private addresses in SVCB/HTTPS `ipv4hint`/`ipv6hint` — only go to LAN clients. When the zone holds at least one private address, every variant gets a **stripped copy** (`stripped[V]`, the same `{ nodes }` shape): private A/AAAA records removed — only the private records inside a mixed rrset — SVCB/HTTPS hints REWRITTEN not dropped (a private address out of the hint, an emptied hint param gone, and its key dropped from `mandatory` with `mandatory` itself dropped when nothing it names survives — a record the wire would refuse to encode), an owner left with no data dropped (it answers NXDOMAIN unless it has children, then it is an empty non-terminal), and the delegation, glue and empty-non-terminal derivation run again on the stripped content. CNAME, MX, SRV and NS targets are names, never rewritten. No private address, or `"everyone"`: `stripped` is null.

Private means the codec calls the address private (the standard private ranges, always), or the record's wire bytes fall inside a `privateRanges` entry, the list the app pins as zones' `privateRanges` setting, matched by the masked-prefix byte compare over the wire codec's own A/AAAA parse. The list only adds. An address in `::ffff:0:0/96`, `64:ff9b::/96` or `2002::/16` is judged by itself and by the IPv4 address inside it; `64:ff9b:1::/48` is always private.

## Records that are set aside (CLDMV/digby#77)

With `aside: true`, which the persisted compile pass gives (a caller of `zones.compile` may too; nothing is stored then), a stored record that a rule refuses no longer refuses its zone. It is set aside: not served, not deleted, listed with its reason, and the rest of the zone compiles. Faults of the zone itself (its value, no SOA, no NS stored at all, an apex NS only under tags, records in a forward or stub zone) are refused as without it, and a fault that isn't about a record (the wire not being ready, for one) is thrown on.

**A record that is set aside keeps its place.** It still hides what it hid, still counts for the zone's privacy, and its name still exists. The name and type it would be served under are closed in each variant where it would have been, the good rows of the same name and type included, and the node carries a mark:

```js
aside: { types: [16], rest: false, below: false }  // only on a node with something closed
```

`types` are the closed types, which answer an error; `rest` says every type the node has no data for does too (a CNAME, or a row whose type can't be read; not for a CNAME at the zone's own name); `below` says every question at or below the name does (an NS that isn't the zone's own). A tag that isn't a view name (`Lan`) closes its type in `lan` too and hides the untagged record there, unless a good record of that type, or a good CNAME, is tagged `lan`; a tag that can't be a variant counts as untagged. The marks are part of the fingerprint, so setting a record aside and repairing it each bump the serial once.

The stripped copies carry the marks, with two exceptions: a closed A or AAAA stays only if one of its addresses is known and public, and a row whose type can't be read leaves no mark. The copy is also made when an address can't be read.

The snapshot's `aside` lists one entry per row, sorted by `id`: `{ id, owner, type, view, source, code, message, field, where, beside? }`, the stored values as they are. `where` names the variants in which the row closes something, and is empty when it closes nothing (hidden, no name in the zone, a bad SOA-typed row). `beside` lists the good rows not served because of it, `{ id, owner, type, view, source, where }`. A disabled zone's snapshot carries the list too.

A zone with records set aside is not to be handed out to a secondary: a zone transfer can't say "this name has an error", and the secondary would answer that the name doesn't exist. That belongs to the transfer extension's design; nothing is built for it here.

## Zone visibility (CLDMV/digby#64 §10.5)

The snapshot carries `visibility: { setting, effective: "all" | "private", reason, detail }`, derived on every compile — the locked settings (`LOCKED_PRIVATE` / `LOCKED_ALL`), or `auto` reading the address summary of the variants after the override (every A and AAAA, glue included, plus the SVCB/HTTPS hints; targets never followed):

| reason | effective | detail |
|---|---|---|
| `AUTO_PROTECTION_OFF` | all | — (`privateAddresses` is `"everyone"`) |
| `AUTO_NO_ADDRESSES` | all | — (no address records: names only) |
| `AUTO_HAS_PUBLIC` | all | the owner of the first public address that was entered by hand or transferred, and the record that carries it; a device's address never makes a zone visible |
| `AUTO_ALL_PRIVATE` | private | the count: "all 12 address records are private", or "all 12 address records are private or belong to devices" when one of them is public |
| `AUTO_UNKNOWN` | all, with `held: "outside"`; private for a disabled zone | — (nobody can say, see below) |

**What counts.** A record that is set aside still counts: the addresses of every row left after the override, closed or not, and those of rows with no name in the zone. A private address of such a row counts as private. A public one of a row outside the zone that was entered by hand or transferred, when no address inside the zone makes it visible, counts as "can't say"; so does an A, AAAA, SVCB or HTTPS value, or a type, that can't be read in a closed or outside row, unless it came from a device or another source that never makes a zone visible and another address is known. If somebody can't say, no address makes the zone visible and the zone is `auto` with `privateAddresses: "local"`, the snapshot gets `held: "outside"` and `visibility.effective: "all"` with `AUTO_UNKNOWN`: LAN clients are answered, the server holds the zone for everyone else. A disabled zone gets no `held`, so there it is `"private"`, or clients outside the LAN would learn that the zone exists.

Forward and stub zones derive `auto` from where they send queries (`forward.to` / `secondary.primaries`, `host:port` and `[v6]:port` split before the match): all private makes the zone private, any public makes it visible. A secondary derives from its transferred content, like a primary. A non-LAN client sees a private zone as absent — the closest visible enclosing zone answers, otherwise REFUSED with no SOA; never an apex NXDOMAIN, which would carry the zone's SOA and be cached negatively (the server implements this). The compile pass logs each change of effective visibility with its reason against the in-memory previous snapshot (after a restart the first compile logs the current state as "initial"), and `check` and the zone list chip report the same derivation. The serial and the fingerprint cover `variants` only: the stripped copies and a `privateRanges` change bump nothing (§10.10).

## Serial

The zone has ONE serial — its SOA's — bumped only when some variant's content changed. Content means the set of `(name, type, ttl, records)` tuples in the variant; comments do NOT count, and neither do the derived markers (delegation/glue/ENT), which are functions of the records. Comparison is over a canonical fingerprint (object keys sorted, bytes as byte sequences), so equal content is equal regardless of property order. A variant added or removed counts as a change. Unchanged content keeps the previous serial exactly — a recompile that changes nothing ships no bump.

The comparison's anchor is the zone's whole-content fingerprint (`snapshot.fingerprint`): a sha-256 hex digest of the canonical content string — every variant's fingerprint, in variant order (the r3 review's M6: a fixed 64 characters whatever the zone holds, so the persisted field no longer carries the zone's whole text and history does not grow by the zone's size per change). The persisted compile pass writes it onto the zone record beside the serial, and the NEXT compile — a restart among them, where no snapshot is held in memory — compares the fresh digest against what was persisted: an unchanged zone keeps its serial across boots, not only within one host's lifetime. (Without a persisted fingerprint — a first compile — the previous snapshot's per-variant fingerprints are the anchor; with neither, the compile counts as changed.) The SOA's own `serial` field is excluded from the fingerprint: the server fills it in when the SOA is served or exported, so a value the compile never serves must not bump the zone's serial.

Policies (`zone.serialPolicy`, default `"date"`):

- **`date`** — RFC 1912 `YYYYMMDDNN` (UTC). If the previous serial's day part is today, `NN` increments; at `NN` 99 it rolls to tomorrow's day part at `01`. Otherwise the day starts at `01`. A monotonic guard runs last: a candidate at or below the previous serial (a clock stepped back, or a serial left over from an increment era) becomes `previous + 1`.
- **`increment`** — `previous + 1`, never below the previous by construction; `1` with no previous.

First compile (no previous snapshot): `date` → today at `01`, `increment` → `1`. An unchanged compile with a previous snapshot returns that snapshot's serial unchanged; only a first compile computes a fresh base.

**Nothing is deployed, so the model change needs no migration** (CLDMV/digby#64): the first compile after it rebuilds every zone's variants, so each content-bearing zone gets one serial bump.

## Forwarding and stub zones (the Q4 decision, reshaped by CLDMV/digby#64)

A `forward` or `stub` zone compiles to its FORWARDING SHAPE, not a per-variant snapshot — ONE entry:

```js
{
  zone: "example.net.",
  kind: "forward",              // or "stub"
  disabled: false,
  fingerprint: "…",             // over the canonical shape, so a forwarder or filter change moves it without a serial bump
  forward: { to: ["192.0.2.53:5353"] },   // a forward zone; a stub zone carries `stub: { primaries: [...] }`
  views: "*",                   // the stored list is ["*"] — every recursion-on view
  // or: views: ["lan", "tailnet"],   the names array as stored
  // or: views: [],                   the list is empty — the zone forwards for nobody
  visibility: { … }             // the §10.5 report, derived from where the zone sends queries (see "Zone visibility")
}
```

A stub zone carries `stub: { primaries: [...] }` instead of `forward`, and its list rides on `secondary.views` (the M6 amendment: a forward zone's `forward.views` and a stub's `secondary.views` are REQUIRED arrays; a plain secondary carries none). No `serial` (the zone owns none; the compile pass writes no serial for these kinds and `serialPolicy` is ignored), no `soa`, no `defaultTtl`, no `variants`. `views` is the LIST the server applies on top of the recursion check: a forward or stub zone is used only for a client whose classified view has effective recursion on and, when `views` is a names array, only when that view is in it — `"*"` means every recursion-on view, `[]` means the zone forwards for nobody, and every other client gets REFUSED (the server takes recursion from the classify result; zones cannot see views' flags).

`forward.to[]` / `secondary.primaries[]` are required (every zone, enabled or disabled) and each entry is an IP literal, optionally with a port (`192.0.2.53:5353`, `[::1]:5353`, port 1-65535) — a bracketed IPv4 and an IPv6 zone id are refused. A zone carries only the blocks its kind uses: a `secondary` block on a primary or forward zone, or a `forward` block on anything but a forward zone, is refused `BAD_ZONE` on that field — a kind change drops the old block in the same write. `forward.views` (a forward zone) and `secondary.views` (a stub zone) are REQUIRED arrays (ZR-2, the M6 amendment) carrying grammar-valid view names, never `all`, no duplicates, `*` standing alone (`["*"]`), `[]` allowed; `secondary.views` on a plain secondary is refused. A create of a forward or stub zone with no list is normalized to `["*"]`, a kind change to one gets `["*"]` the same way, and an update cannot remove the list (ZR-2a) — all `BAD_VIEW` on the list's field when refused. The zone carries NO rrsets: any record in a forward or stub zone is refused `KIND_HAS_NO_DATA`, a `soa` on the zone value is refused `BAD_ZONE`, and a `dnssec` on one is refused `BAD_ZONE` on the `dnssec` field (the boolean for now — the ref shape waits for digby-ext-dnssec). A secondary zone compiles like a primary once its transfer has brought the SOA; until then an enabled secondary refuses `NOT_TRANSFERRED` — the one completeness gate the served compile raises that the write's preview relaxes (beside the apex NS).

## Disabled zones

`zone.disabled: true` compiles to `{ zone, kind, disabled: true, serial, fingerprint, defaultTtl, soa: null, variants: {}, stripped: null, privateAddresses, visibility }` — the same §10.9 surface as the enabled snapshot with no content (the fingerprint the empty content's — the digest of the empty canonical string), marked, not excluded, so the server's snapshot surface stays uniform and serves nothing from it. The visibility is still derived from the zone's content (a property of the zone, whatever `disabled` says — the derivation reads the content-blind variants, whose stored-string records the summary parses), and `privateAddresses` rides as the zone's setting; `stripped` is null, there is no content to strip. A DISABLED forward or stub zone carries none of the serial side: `{ zone, kind, disabled: true, fingerprint, forward | stub, views, visibility }` — those kinds own no serial, disabled included (the r4 review's should-fix 1), and the pass writes their fingerprint only. The zone value is still validated (a malformed zone is malformed either way), and so are its rrsets and the per-variant content rules (CNAME exclusivity on the merged data): only the COMPLETENESS rules — the apex SOA and NS — wait for the zone to be enabled, because a zone is built record by record and a disabled one may be half-built. The serial stands still at the previous snapshot's, or at the policy's base on first compile.

## Freezing

The snapshot is deep-frozen: every object and array (nodes, rrsets, records arrays, rdata values) is `Object.freeze`d, shared across variants where the value is shared (the apex SOA is one frozen object in every variant). Two caveats:

- Compiling freezes the caller's rdata values too — they become part of the snapshot. Reusing the same parsed values across recompiles is fine (freezing is idempotent); mutating them afterwards is not.
- `Uint8Array` rdata (TXT character-strings and the like) is left UNFROZEN — `Object.freeze` on a typed array with elements throws ("Cannot freeze array buffer views with elements"), so the deep freeze skips array-buffer views rather than refusing every zone that carries TXT, DS, SSHFP or generic `\#` rdata. The arrays' identity is still shared, not copied; treat them as read-only by convention, as the codec already does.

## Reverse zones

Reverse zones compile like any other: `2.0.192.in-addr.arpa.` and `100.51.198.in-addr.arpa.` with PTR rrsets (view-null for all variants, typically) and their own SOA + apex NS. Nothing in the snapshot knows or cares that they are reverse zones; per-variant snapshots and every rule above apply unchanged.
