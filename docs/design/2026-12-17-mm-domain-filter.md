# MM-120: the domain filter (personal / reflection / world)

**Date:** 2026-12-17
**Card:** MM-120 (`bvgr3df9ypqcor90s2vsmdwa`), project MM, priority high
**Status:** implemented, tests green, awaiting Erik's container rebuild

---

## 1. The ask

Erik, 2026-12-17: the review UI filters on status, lifecycle and freshness only.
He wants a filter aligned with the extraction prompts — "personal, work,
learnings" — and asked for naming suggestions. After discussion he locked:

- **Field name: `domain`** (not "segment": it collides with nothing; rows
  already use `scope`, `kind`, `type`, `status`, `lifecycle`).
- **`personal`** — the personal-learning prompt: facts about the user.
- **`reflection`** — the agent-improvement prompt: the system reflecting on
  how it works. ("agent reflection" shortened; the work-graph pages call
  these "Retrospective on learnings".)
- **`world`** — the memory-extraction prompt: the prompt's own word, "facts
  about the user's world". ("work" was rejected as too narrow.)
- **`unsegmented`** — legacy rows that were never stamped. Never guessed:
  inference dressed as data. They age out.

And the binding rule: **this goes into specs and requirements, not only a
kanban card.**

## 2. Requirements

1. Every extracted row records WHICH prompt produced it, stamped at append
   time. The ingestion loop knows the producing pass; the row carries the
   domain from the first write.
2. Legacy rows (no domain) are shown under `unsegmented`, never backfilled
   by heuristic. A backfill would be inference presented as data.
3. The review UI offers the domain as a first-class filter, with counts,
   alongside the lifecycle pills.
4. A page can hold facts from several domains; the page projection carries
   the SET (`domains`), and the filter matches membership.
5. Contract v1 is amended in the same change (§5.1 + both schemas), so
   future work stays consistent.

## 3. The mapping

| Domain | Prompt slot | What it is |
|---|---|---|
| `personal` | personal-learning | Facts about the user: preferences, family, health |
| `reflection` | agent-improvement | Lessons about how the assistant should work |
| `world` | memory-extraction | Durable facts about the user's world: projects, tools, corrections |

## 4. Implementation

- **`ingest-loop.js`**: `proposalToRow(proposal, batch, domain)` stamps
  `domain` when it is one of the three. Call sites: standalone extraction
  -> `world`; the agentImprovement pass -> `reflection`; the
  personalLearning pass -> `personal`; the combined call's extraction
  section -> `world`, personal section -> `personal`. An invalid domain is
  never stamped.
- **`store.js`**: `listPages` gains a `domain` filter — a page matches when
  its `domains` array contains the value; `unsegmented` matches pages with
  no `domains` field.
- **`mcp-tools.js`**: `rowToDoc` carries `domain` (search hits can rank or
  filter on it); `list_assumptions` carries `domain` on each entry and
  accepts an optional `domain` filter applied before grouping (the total is
  the filtered count); `republishPage` stamps the page's `domains` set from
  its live rows (derived, never accumulated).
- **Route**: `/pages?domain=` and `POST /assumptions {domain}`.
- **UI**: a second pill row labelled `domain:` with personal / reflection /
  world / unsegmented chips and counts. The filter feeds
  `mmPages({domain})`. The unit hint keeps the two pill rows from being read
  as one contradiction (the MM-116 lesson).

## 5. Contract amendment

- **§5.1** lesson class: optional `domain` field, enum
  `personal | reflection | world`, stamped at append time. Legacy rows carry
  none.
- **`ledger-row.schema.json`**: `domain` enum on the lesson class.
- **`page-projection.schema.json`**: `domains` array of domain strings.

## 6. What this does NOT change

- The two-source rule, attestation, forget, resurrect: untouched.
- Legacy rows: they stay unsegmented. No backfill.
- The lifecycle pills and their counts: untouched.

## 7. Tests

- `tests/test-mm116-confirm-path.js` cases 9-10: proposalToRow stamps each
  domain and rejects invalid ones; list_assumptions filters by domain and
  carries it on the payload; the unsegmented bucket is exactly the
  domain-less rows. 13/13.
- Client MemoryReview suite 113/113 (the pills render without breaking the
  existing panel tests).
- Server sweep 57/1 (the lone failure is the pre-existing environmental
  `test-lifecycle.js` under `MM_AJV_PATH`).

