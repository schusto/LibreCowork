# MM JSON Contract — v1.0.0

Status: PROPOSED (card C1). Scope pinned by `docs/design/mm-epic-core.md` §4.
Schemas: `schemas/*.json` (JSON Schema draft 2020-12). Worked examples: `examples/`.
Machine check: `node validate.js` (this directory).

## 1. Purpose

The JSON contract is the boundary both MM products serialize across: ledger rows, page
projections, search requests and responses, lifecycle actions, ingestion batches. It is what
makes "two products, one core" real instead of aspirational.

- **Product A** (standalone MCP, markdown canonical store): adopts the contract by
  serializing/deserializing these shapes at its store boundary.
- **Product B** (LibreChat-native module, document-database canonical store): adopts the
  same shapes at its API/store boundary.

The contract describes the wire shape only. Storage engines, vector engines, transports and
identity models are product concerns and are explicitly out of scope.

## 2. Versioning rule (binding)

- The contract is versioned from day 1. This directory is `v1/`.
- **Breaking changes require a version bump AND a note in `CHANGELOG.md`.** A breaking
  change is: removing a type or field, narrowing a type or enum, making an optional field
  required, changing a field's meaning.
- Additive changes (new optional field, new enum value documented here first) are
  non-breaking within a major version but still get a changelog note.
- **Both products pin a contract version.** Pinning means: the product declares the version
  it implements (e.g. in its package manifest or config), and CI validates the pinned
  version's examples with `validate.js`. A product may implement multiple pinned versions
  during migration; it must not silently drift from any of them.
- Unknown fields: receivers MUST ignore unknown fields (forward compatibility), except that
  producers MUST NOT emit them. v1 schemas are not `additionalProperties: false`, precisely
  so a v1.x producer may add an optional field without a bump.

## 3. Neutrality constraints (inherited from mm-epic-core.md §2)

1. **No storage specifics.** No vector engine, no relational or document database specifics
   appear in any type, field, enum or example. The vector engine and the operational store
   sit behind product-side interfaces; the contract never names one.
2. **No product imports.** The contract never references a product module, framework,
   container, or transport. Products adapt to the contract; the contract never adapts to a
   product.
3. **No personal content.** No names, emails, cities, employer references, or corpus
   assumptions of any real person. All examples use synthetic data (`A. Example`,
   `user@example.org`, `Exampleville`). No language-specific stopword lists: tokenization
   and stopword handling are implementation concerns, language-neutral by contract.
4. **No hardcoded paths or config.** Anything a deployment decides (default provenance
   name, embedder, model tiers) is config, never contract.
5. **LLM-free semantics.** Every type here is serializable without a model call. Where a
   field records an LLM-derived verdict, the contract carries the verdict and its
   verification status, not the prompt.

## 4. Shared conventions

### 4.1 Identifiers

- `id` values are opaque hex strings, 6–32 lowercase hex characters in v1 (the live
  implementations use 12-character truncated digests; the contract constrains shape, not
  algorithm — see 4.2).
- `slug`: `[a-z0-9][a-z0-9-]{0,59}`, the canonical page key.
- `userId`: opaque string, product-defined (never an email requirement; Product B maps its
  platform user id into this field).

### 4.2 id derivation (normative input tuples)

The hash ALGORITHM is an implementation detail (any stable digest). The INPUT TUPLE is
contract-level, so replay is free and byte-identical across products. The canonical
inputs, with `|` as the literal field separator and fields in the order shown:

| Row class | Input tuple | Notes |
|---|---|---|
| conversation-derived lesson row | `conversationId \| lesson` | |
| scope row (person/context statement) | `scope \| lowercase(statement)` | statement lowercased before hashing |
| supersede edge | `supersede \| loserSlug \| lowercase(winnerStatement)` | |
| co-occurrence edge | `cooccur \| a \| b \| conversationId` | `a < b` (sorted slugs) |
| link row | `link \| pairKey` | `pairKey` = sorted `a\|b` |
| link-reject row | `link_reject \| pairKey` | |
| fact-reject row | `fact_reject \| factId \| date` | |
| link-invalidate row | `link_invalidate \| pairKey \| factId` | |
| status-decision row | `status-decision \| slug \| from->to \| date` | |
| slug (person/context page) | `lowercase(subject \|\| statement)` | slug = `slugify(key)[:40]` + `-` + 6-char digest of the key |

Replay rule: re-deriving ids from the same inputs MUST produce the same ids; stores dedupe
by id, so a replayed batch is a no-op.

