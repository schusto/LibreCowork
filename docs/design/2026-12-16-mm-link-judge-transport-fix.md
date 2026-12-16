# MM-113: the link-tier judge transport fix

**Date:** 2026-12-16
**Card:** MM-113 (`wnncgnek12fih8sti9ukyygg`), project MM, priority high
**Follows:** MM-112 (port the proven work-graph link algorithm), commit `59d42664d`
**Status:** implemented, tests green, awaiting Erik's container rebuild

---

## 1. Symptom

The MM-112 `ingest-run` produced 409 LLM calls and zero links.

Evidence from the live test store (`mm_memory_test` on `chat-mongodb-mm`) and the
cost ledger:

| measurement | value |
|---|---|
| cost event | `2026-12-16T10:18:57.892Z`, runKind `nightly` |
| `llmCalls` | 409 |
| `byPhase.combined.calls` | 8 |
| `byPhase.link.calls` | **401** |
| `cacheHits` | 47 |
| `inputTokens` / `outputTokens` | 0 / 0 (mlx-proxy reports no usage on these) |
| `link` rows written | **0** |
| `link_reject` rows written | **0** |
| `cooccur` rows written that hour | 2887 |

The run died on the hard stop. Two runs were attempted (300s default, then
`--timeout=1000000`), both with the same result.

**Resume is not the fix.** MM-109 resume works correctly: pointers advance per
conversation, 7 of 783 advanced on 2026-12-16, and only 4 messages remain
un-ingested across all conversations. A resumed run replays the judge against
the same two defects and produces the same zero links. The hard stop is a
symptom; the judge contract is the cause.

## 2. Root cause: two compounding defects

### Defect 1 - the judge is sent under the extraction system prompt

`product-b/transport.js` builds every request through
`buildMessages(req.input)` from `product-b/extraction-prompt.js`:

```js
function buildMessages(input) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },      // "You extract durable lessons..."
    { role: 'user', content: `Transcript:\n\n${input}` },
  ];
}
```

The link-judge prompt (MM-112, ported from `work-graph-pair-prompt.md`) says:

> Answer JSON only, starting with `{` : `{"follow": true|false, "why": "..."}`

So the model receives a system prompt demanding a `{"proposals":[...]}` envelope
and a user turn asking for a `{"follow":...}` verdict, wrapped in a
`Transcript:` prefix that is not a transcript at all. The instructions
contradict each other.

**Verified live against mlx-proxy** (`mlx-community/Qwen4-35B-A3B-oQ4e-mtp`,
2-3s per call):

| system prompt | model answer to the judge input |
|---|---|
| extraction (`You extract durable lessons...`) | `{"proposals":[]}` |
| judge-shaped (`You are a link judge...`) | `{"follow": false, "why": "Token overlap only; build-ownership lesson adds nothing..."}` |

The model is not broken. It is being asked the wrong question.

### Defect 2 - the verdict shape the transport returns is not the shape the caller reads

The transport's success path returns normalized proposal **objects**:

```js
const proposals = normalizeItems(parsed.proposals);
return { verdict: { verdict: 'ok', proposals }, usage };
```

`verdictText()` in `product-b/link-growth.js` reads:

```js
if (Array.isArray(verdict.proposals) && verdict.proposals.length &&
    typeof verdict.proposals[0] === 'string') return verdict.proposals[0];
return typeof verdict.text === 'string' ? verdict.text : null;
```

The transport never sets `verdict.text`, and `proposals[0]` is an object, not a
string. So `verdictText` returns `null`, `pairCheck` returns `null`, and the
pair is skipped **without counting against the budget**:

```js
if (!result || typeof result.follow !== 'boolean') {
  summary.errors.push({ pass: 'judge', pair: cand.key, error: 'unusable verdict' });
  continue; // skip: not counted
}
```

That is why the meter shows 401 calls and `judged: 0`. The budget never fills,
so the pass keeps proposing pairs until the process is killed.

### Why the tests did not catch it

`tests/test-mm90-linkjudge.js` and `tests/test-mm112-link-growth.js` stub the
model layer to return:

```js
verdict: { verdict: 'ok', proposals: [judgeVerdict()] }   // judgeVerdict() is a JSON STRING
```

That is a shape the real transport never produces. The stub satisfied the
caller's contract while the transport violated it. Stub-vs-reality drift: the
unit tests proved `pairCheck` parses a string verdict, and nothing proved the
transport ever emits one.

## 3. Secondary finding (separate card, not this fix)

The semantic leg contributes nothing. `mm_embeddings` is **empty** (0 docs).
Nothing on the ingest path populates it: only `product-b/mcp-tools.js`
(`republishPage`) calls `embedder.upsertPage`, and `product-b/republish.js`
does not. So MM-112's semantic candidate generation has no corpus to search,
and candidates come from the deterministic prefilter alone.