## 8. Deploy

Container rebuild + client bundle rebuild. After that: the domain pill row
appears, new extractions are stamped, and the legacy rows sit honestly under
`unsegmented` until they age out.

---

## MM-121 amendment (2026-12-17, Erik: "Do that and remove the drop downs")

The filter surface changed after MM-120 shipped. The three dropdowns (status,
lifecycle, staleness) are REMOVED. One control system now: four pill rows —
lifecycle, status, freshness, domain — each with a unit hint. Within a row the
pills OR; across rows they AND (the facet pattern the dropdowns could never
express). Counts show only on hover or when the pill is active (title keeps
them for assistive tech). A "Clear filters" chip appears only when a filter is
active.

The pill counts moved server-side: `store.facetCounts(userId)` counts
lifecycle/status/domain/staleness over the UNFILTERED corpus, and GET /pages
carries them as `facets`. The client's 200-page load used to undercount every
pill once the corpus grew past the cap (the screenshot defect: 25+170 pills
vs a 295-page corpus); the counts no longer lie about the corpus. The client
falls back to its own capped computation when facets are absent.

Status vocabulary correction: the contract's page status enum is
`active|tombstone`. The client-only `confirmed/draft/archived` vocabulary
could never match a stored page; the status pills now use the contract enum.

Chip testids are row-scoped (`mm-legend-chip-*` lifecycle, `mm-status-chip-*`,
`mm-staleness-chip-*`, `mm-domain-chip-*`): lifecycle and status both carry
'tombstone', so unscoped testids collided.

Tests: test-page-staleness.js +2 (facetCounts over the full corpus with
cross-user isolation and the legacy raw-insert shape; the /pages route carries
facets) — 13/13. Client MemoryReview 113/113 (the U12/R3 test re-pointed at
the lifecycle pill; I18n spec mirrors the new constants). Sweep 57/1 (the
pre-existing environmental failure only).

---

## MM-122 amendment (2026-12-17, Erik: "2, plus a quick short llm run that classifies the rest per domain")

The legacy rows get their domains in two stages, both recorded with a
`domain_provenance` marker so the inference stays visible and reversible.
The classification source is the EXTRACTS we have (the lesson text), never
the source conversations: much cheaper than a full rebuild.

- **Stage 1 (scope-inferred):** `entity.scope` person -> `personal`,
  context -> `world`. Deterministic, no model call. 496 rows qualify in the
  live store (328 person + 168 context).
- **Stage 2 (llm-classified):** the remaining rows (collaboration scope —
  669 rows, indeterminate by scope alone) go through ONE batched model call
  per 20 lessons with a strict JSON verdict. The model is the extraction
  tier. A failed or malformed verdict leaves the row UNSTAMPED: never
  guessed, never silently wrong.

The marker is a new optional contract field (`domain_provenance`:
`scope-inferred` | `llm-classified`), absent on rows stamped at extraction
time. It rides the `list_assumptions` payload so the review UI can show it.

The command: `mm-admin.js classify-domains [--user U] [--dry-run]`.
Idempotent (already-stamped rows are skipped); `--dry-run` counts what
WOULD be stamped and writes nothing. After the backfill, republish stamps
the pages' `domains` sets from the rows.

Tests: tests/test-mm122-classify-domains.js 10/10 (scope stage, batched LLM
stage with markers, malformed-verdict refusal, idempotence, dry run, no-
transport degradation, verdict parsing, contract-checked replacement).
Sweep 58/1 (the pre-existing environmental failure only).

### MM-122 live-run defect and fix (2026-12-17)

The first live `classify-domains` run stamped 775 rows via the scope stage
and failed ALL 1324 LLM-stage verdicts (`llmFailed: 1324, llmStamped: 0`).
Root cause: the classify code read `verdict.text`, but the extraction tier's
transport returns `{ verdict: 'ok', proposals: [normalized objects] }` — it
never sets `.text`. This is the SAME stub-vs-reality drift class as MM-113:
the unit test's stub returned `{ text: JSON }`, a shape the real tier never
produces.

Three compounding problems, all fixed:

1. **Verdict shape**: a new `verdictDomains(verdict)` reader accepts both the
   tier's real shape (proposals array) and a raw-text shape (`.text`). The
   test stub now returns the tier's real shape, and case 7b asserts both.