### 4.3 Timestamps

`valid_from` / `invalid_at` are RFC 3339 timestamps (date-time). `date` fields on bookkeeping
rows are ISO calendar dates (`YYYY-MM-DD`). **Tombstones use `invalid_at`; deletion never
exists — EXCEPT `forget` (MM-119).** A rejected statement is retired by stamping `invalid_at`;
the row and the page survive. A forgotten statement is stamped `lifecycle: "forgotten"` +
`invalid_at` and leaves the live view entirely (no veto; re-suggestion allowed); the ledger
row is never physically deleted (append-only audit), the lifecycle stamp is the deletion.
An absent `invalid_at` means "still valid"; an open end is never backfilled with "today".

### 4.4 Provenance

```json
{ "type": "user | attested | inferred", "name": "optional string" }
```

- `user` — stated by the user in a conversation, not verbatim-attested.
- `attested` — the user's own words, verified against the source transcript.
- `inferred` — derived by the system; never truth, material to summarise.

`name` is optional. **Product A** defaults it via configuration (single local user).
**Product B** leaves it empty and carries `userId` as a separate first-class field on the
row. Neither product's identity model leaks into the other's fields: the contract defines
no default value for `name`, and `userId` is optional everywhere.

## 5. Types

### 5.1 LedgerRow (`schemas/ledger-row.schema.json`)

Append-only row. The ledger is the source of truth; pages are projections of it.

Two row classes:

**(a) Lesson row** (no `kind`, or `kind` absent): carries an entity and a lesson.

| Field | Type | Req | Notes |
|---|---|---|---|
| `id` | string | yes | derived per 4.2, class: conversation-derived |
| `conv` | string | yes | source conversation id |
| `title` | string | no | source conversation title |
| `date` | string | yes | ISO date the row was derived |
| `strong` | boolean | no | derived from a strong signal or user reaction |
| `entity` | object | yes | see below |
| `lesson` | string | yes | the statement in synthesized wording |
| `quote` | string | no | verbatim source quote; attestation discipline requires one for `attested` provenance |
| `provenance` | object | no | per 4.4; when absent, `attested: true` implies `attested` type |
| `attested` | boolean | no | true = user's verbatim words |
| `attested_from` | string | no | who attested (display string, product-configured) |
| `who` | string enum | no | `user` \| `agent` \| `?` — who spoke the quoted line |
| `context` | string | no | surrounding transcript excerpt |
| `tag` | string | no | pipeline label (e.g. `concrete`); open string, products may extend |
| `lifecycle` | string enum | no | `assumption` \| `confirmed` \| `tombstone` \| `superseded` \| `forgotten` |
| `domain` | string enum | no | MM-120: the producing prompt's domain — `personal` (personal-learning) \| `reflection` (agent-improvement) \| `world` (memory-extraction). Stamped at append time by the ingestion loop. Legacy rows carry no domain (the review UI shows them under an 'unsegmented' bucket; never guessed). |
| `domain_provenance` | string enum | no | MM-122: how a LEGACY row got its domain — `scope-inferred` (entity.scope mapping) \| `llm-classified` (the classify-domains backfill verdict). Absent on rows stamped at extraction time. The marker keeps the inference visible and reversible. |
| `valid_from` | RFC 3339 | no | |
| `invalid_at` | RFC 3339 | no | tombstone stamp; never deletion |
| `userId` | string | no | Product B scoping; absent in Product A |

`entity` object:

| Field | Type | Req | Notes |
|---|---|---|---|
| `name` | string | yes | |
| `type` | string | yes | OPEN string (e.g. `task-type`, `tool`, `project`, or a product-configured subject type). The live code hardcodes one personal default here; the contract does NOT: products configure their own type vocabulary. |
| `slug` | string | yes | page key per 4.2 |
| `scope` | string enum | yes | `collaboration` \| `person` \| `context` |
| `subject` | string | no | noun phrase naming what a person/context fact is about |
| `applies_when` | string | no | situation the method applies to |
| `keywords` | string[] | no | |
| `key_files` | string[] | no | |
| `see_also` | array | no | |
| `supersedes` | array | no | lesson TEXT this row supersedes (distinct from page-level supersede edges) |

**(b) Typed bookkeeping row** (`kind` present): graph/lifecycle bookkeeping. Never
model-labelled, never published as a lesson. Full enum (grounded in the live
implementation):

