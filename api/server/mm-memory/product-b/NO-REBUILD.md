# NO-REBUILD.md — the no-rebuild guarantee (MM-45 / BE-7)

## The guarantee

A prompt change never requires a data rebuild. Every ingestion run reads the
CURRENT effective prompt per user at run time; the verdict memo keys on the
prompt identity, so a changed prompt is a memo MISS (new verdict, new cost),
and an unchanged prompt is a memo HIT (zero new calls). There is no code path
that captures prompt text once and replays it across runs.

Verified by trace (this tree, 2026-12):

1. **Edit path.** `POST /prompts/:slot` (routes/mm-memory.js) ->
   `promptStore.appendRevision()` -> a new revision row in `mm_prompts`
   (append-only, never updated). Nothing else is written; no cache is
   invalidated because none holds prompt text.
2. **Read path.** Every ingestion run resolves prompts per user at run time:
   - agent-improvement / personal-learning passes call
     `promptStore.promptHash()` / `getEffectiveText()` per conversation run
     (ingest-passes.js, inside `pass.run`);
   - the distill sub-pass takes `promptStore.promptHash(uid, 'agent-improvement')`
     per call site (ingest-loop.js);
   - `resolveEffective` -> `currentRevision` reads Mongo on every call; the
     only per-store state is `effectiveDefaults` (see below).
3. **Memo path.** `core/model.js memoKey(tier, shaped, promptHash)` includes
   the prompt hash when the caller supplies one: changed prompt => different
   key => miss. BE-7 correctness fix: the extraction pass in the rebuild
   path (product-b/rebuild.js) now passes the per-user
   `memory-extraction` prompt hash; previously no caller passed a hash for
   the extraction tier, so an extraction-prompt revision would NOT have
   changed the memo key. The nightly loop's extraction pass
   (ingest.js proposeLessons) is unchanged by BE-7 and still calls without a
   hash; the rebuild endpoint is the path that guarantees prompt-identity
   keying for extraction today.

## The three change types and their effect timing

| Change type | Where it lives | When it takes effect | Restart needed? |
|---|---|---|---|
| **Mongo user override** (`POST /prompts/:slot`, `createdBy: user/admin`) | `mm_prompts` collection | Next ingestion run for that user. Reads hit Mongo per run. | No |
| **yaml config override** (`memory.mm.prompts.defaults.<slot>`) | librechat.yaml, read by `configMiddleware` per request | Next run AFTER a config reload that the running server picks up (the route reads `req.config` per request; whether the host reloads the yaml is the host's business, not this module's). Affects the seeded default text and the no-revision fallback. | No (by this module) |
| **file default** (`product-b/prompts/*.txt`) | shipped files | **Requires a server restart.** `createPromptStore` calls `loadDefaults()` ONCE at construction (prompt-store.js), and the route caches prompt stores per (connection, dbName, adminEditable) key in a module-level Map. A file edit under a running server changes nothing until the process restarts. This is a documented caveat, not a bug: the files ship with the code, so "restart on deploy" is the normal lifecycle. | Yes |

## Caching caveats

- **BE-6 loader caching.** `admin-defaults.js` also keeps a module-level
  snapshot (`ADMIN_DEFAULT_PROMPTS`, cleared only by `clearCache()` for
  tests). Same conclusion: file defaults are deploy-time, not runtime.
- **Prompt store instance cache.** The route's `promptStores` Map caches
  store instances (and therefore their `effectiveDefaults`) per config key.
  A yaml `defaults` change picked up by the host does NOT reach an already
  cached store instance until the process restarts. Mongo revisions are
  unaffected by this cache: they are read from Mongo per call.
- **Verdict memo.** The model layer's default cache is an in-memory Map:
  it does not survive a restart (a restart re-pays for everything unless a
  persistent cache is injected). Within a process, unchanged prompt +
  unchanged transcript = cache hit = zero cost, which is exactly what the
  rebuild endpoint's estimate reports.

## What "rebuild" means then

A rebuild (POST /api/mm-memory/rebuild) is NOT required to make a prompt
change take effect; new ingestion picks changes up on its own. A rebuild is
the deliberate full-history reprocess: it re-runs past conversations under
the current prompts so the ledger reflects the current prompt regime. With
unchanged prompts it costs zero new model calls (memo hits); with changed
prompts it costs exactly the genuinely-new calls the estimate reports.
See product-b/rebuild.js for the endpoint semantics.
