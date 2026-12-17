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