| `kind` | Payload fields | One-line note |
|---|---|---|
| `supersede` | `old`, `new` (slugs), `date`, `attested?`, `attested_from?` | typed page-replacement edge; both pages survive |
| `cooccur` | `a`, `b`, `conv`, `n` | deterministic provenance pair; `a < b`; `n` counts lesson pairs |
| `link` | `a`, `b`, `an`, `bn`, `why`, `date` | page pair approved by the pair check |
| `link_reject` | `a`, `b`, `date` | pair checked and refused (negative cache) |
| `fact_reject` | `fact_id`, `slug`, `date`, `reason` | one fact rejected |
| `fact_forget` | `fact_id`, `slug`, `date` | one fact PHYSICALLY DELETED (text-free audit; no veto; MM-119 CHANGE) |
| `fact_resurrect` | `fact_id`, `slug`, `date`, `attested?` | one tombstone lifted (MM-119) |
| `link_invalidate` | `a`, `b`, `date`, `fact_id` | a fact on one endpoint invalidated the link |
| `status-decision` | `slug`, `from`, `to`, `date`, `source` | additive audit event for lifecycle decisions |
| `alias` | `old`, `new` (slugs), `date`, `why?` | subject-cluster merge: slug `old` is read as slug `new` |
| `alias_revoke` | `old`, `new` (slugs), `date`, `why?` | a wrong alias, revoked by appending (never rewriting) |

The design doc named four kinds (supersede, cooccur, page_decision, fact actions); the live
code additionally carries `link`, `link_reject`, and `link_invalidate`, so v1 enumerates
all seven. (`page_decision` from the design doc corresponds to the live
`status-decision` kind; the enum uses the live spelling.) MM-67 (BE-13) adds
`alias` / `alias_revoke` (person-alias pattern, ported from
mcp/memory/lib/person-alias.js): a wrong alias is corrected by appending a
newer `alias_revoke` row, never by rewriting the older row; the newest verdict
for a pair wins (a later alias legitimately outranks an older revoke, and vice
versa), and readers resolve `old` -> canonical `new` through the live verdicts.

Invariants:

- Append-only; dedupe by `id`; replay is free (4.2).
- A row with `kind` present MUST NOT carry `lesson` (the two classes are disjoint).
- `lifecycle: "tombstone"` rows carry `invalid_at`; the row is never deleted.
- A tombstoned row never resurrects a rejected statement on re-ingestion, and never
  corroborates another fact.

### 5.2 PageProjection (`schemas/page-projection.schema.json`)

The projected page: what a product renders, indexes and serves. Front-matter mirror is
mandatory (the two-layer store contract: canonical content + front-matter mirror).

| Field | Type | Req | Notes |
|---|---|---|---|
| `slug` | string | yes | canonical page key |
| `name` | string | yes | display title |
| `subject` | string | no | subject noun phrase (person/context pages) |
| `type` | string | no | product-configured type vocabulary |
| `scope` | string enum | yes | `collaboration` \| `person` \| `context` |
| `status` | string enum | no | `active` \| `tombstone` — page-level tombstone marker |
| `lifecycle` | string enum | no | `assumption` \| `confirmed` \| `tombstone` \| `superseded` |
| `attested` | boolean | no | |
| `attested_from` | string | no | |
| `facts` | Fact[] | yes | the page's bullets (see below) |
| `see_also` | Link[] | no | typed page links: `type` in `related` \| `supersedes` \| `superseded_by` \| `cooccur`, plus `to`, `why` |
| `sources` | integer >= 0 | yes | count of source conversations |
| `fact_count` | integer >= 0 | yes | count of live facts |
| `updated` | RFC 3339 | no | last (re)publish time; set on every republish (v1.2.0, MM-41) |
| `last_used` | RFC 3339 | no | last genuine usage event (search hit); absent when never observed (v1.2.0, MM-41) |
| `valid_from` / `invalid_at` | RFC 3339 | no | page truth window |
| `front_matter` | object | yes | the front-matter mirror: flat scalar keys plus one `links` block-sequence; must round-trip to the fields above |

`Fact`:

| Field | Type | Req | Notes |
|---|---|---|---|
| `text` | string | yes | the bullet |
| `provenance` | object | no | per 4.4 |
| `quote` | string | no | verbatim source quote |
| `quote_provenance` | string | no | source title + date of the quote |
| `lifecycle` | string enum | no | per-fact lifecycle (a correction tombstones the old fact, attests the new wording) |
| `valid_from` / `invalid_at` | RFC 3339 | no | |

