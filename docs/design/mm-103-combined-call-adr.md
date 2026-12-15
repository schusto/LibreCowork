# ADR: MM-104 - combined extraction+personal call (MM-103 design)

Status: ACCEPTED
Date: 2026-12

This ADR transcribes the decisions settled in discussion with Erik, recorded in
`docs/design/mm-103-combined-call-discussion-notes.md` (D1-D7), plus the retry
decision D8 settled in the implementation handover. No decision here is
re-derived.

## Context and measured baseline

The nightly ingestion currently makes two separate LLM calls per conversation
(one extraction pass, one personal-learning pass), each carrying the full
transcript. The measured run of 2026-12-15 recorded 11 LLM calls: 5 extraction
and 6 personal. Input tokens: 89,746 + 93,673 = 183,419. Output: 36,029.

The proposal: one combined call returns both sections
(`{"extraction": [...], "personal": [...]}`), sending the transcript once.

### Baseline verification (2026-12-16, read-only inspection)

The "halve the input tokens" headline (183,419 -> ~95-100k) was verified
against the actual run first. agentImprovement was NOT part of that run's
spend. Evidence:

1. No `mm_cost_events` collection exists in the live state db `mm_memory_test`
   (checked via read-only docker exec on chat-mongodb-mm; only `mm_ledger` and
   `mm_pages` are present), so the run's spend is not recoverable from
   persisted snapshots.
2. The call census (5 extraction + 6 personal) contains no moment/baseline/
   distill calls, and agentImprovement's moment calls are code-detected from
   sidecar H-lines which the test conversations lacked.
3. The ledger rows dated 2026-12-15 are exclusively link-layer rows
   (13 link_reject + 2 link).

Honest statement: the headline is honest AS A SHARE OF THE MEASURED RUN, which
was extraction+personal only. It is NOT a claim about total stack spend.
agentImprovement defaults ON in code (the toggle is `passesCfg[key] !== false`),
and a production nightly with moment-bearing conversations would add
moment+baseline+distill calls that the merge does not touch.

Further honest qualification: output tokens GROW slightly (one envelope, two
sections, envelope overhead), and on local inference generation is the slow
half. The win is an input-token and call-count win, NOT a 50% wall-time win.

## Decisions

### D1 - Verdict shape: two sections

One call returns `{"extraction": [...], "personal": [...]}`.

Rationale:

- Routing becomes a structural fact of the output, not a per-item judgment
  call by the model. A flat merged array forces a local 35B model to decide
  per item which shape it carries.
- Per-section caps (MAX_LESSONS_PER_PASS = 12) are enforced where each section
  lands; a flat array lets the tail of one section be silently dropped by a
  global slice.
- Blast radius does not discriminate between shapes: `transport.js extractJson`
  takes first `{` to last `}` and parses the whole span; one malformed bracket
  kills the call either way. Section-level tolerance (D5) is what actually
  buys partial-failure recovery.

Transport stays backward compatible: `proposals` present = old behavior;
`extraction`/`personal` sections present = new behavior. MM-98 established the
additive-normalization precedent (lesson OR statement, statement/subject
passed through additively).

### D2 - New `combined` tier, one honest cost phase

- New tier key `combined` -> config key `combinedModel` in
  `MEMORY_MODEL_TIERS` / `memory.mm.tiers`.
- Memo key: existing `memoKey(tier, shapedInput, promptHash)` construction
  with tier string `combined`. No migration: the memo cache is in-memory by
  default; old keys age out.
- Cost meter: ONE `combined` phase. NO attribution split into extraction-vs-
  personal tokens: the provider reports one prompt_tokens number for the call,
  so any split is fabricated precision. The honest signal is comparative across
  snapshots (run 1: extraction 89,746 + personal 93,673; run 2: combined).
  `cost-overview` needs no schema change.

### D3 - Combine only when BOTH passes are effective

The combined call runs only if effective extraction AND effective
personalLearning are both true (admin ceiling AND user pref, MM-39/MM-48
discipline intact). Any other combination runs today's code path untouched.

- An extraction-only "combined" mode is rejected: nothing to amortize, and it
  would add a prompt-assembly mode, a memo key space, and test surface for zero
  savings.
- agentImprovement stays OUT of the merge entirely. It is structurally
  different: per code-detected moment excerpts, baseline labels per candidate,
  distill fold. Merging it is a separate project.

### D4 - NO fallback when `combinedModel` is unconfigured

A missing `combinedModel` degrades VISIBLY like every other tier: disabled
verdict, reason code, counted in `disabledCalls`. No automatic fallback to the
separate passes.

Rationale:

