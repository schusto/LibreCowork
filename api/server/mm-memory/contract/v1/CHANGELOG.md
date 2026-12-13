# MM JSON Contract — Changelog

## Version-pinning rule (binding)

Both products pin a contract version: each declares the version it implements (package
manifest or config) and CI validates that pinned version's examples with `validate.js`.
Breaking changes require a version bump and a note here. Breaking = removing a type or
field, narrowing a type or enum, making an optional field required, changing a field's
meaning. Additive changes are non-breaking within a major version but still get a note.
Receivers ignore unknown fields; producers never emit them.

## v1.3.1 — 2026-12-14 (additive, non-breaking; note-only)

- No schema change: the assumptions payload is a Product-B tool output, not a
  contract schema (the contract types LedgerRow/PageProjection/SearchHit/... are
  untouched). MM-43 / card BE-5 adds an optional `quote` string to the rows
  returned by `list_assumptions`, carried verbatim from the ledger row when the
  row has one and OMITTED (never null, never fabricated) when it does not.
  Precedent for the patch number: v1.0.1 set it for a non-schema,
  behaviour-level fix; v1.1.0/v1.2.0/v1.3.0 carried schema or type changes.
  This is a payload addition with no schema or type movement, so it takes the
  patch slot. Consumers ignore unknown fields per the version-pinning rule.

## v1.3.0 — 2026-12-13 (additive, non-breaking)

- New example `examples/lifecycle-action.product-b.refile.json`: a LifecycleAction
  with `action: "refile"` and `title` (the target subject). The schema and §5.5
  already enumerated `refile` since v1.0.0 (title conditional-required, moved
  WITHOUT the rejection veto); no type, field or enum changed. Product B now
  exposes the action over its resolve surface (MM-42 / card BE-4): the
  product-side decision union grew from confirm|reject|correct to
  confirm|reject|correct|refile. Additive: existing actions and payloads are
  unaffected; the version pin stays within major v1.

## v1.2.0 — 2026-12-14 (additive, non-breaking)

- page-projection.schema.json: two optional additive fields. `updated` (RFC 3339):
  when the page projection was last (re)published; set on every republish. `last_used`
  (RFC 3339): when the page was last surfaced by a genuine usage event (a search hit);
  absent when no usage has been observed (staleness filters must treat absent as
  stale-unknown, never fabricate a timestamp). Both also allowed as front_matter mirror
  scalars. Both optional: pages without them remain valid (no migration). Consumer:
  the MM-36 client-side staleness filter (MM-41 / card BE-3).

## v1.1.0 — 2026-12-13 (additive, non-breaking)

- New type PromptRevision (§5.7, `schemas/prompt-revision.schema.json`,
  example `examples/prompt-revision.product-b.json`): append-only per-user
  prompt revisions for the MM-38 / card BE-1 prompt store. Additive: no
  existing type, field or enum changed. Product B only (Product A has no
  per-user prompt store); the version pin stays within major v1.

## v1.0.1 — 2026-12-12 (schema fix, non-breaking)

- ledger-row.schema.json: top-level `required` narrowed from ["id","conv","date"] to
  ["id"]. The old top-level requirement applied to BOTH oneOf branches, making typed
  bookkeeping rows (kind present, no conv/date) impossible to validate — contradicting
  spec §5.1b, which the branch definitions ($defs/lessonRow, $defs/bookkeepingRow)
  already express correctly. Found by C4 lifecycle contract-conformance tests.
  Examples and branch requirements unchanged; no type, field or enum changed.

## v1.0.0 — 2026-12-12

- Initial contract, scope pinned by `docs/design/mm-epic-core.md` §4.
- Types: LedgerRow (lesson class + 7 typed bookkeeping kinds: supersede, cooccur, link,
  link_reject, fact_reject, link_invalidate, status-decision), PageProjection,
  SearchRequest, SearchHit, LifecycleAction, IngestionBatch.
- Normative id-derivation input tuples (hash algorithm left to implementations).
- Provenance `{ type, name? }`; Product A defaults `name` via config, Product B carries
  `userId` as a separate first-class field.
- Bi-temporal `valid_from` / `invalid_at`; tombstones stamp `invalid_at`, deletion never
  exists.
- 12 synthetic worked examples (one per type per product).