Invariants:

- `front_matter.links` is the single place typed edges live; `see_also` mirrors it.
- Superseded pages keep every fact; they gain `lifecycle: "superseded"` and a
  `superseded_by` link. Both pages survive a supersede.
- A projection is regenerable from ledger rows alone (`sources`/`fact_count` are derived
  counts, never edited by hand).

### 5.3 SearchRequest (`schemas/search-request.schema.json`)

| Field | Type | Req | Notes |
|---|---|---|---|
| `query` | string | yes | natural-language query |
| `limit` | integer 1–10 | no | default product-defined |
| `score_threshold` | number 0–1 | no | semantic-leg threshold; keyword leg is threshold-free |
| `include_superseded` | boolean | no | default false; superseded pages appear only as labelled shadows |
| `filters` | object | no | `scopes?` (entity scope enum), `lifecycle?` (enum), `userId?` (string), `tags?` (string[]) — all product-neutral AND-ed |
| `conversation_id` | string | no | telemetry only; never affects results |

### 5.4 SearchHit (`schemas/search-hit.schema.json`)

A card, not a page: enough to decide whether to open it.

| Field | Type | Req | Notes |
|---|---|---|---|
| `slug` | string | yes | |
| `name` | string | yes | |
| `type` | string | no | |
| `scope` | string enum | no | |
| `lifecycle` | string enum | no | lifecycle mark |
| `attested` | boolean | no | attested mark; attested entries bypass source-count penalties |
| `attested_from` | string | no | |
| `sources` | integer >= 1 | no | corroboration mark; drives the ranking curve (implementation detail: penalise-only, capped at 1) |
| `applies_when` | string | no | |
| `keywords` | string[] | no | |
| `summary` | string | no | short body slice |
| `matched_via` | string enum | yes | `semantic` \| `keyword` \| `semantic+keyword` (fusion provenance) |
| `score` | number | yes | fused score; comparable only within one result list |
| `shadow` | object | no | labelled superseded-loser entry: `loser_slug`, `winner_slug`, `validity?` (built only from present dates) |

Invariants: superseded hits appear only under `shadow` unless `include_superseded` was set;
ranking never drops assumptions, only weights them down.

### 5.5 LifecycleAction (`schemas/lifecycle-action.schema.json`)