- Consistency: every tier already degrades to a disabled verdict, never a
  guess (`core/model.js`).
- The fallback would mean two prompt-assembly modes, two memo key spaces, and a
  doubled test matrix selected by config state: exactly the branch where
  regressions hide.
- Known consequence, accepted: in `ingest-loop.js`, a disabled verdict on a
  conversation is treated as "processed, no cost, pointer may advance". With
  `combinedModel` unconfigured, ingestion produces zero rows and advances
  pointers, same as today's zero-LLM mode. Not self-healing: the disabledCalls
  count in the run summary is the signal to watch. Same trade every tier
  already makes.

### D5 - Gates preserved, with section-level parse tolerance

- Personal quote gate (`userQuoteOk`: verbatim in a user turn, 15-200 chars) is
  applied post-hoc by deterministic pass code, untouched by the merge.
  Extraction has no quote gate historically; unchanged.
- Distill fold belongs to agentImprovement only, which is not in the merge.
- Section-level parse tolerance: a missing or malformed `personal` section
  yields a personal reason (`malformed-section`) while the extraction section
  still persists, and vice versa. Partial success degrades per section, not per
  call. Pointer discipline already re-reads failed conversations, so a total
  call failure retries next run at combined-call price.

### D6 - Prompt store identity: hash of the assembled text

`promptHash = sha256(getEffectiveText('memory-extraction') + delimiter +
getEffectiveText('personal-learning') + delimiter + COMBINED_ENVELOPE_SPEC)`

where the envelope spec is a module constant (same reasoning as
PERSONAL_OUTPUT_SHAPE / SUB_PASS_PROMPTS being mechanics, not knobs).

- No new prompt-store slot: the two existing slots stay the user-tunable knobs;
  assembly is mechanics.
- Rejected alternative: hash of the two slot hashes. Equivalent for
  invalidation but weaker: it would not catch a change in the envelope spec,
  and it does not materialize exactly what was sent.

### D7 - Rejected alternative: reorder-and-cache (two calls, shared prefix)

Erik's proposal, considered and rejected as the primary design: send
(transcript + extraction prompt) then (transcript + personal prompt) as two
calls, relying on the inference server's KV-cache disk cache for the second
call's prefix.

Infrastructure fact (Erik, 2026-12): both mlx-serve (current) and LM Studio
(old) keep a disk cache of the last 10 KV caches or 10 GB, whichever caps
first. Prefix caching is REAL on this stack, not hypothetical.

Still rejected as the primary design, because the one-call design strictly
dominates it:

- Call count: one call vs two. Reorder-and-cache does not halve calls.
- Tokens: the one-call design never sends the transcript twice, so it saves
  ~90k input tokens structurally on ANY backend. Reorder-and-cache still sends
  two full transcripts; its saving is only the cache discount on the second
  call's prefix, and only when the backend actually reuses it and the shared
  part is positioned as the prefix.
- If ingestion ever moves to a commercial API, the one-call design is still the
  right shape; the cached-input discount then stacks on top of the structural
  saving rather than replacing it.

The reorder-and-cache idea retains value only if a future measurement shows the
one-call output growth makes generation the bottleneck; then splitting with
prefix positioning could be revisited.

### D8 - Retry decision (settled by Erik, in the implementation handover)

NO fallback to separate passes. Exactly ONE immediate retry per failed combined
call (no sleep). The second failure produces the disabled/degraded verdict plus
an errors entry. The pointer is NOT advanced for that conversation, so the next
nightly run re-reads it at combined price: the pointer mechanism IS the spaced
retry.

Rationale: two in-call retries would burn ~95k input tokens each on persistent
failures no retry can fix. If transient failures recur across nights, the fix
is a backoff INTERVAL, not a second attempt.

## What this must not regress

- Toggle behavior: MM-39 ceiling + MM-48 user pref narrowing, unchanged.
- Cost meter honesty: byPhase attributable (one `combined` phase), no
  fabricated splits; MM-92 snapshots unaffected in shape.
- Quote gates: `userQuoteOk` per consumer unchanged; personal rows keep
  `provenance: { type: 'inferred' }` and lifecycle=assumption.
- Deterministic ids and replay safety: rowId = hash(conversationId, lesson),
  appendRow idempotency untouched.
- Zero-LLM default: no transport or no `combinedModel` => disabled verdict with
  reason, never a guess, never a silent fallback.

## Implementation pointer

The execution spec is
`docs/handover/2026-12-mm103-combined-call-implementation.md`: steps 1-3
(core + transport, prompt assembly + memo identity, loop routing + toggle
matrix), each red-green-commit, plus the guardrails and definition of done
recorded there.