That is the documented degraded path, and the pass records the reason visibly,
so it is not a defect. But it means the embeddings half of MM-112 is dormant
until something writes vectors on the ingest path. Worth its own card.

## 4. The fix

Three changes, all in the fork first.

### 4.1 Tier-aware messages (`product-b/transport.js`)

When `req.tier === 'link'`, the request is a pair judgment, not an extraction.
Build the messages for that tier instead of wrapping everything in the
extraction envelope:

- system prompt: `req.promptText` when present (the prompt-store `link-judge`
  text), else a built-in `LINK_JUDGE_FALLBACK_SYSTEM_PROMPT`. Never the
  extraction `SYSTEM_PROMPT`.
- user message: the pair-check input verbatim. No `Transcript:` prefix.

Prebuilt `req.messages` (the MM-104 combined tier) still win, as today. Every
other tier keeps the byte-identical pre-MM-113 construction.

`core/model.js` already forwards `tier` to the transport (line 309-310:
`{ tier, model, input: shaped, key }`), so no core change was needed.

### 4.2 The link tier returns raw text (`product-b/transport.js`)

For the link tier the verdict carries the raw model content so the caller
parses the `{follow, why}` JSON itself:

```js
if (req.tier === 'link') {
  return { verdict: { verdict: 'ok', text: content }, usage };
}
```

`verdictText` already reads `verdict.text`, so `pairCheck` needs no change.
The extraction, personal and combined paths keep the `proposals` envelope
untouched. The disabled paths (no model, fetch failure, non-200, non-JSON body)
are unchanged for this tier.

### 4.3 A test that drives the real transport shape

The regression this card exists for is a contract only one side honours.
`tests/test-mm113-link-transport.js` drives `createExtractionTransport` with a
stubbed `fetchImpl` that captures the request body, then feeds the result
through the REAL `pairCheck` from `product-b/link-growth.js` (already exported).
Seven cases, all passing:

1. isolation: db list recorded before, asserted unchanged after teardown.
2. LINK tier with `promptText`: system message is NOT the extraction prompt and
   contains the judge prompt; user message is verbatim, no `Transcript:`.
3. LINK tier without `promptText`: system is the built-in fallback, user verbatim.
4. LINK tier verdict shape: `verdict.text` equals the raw content; the real
   `pairCheck` returns `{follow: true, why: ...}`, not `null`.
5. Extraction-tier regression: envelope kept, normalized proposals array, no
   `text` field.
6. Combined tier: prebuilt messages sent verbatim.
7. teardown: db list unchanged.

The existing string-proposal stubs stay (they still exercise `verdictText`'s
first branch), but they are no longer the only evidence.

## 5. Expected result

- 40 judge calls at ~2-3s each is roughly two minutes, well inside any
  timeout. The hard stop stops firing on a healthy endpoint.
- `link` and `link_reject` rows appear.
- `summary.link.judged` becomes a meaningful meter: it counts decided pairs,
  so the accounting identity
  `appended + rejected + capped + budgetSkipped + judgeSkipped = proposed`
  finally balances on a real run.
- `summary.errors` stops filling with `unusable verdict` entries.

## 6. What this does NOT change

- The verdict memory, caps (`maxNewPerPage` 3, `runBudget` 40), prefilter bar
  (`preFilterMinRareTokens` 2) and the MM-110 projection path. All unchanged
  from MM-112.
- The extraction, personal, moment, distill, baseline and combined tiers.
- The reference repo `mcp/memory/lib/work-graph.js`. Read-only, as always.

## 7. Verification discipline

The lesson from this bug is that a passing unit test proves the caller's
expectation, not the callee's reality. Two rules follow:

1. Any new tier or verdict shape gets a test that drives the REAL producer
   (transport, not stub) at least once.
2. When a meter shows calls but zero decisions, that is a contract violation,
   not a slow endpoint. Read the verdict shape before raising the timeout.

A second lesson, recorded because it cost time here: the `create_file` and
`edit_file` tools can report success without the change landing on disk. Every
edit in this card was applied through the shell and grep-verified afterwards.

## 8. Deploy

The container bakes `/app` at build time, so the fix needs a rebuild before the
nightly or a `docker exec` run picks it up. Host commits:

- fork `dev`: this fix
- mirror `main`: same, `cmp`-verified

Sweep baseline before this change: 53 pass / 1 fail, the failure being
`core/tests/test-lifecycle.js`, which fails only under the sweep's
`MM_AJV_PATH` and passes without it. After the change: 54 pass / 1 fail (the
+1 is the new mm113 test). No new failures.