| Field | Type | Req | Notes |
|---|---|---|---|
| `id` | string | yes | target entry id (or a distinctive text fragment; resolution is product-side) |
| `action` | string enum | yes | `confirm` \| `reject` \| `correct` \| `refile` \| `supersede` \| `forget` \| `resurrect` |
| `new_text` | string | conditional | required for `correct` (the user's own wording) and `supersede` (the replacing statement) |
| `title` | string | conditional | required for `supersede` (winner page name) and `refile` (target subject) |
| `quote` | string | no | verbatim quote of the user saying it |
| `reason` | string | no | kept on the tombstone for `reject` |
| `attestation` | object | no | `{ type: "user" \| "attested" \| "inferred", name?: string }` — who decided; `attested` when the user's own words are carried in `quote`/`new_text` |
| `date` | ISO date | no | defaults to the acting day, product-side |

Semantics (normative):

- `confirm`: assumption -> confirmed. Two-source rule: >= 2 independent conversations
  confirm; a single source promotes on attestation or recurrence.
- `reject`: tombstone. Row and page retained; `invalid_at` stamped; future re-statements
  are blocked (eternal veto).
- `correct`: old row tombstoned; new wording stored attested (the user's own sentence).
- `refile`: fact is true but on the wrong subject; moved WITHOUT the rejection veto.
- `supersede`: new statement replaces the old page's currency; old page keeps every fact,
  gains `lifecycle: "superseded"` + a typed edge; both pages survive.
- `forget` (MM-119 CHANGE, Erik's ruling 2026-12-17 "I think I want delete"): a fact that is
  factually correct but unwanted, irrelevant, or a sensitive slip (personnummer, address).
  The row is PHYSICALLY DELETED from the ledger (content gone; erasure is not satisfiable by
  hiding a row, and backups/dumps must not carry sensitive slips). A TEXT-FREE `fact_forget`
  audit row is appended (derived fact id + date; the reason never travels). Forget FANS OUT
  across recurrence siblings: all live rows carrying the same statement are deleted. **NO
  veto**: a similar finding in a future conversation MAY be suggested again (the defining
  difference from `reject`). BOUNDARY: the host conversation database is out of scope.
- `resurrect` (MM-119): tombstone review. Users make mistakes; a rejected-on-false-grounds
  fact must be recoverable. The row's own veto is lifted: the tombstone stamp is removed,
  `invalid_at` cleared, lifecycle restored (`confirmed` when the row was attested, else
  `assumption` — it re-enters review), and a `fact_resurrect` audit row is appended. This is
  an OWNER action on a specific row, never an algorithmic re-offer: `tombstoneNeverResurrects`
  gates re-statements, not the owner's decision on their own tombstone.

### 5.6 IngestionBatch (`schemas/ingestion-batch.schema.json`)

Transcript turns -> proposed rows, with verification status. This is the attestation
pipeline's wire shape: nothing is `verified` without a quote check against the source.

| Field | Type | Req | Notes |
|---|---|---|---|
| `batch_id` | string | yes | opaque id of this ingestion run |
| `source` | object | yes | `{ harness?: string, conversation_id: string, title?: string, date: ISO date }` — `harness` is product-neutral (any transcript adapter names itself) |
| `turns` | Turn[] | yes | the transcript turns considered |
| `proposals` | Proposal[] | yes | proposed ledger rows (shape per 5.1 lesson class, minus `id`: the core derives it) |
| `verification` | object | yes | `{ quote_verified: boolean, verifier: string enum, verified_at?: RFC 3339 }` — `verifier`: `verbatim-match` \| `manual` \| `none` |

`Turn`: `{ role: "user" \| "agent", text: string, at?: RFC 3339 }`.

`Proposal`: `{ lesson: string, quote?: string, attested?: boolean, provenance?: object,
entity_hint?: { name, type, scope, subject? }, verification_status: enum }` where
`verification_status` is `verified` (quote matched the transcript verbatim) |
`unverified` (no quote, or quote did not match) | `rejected` (failed the quote check).

Invariants:

- Unproven sources are material to summarise, never truth: `unverified` proposals enter the
  ledger at most as `inferred` provenance, never `attested`.
- Zero-LLM mode: a batch may carry explicit-write proposals only; `verification.verifier`
  is then `manual` or `none`, and `attested` requires a `verbatim-match`.
- Re-running the same batch is free (ids re-derive identically, 4.2).

### 5.7 PromptRevision (`schemas/prompt-revision.schema.json`)

Append-only per-user prompt revision (MM-38 / card BE-1). The per-user prompt
store persists one revision per change; "current effective prompt" for
(userId, slot) is the revision with the highest `seq` whose `validFrom` is at
or before now. There is no update or delete path: a correction is a new
revision.

| Field | Type | Req | Notes |
|---|---|---|---|
| `userId` | string | yes | the owning user; scoping is mandatory, no userId-less access path |
| `slot` | string enum | yes | `memory-extraction` \| `agent-improvement` \| `personal-learning` |
| `text` | string | yes | the prompt text of this revision (non-empty) |
| `validFrom` | RFC 3339 | yes | the revision takes effect at this instant; a future `validFrom` is stored but not yet current |
| `seq` | integer >= 0 | yes | per-(userId, slot) sequence; `0` is the lazy seed row, appended revisions increment |
| `createdBy` | string enum | yes | `seed` (lazy per-user seed from the generic defaults) \| `admin` \| `user` |

Invariants:

- Append-only: no revision is ever updated or deleted; history is the trail.
- A `seed` revision carries the generic default text; it is reported as the
  default by readers, never as a user override.
- The hash of the effective text (sha256, implementation-defined input
  encoding) is what consumers key memoisation on; the contract carries the
  text, not the hash (LLM-free semantics, §3.5).
- Product A has no per-user prompt store; the type exists for Product B's
  store boundary and for any future product that adopts it.

## 6. Worked examples

`examples/<type>.product-a.json` and `examples/<type>.product-b.json` — one per type per
product, 12 files, plus `prompt-revision.product-b.json` (MM-38: Product B only, 13 files).
Product A examples omit `userId`, carry a config-default provenance
`name`. Product B examples carry first-class `userId`, omit provenance `name`. All data is
synthetic.

## 7. Conformance

A product conforms to this contract if:

1. Every example in `examples/` validates against the corresponding schema
   (`node validate.js`, exit 0).
2. The product's own serialization round-trips through these schemas (validate on write,
   validate on read).
3. The pinned version is declared and its changelog entry is present.