2. **Envelope gate**: the transport DISABLES any response that is not a
   `{"proposals": [...]}` object ('unparseable model output'), so a
   `{"domains": ...}` answer never reaches the caller. The classify prompt
   now demands the proposals envelope.
3. **Field stripping**: `normalizeItems` keeps only lesson/statement +
   quote/kind/scope/subject and DROPS unknown fields, so `id`/`domain` would
   be stripped from the items. The prompt now maps them onto the surviving
   fields: `lesson` = the row id, `subject` = the domain. `verdictDomains`
   reads them back.

Lesson reinforced (third instance of this class): a unit test that stubs the
producer must return the producer's REAL contract, verified against the
producer's code, not against the consumer's expectation.

### MM-123: the domains stamp now rides EVERY republish path (2026-12-17)

Erik: "This does not show up in the UI... couldn't we just have it live?"

Two defects, both fixed:

1. **The CLI republish path never stamped `domains`.** The stamp lived only
   in `mcp-tools.js republishPage`, but the CLI `republish` subcommand uses
   `product-b/republish.js republishAllPages`, which rewrote `see_also` only.
   Two projection implementations had drifted. `republishPageSeeAlso` now
   derives `domains` from the page's live rows (same rule: the set of
   domains the live, non-tombstone, non-forgotten rows carry; absent when
   none). Derived, never accumulated.

2. **classify-domains now republishes automatically.** After a real run that
   stamped rows, the command republishes every touched user's pages and
   reports `republished` in the summary. No second command; the UI is live
   immediately. Dry runs never write, never republish.

Schema defect found while testing: MM-120 landed `domain` and
`domain_provenance` as top-level `$defs` entries instead of inside the
`lessonRow` def, so the contract gate never actually allowed them — every
stamped row would have been rejected. Both moved into `lessonRow.properties`.

Tests: test-mm116-confirm-path.js case 11 (republishPageSeeAlso derives the
stamp; a domain-less page keeps no stamp). 14/14. Sweep 58/1 (the
pre-existing environmental failure only).

### MM-123 follow-up: store_learning republishes live (2026-12-17)

Erik: "Are there other steps in republish we should make 'live'?" The audit
of every row-writing path found exactly one: `store_learning` (the MCP tool
in mcp-server.js) appended the assumption row and returned; the target page
stayed stale until the next republish. Same drift class as the domains stamp.

Fix: `republishPage` (the FULL projection republish — page creation when
absent, facts, see_also, domains, embeddings) is now exposed on the
createMcpTools surface, and store_learning calls it after the append,
best-effort. The first attempt duplicated the surgical republish logic and
failed the test (it cannot create pages, and duplicating logic is exactly
the drift that caused the domains bug); the exposed-implementation fix is
the one that passed. New test: the stored lesson is on the page projection
immediately. 20/20 on test-mcp-server.js, sweep 58/1 (pre-existing
environmental failure only).

The complete row-writing path audit: nightly ingest (republishes),
resolve_assumption (republishes both pages on move), classify-domains
(republishes, MM-123), alias merge (republishes), store_learning (NOW
republishes). No path appends without republishing.

### MM-124: the page lifecycle stamp is derived, never stale (2026-12-17)

Erik's screenshot: the table said `confirmed` while the detail view said
`assumption` for the same page. The page lifecycle stamp was ADDITIVE —
republish only ever ADDED 'assumption' when rows needed review, never
removed it, never derived 'confirmed'. A page stamped 'confirmed' by an
older path kept it while assumption rows sat on it: the table-vs-content
contradiction.

Fix on BOTH projection paths (mcp-tools.js republishPage and
product-b/republish.js republishPageSeeAlso — the two must not drift, this
is the fourth field that existed in one and not the other):

- any unconfirmed live row (lifecycle 'assumption' or absent, non-edge,
  non-superseded) -> page stamp 'assumption';
- every live row confirmed -> page stamp 'confirmed';
- no live rows -> no stamp.

A stale stamp is REMOVED, not carried.

Tests: test-mm116-confirm-path.js case 12 (stale confirmed corrected to
assumption; UI-channel confirm derives confirmed; no live rows -> no stamp).
15/15. test-mm114-embeddings.js case 3 fixture corrected (the seeded page
now carries the derived stamp; the byte-identical contract is about the
EMBEDDING path, and the derivation is documented behaviour). Sweep 58/1
(the pre-existing environmental failure only).
