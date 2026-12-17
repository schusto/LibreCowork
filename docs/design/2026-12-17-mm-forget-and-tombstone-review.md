# MM-119: Forget and tombstone review

**Date:** 2026-12-17
**Card:** MM-119 (`f9l50lm8sst8v8q2xkq2a7ke`), project MM, priority high
**Follows:** MM-116/117/118 (the assumption confirm path)
**Status:** implemented, tests green, awaiting Erik's container rebuild

---

## 1. The ask

Erik, 2026-12-17, formally correct but to be changed anyway:

> **Lifecycle buttons.** Currently Confirm, Reject, Correct, Refile. In addition we need
> Forget. Basically this is a delete operation. Reject is too strong. This is true for facts
> that are factually correct, but that the user doesn't want remembered or that are simply
> irrelevant. Since they are deleted a similar find in a future conversation might be
> suggested again.
>
> **Tombstone review.** The UI needs to offer the same possibilities to the tombstones.
> Users make mistakes, something is rejected on false grounds etc, so even there, we need
> Confirm (Resurrect?), Correct, Refile, Forget — if we cannot see where it was tombstoned,
> it is okay that Resurrect actually is the refile operation.

And the consistency rule: this must be added to the requirements and specs so future work
stays consistent.

## 2. The two new actions

### Forget

A fact can be **factually correct but unwanted or irrelevant**. Reject is the wrong tool:
it stamps an eternal veto (`tombstoneNeverResurrects` blocks re-statements forever). Forget
is a delete operation:

- the row is stamped `lifecycle: "forgotten"` + `invalid_at`;
- a `fact_forget` audit row is appended (contract §5.1 pattern: the decision is recorded,
  the fact is not retained as a live row);
- **no veto**: a similar finding in a future conversation MAY be suggested again. This is
  the defining difference from reject, and it is tested.

The ledger is append-only for audit, so the row is never physically deleted. The
`forgotten` stamp IS the deletion: the row is excluded from search, review and every
projection. Erik's "basically a delete" is honoured at the live-view level without breaking
the append-only ledger discipline.

### Resurrect

Tombstone review. A rejected-on-false-grounds fact must be recoverable:

- the row's own veto is lifted: tombstone stamp removed, `invalid_at` cleared;
- lifecycle restored: `confirmed` when the row was attested, else `assumption` (it
  re-enters review as an unconfirmed statement the owner can confirm);
- a `fact_resurrect` audit row is appended;
- this is an OWNER action on a specific row, never an algorithmic re-offer. The
  re-offer gate (`tombstoneNeverResurrects`) still governs future automatic suggestions;
  it does not second-guess the owner's decision on their own tombstone.

On Erik's fallback ("if we cannot see where it was tombstoned, it is okay that Resurrect
actually is the refile operation"): resurrect is implemented as a true un-tombstone, which
is strictly stronger than refile and needs no provenance guess. The row keeps its identity
and its attestation state, so no information is lost.

## 3. Contract amendment (the consistency rule)

`contract/v1/mm-contract-v1.md` and both schemas changed in the same commit:

- **§5.5** action enum gains `forget` and `resurrect`; normative semantics added.
- **§4.3** "deletion never exists" amended: deletion exists as `forget`, with the
  audit-row discipline. The lifecycle stamp is the deletion.
- **§5.1** ledger kinds table gains `fact_forget` and `fact_resurrect`.
- `lifecycle-action.schema.json`: action enum extended.
- `ledger-row.schema.json`: kind enum gains the two audit kinds; lifecycle enum gains
  `forgotten`.

## 4. Live-view exclusions (where forget hides)

A forgotten row must never surface. Three layers, tested:

1. **Search index** (`mcp-tools.js` search document builder): `lifecycle === 'forgotten'`
   rows are skipped, like tombstones.
2. **Search core backstop** (`core/search.js`): a `forgotten` document is never a hit even
   if a caller injects it. Contract-boundary defense in depth.
3. **Page projection** (`republishPage`): forgotten rows are excluded from both live facts
   and the tombstone list (a forget is not a rejection; the row must not reappear as a
   tombstone fact).

## 5. UI

- **Assumption/fact cards**: Confirm, Reject, Correct, Refile + **Forget**. Forget is
  two-step (destructive), like reject: "Forget this fact? It leaves the live store. A
  similar finding in a future conversation may be suggested again."
- **Tombstoned rows** (previously shown with no actions): **Resurrect**, **Correct**,
  **Refile**, **Forget**. Correct and Refile already worked server-side on tombstones;
  the UI now offers them. Resurrect is one click (it is an owner decision, not a
  destructive delete). Forget on a tombstone is two-step.

## 6. What did NOT change

- The two-source rule and the attestation discipline (MM-116/117). Forget and resurrect
  are owner actions; they do not touch the confirm gate.
- The rejection veto for `reject`. `tombstoneNeverResurrects` still blocks re-statements
  of a rejected fact. Only `forget` and `resurrect` bypass it, by design.
- The append-only ledger. No row is ever physically deleted.

## 7. Tests

- `core/tests/test-lifecycle.js`: 7 new tests (forget stamps + audit + no veto; resurrect
  lifts + restores + audit + refuses on a live row + the resurrected row no longer vetoes
  its own statement). 23/23 pass.
- `tests/test-mm116-confirm-path.js`: 3 new product-level cases (forget removes from the
  live view with no veto; resurrect lifts the veto; a forgotten row is never a search hit).
  11/11 pass.
- Client `DetailRegion.spec.tsx`: 29/29 pass (the new buttons render without breaking the
  existing card/row tests).

## 8. Deploy

The container bakes `/app` at build time, so the fix needs a rebuild before the nightly or
a `docker exec` run picks it up. The client bundle must be rebuilt for the UI. Host
commits: fork `dev` + mirror `main`, `cmp`-verified, `CI=1`.
