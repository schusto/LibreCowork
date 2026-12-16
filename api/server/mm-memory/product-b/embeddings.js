// embeddings.js — MM-68 (card BE-14): the embedding store, Mongo-native.
//
// NO QDRANT, NO new service. Vectors are stored on dedicated documents in the
// MM db (collection `mm_embeddings`, one doc per (userId, slug), keyed by a
// unique compound index) rather than on the page projection itself: the page
// projection is contract-validated (contract/v1/schemas/page-projection
// .schema.json) and carries no `embedding` field, so a dedicated collection
// keeps the contract untouched. The collection is NOT exposed through
// store.collection() (that hatch stays restricted to the two MM contract
// collections); the store here takes the Database handle directly, the same
// way the coexistence switch does.
//
// The embed CALL pattern is reused from mcp/memory/lib/http.js (OpenAI-style
// POST {input:[text], model} -> data[0].embedding) and the default base URL
// from mcp/memory/lib/config.js (EMBED_URL, default
// http://host.docker.internal:9000/v1/embeddings). The STORE is not reused:
// there is no vector database anywhere in this path.
//
// What text is embedded (documented, deterministic): the page's canonical
// text = name + subject + the TEXT of every non-tombstone fact, joined by
// newlines. Republishing the same content re-embeds the same text and the
// upsert replaces the doc: idempotent by (userId, slug), never duplicated.
//
// Config toggle (binding): embeddings COST API calls. `enabled` defaults to
// OFF; a disabled store writes nothing and its embed() throws (callers gate
// before calling; the search path never calls it when disabled).
//
// Scale note: see core/vector-search.js for the query-side ceiling; this
// module's writes are O(1) per page regardless of scale.
'use strict';

const DEFAULT_MODEL = 'nomic-ai/nomic-embed-text-v1.5';
const DEFAULT_BASE_URL =
  process.env.MM_EMBED_URL ||
  process.env.EMBED_URL ||
  'http://host.docker.internal:9000/v1/embeddings';
const DEFAULT_TIMEOUT_MS = 10000;
const EMBED_COLLECTION = 'mm_embeddings';
// The reference embedder (nomic-embed-text) truncates well beyond this; the
// cap only protects against pathological page sizes.
const MAX_TEXT_CHARS = 8000;

/**
 * createEmbeddingStore({ db, enabled?, model?, baseUrl?, timeoutMs? })
 *   db:        a Mongo Database handle (the MM db).
 *   enabled:   config toggle, DEFAULT false. When false nothing is embedded
 *              and nothing is written.
 *   model:     embedding model name (default nomic-ai/nomic-embed-text-v1.5).
 *   baseUrl:   OpenAI-style /v1/embeddings endpoint (default MM_EMBED_URL,
 *              then EMBED_URL, then the host.docker.internal default).
 *
 * Surface:
 *   enabled                      boolean
 *   model                        string
 *   status()                     observable state {enabled, model, state}
 *   embed(text)                  -> Promise<number[]> (throws when disabled
 *                                 or the endpoint fails; callers degrade)
 *   pageText(page)               the canonical text embedded for a page
 *   upsertPage(userId, page)     -> {slug, text, vector} (idempotent)
 *   upsertPageMany(userId, pages)-> one entry per page, sequential (batch-
 *                                 friendly nightly/rebuild path)
 *   removePage(userId, slug)     -> boolean (page gone -> vector gone)
 */
function createEmbeddingStore(opts) {
  const options = opts || {};
  const db = options.db;
  if (!db || typeof db.collection !== 'function') {
    throw new Error('embeddings: a Mongo Database handle (db) is required');
  }
  const enabled = options.enabled === true; // DEFAULT OFF: embedding costs calls
  const model = typeof options.model === 'string' && options.model ? options.model : DEFAULT_MODEL;
  // MM-114 follow-up: baseUrl may be EITHER the full endpoint
  // ('.../v1/embeddings') OR the base ('.../v1'), the form the yaml uses.
  // Normalize: a trailing '/embeddings' is kept, otherwise it is appended.
  // The 404 on the live run was this mismatch: the yaml base URL was
  // POSTed verbatim.
  const rawBaseUrl =
    typeof options.baseUrl === 'string' && options.baseUrl ? options.baseUrl : DEFAULT_BASE_URL;
  const baseUrl = rawBaseUrl.replace(/\/+$/, '').endsWith('/embeddings')
    ? rawBaseUrl.replace(/\/+$/, '')
    : `${rawBaseUrl.replace(/\/+$/, '')}/embeddings`;
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  let indexed = false;
  async function coll() {
    const c = db.collection(EMBED_COLLECTION);
    if (!indexed) {
      // Idempotent: the unique key IS the idempotency mechanism.
      await c.createIndexes([
        { key: { userId: 1, slug: 1 }, name: 'userId_slug_unique', unique: true },
      ]);
      indexed = true;
    }
    return c;
  }

  function status() {
    return { enabled, model, state: enabled ? 'ready' : 'disabled' };
  }

  /** The canonical embedded text for a page (documented above). */
  function pageText(page) {
    const p = page || {};
    const facts = (p.facts || [])
      .filter((f) => f && f.lifecycle !== 'tombstone' && typeof f.text === 'string')
      .map((f) => f.text);
    return [p.name, p.subject, ...facts].filter(Boolean).join('\n').slice(0, MAX_TEXT_CHARS);
  }

  /**
   * embed(text) -> number[]. One POST to the OpenAI-style endpoint, same call
   * shape as mcp/memory/lib/http.js embedText. Throws on a disabled store or
   * any endpoint failure; the semantic leg (core/vector-search.js) degrades.
   */
  async function embed(text) {
    if (!enabled) {
      throw new Error(
        'embeddings: the embedding store is disabled (memory.mm.embeddings.enabled is not true)',
      );
    }
    const body = JSON.stringify({ input: [String(text)], model });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      throw new Error(`embeddings: endpoint returned HTTP ${res.status}`);
    }
    const result = await res.json();
    const vec = result && result.data && result.data[0] && result.data[0].embedding;
    if (!Array.isArray(vec) || !vec.length) {
      throw new Error(
        `embeddings: unexpected endpoint response shape (${JSON.stringify(result).slice(0, 200)})`,
      );
    }
    return vec;
  }

  /**
   * upsertPage(userId, page) -> {slug, text, vector}.
   * Idempotent: the key is (userId, slug); re-embedding the same page
   * REPLACES the doc, never duplicates it.
   */
  async function upsertPage(userId, page) {
    if (typeof userId !== 'string' || !userId) {
      throw new Error('embeddings: upsertPage requires a userId');
    }
    if (!page || typeof page.slug !== 'string' || !page.slug) {
      throw new Error('embeddings: upsertPage requires a page with a slug');
    }
    const text = pageText(page);
    const vector = await embed(text);
    const c = await coll();
    await c.updateOne(
      { userId, slug: page.slug },
      {
        $set: {
          userId,
          slug: page.slug,
          model,
          dim: vector.length,
          vector,
          text,
          updated: new Date().toISOString(),
        },
      },
      { upsert: true },
    );
    return { slug: page.slug, text, vector };
  }

  /**
   * upsertPageMany(userId, pages) -> one {slug, text, vector} per page.
   * Sequential on purpose: the nightly/rebuild path is not latency-sensitive
   * and a serial caller spares the endpoint a burst of concurrent requests.
   * A single page's failure does not abort the batch (the entry carries the
   * error; the caller logs and moves on — a missing vector degrades that page
   * to keyword-only, which is the honest state).
   */
  async function upsertPageMany(userId, pages) {
    const out = [];
    for (const p of pages || []) {
      try {
        out.push(await upsertPage(userId, p));
      } catch (e) {
        out.push({ slug: (p && p.slug) || null, error: e.message });
      }
    }
    return out;
  }

  /** removePage(userId, slug) — the page is gone, so its vector must be gone. */
  async function removePage(userId, slug) {
    const c = await coll();
    const res = await c.deleteOne({ userId, slug });
    return res.deletedCount > 0;
  }

  return { enabled, model, status, embed, pageText, upsertPage, upsertPageMany, removePage };
}

// ── config-gated construction (MM-68 wiring, routes/mm-memory.js + mcp-server.js) ──

/**
 * resolveEmbeddingsConfig() -> { enabled, model?, baseUrl? } | null
 * Reads the memory.mm.embeddings block (librechat.yaml shape:
 *   memory: { mm: { embeddings: { enabled: true, model?, baseUrl? } } }
 * ) with env fallbacks (MM_EMBED_URL, EMBED_URL for the URL;
 * MM_EMBED_MODEL for the model). `enabled` must be EXPLICITLY true: the
 * toggle defaults OFF because embeddings cost API calls. Returns null when
 * the block is absent or disabled — callers construct nothing and the search
 * stays keyword-only.
 */
function resolveEmbeddingsConfig(appConfig) {
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  const emb = mm && mm.embeddings;
  const enabled = !!(emb && emb.enabled === true);
  if (!enabled) return null;
  const out = { enabled: true };
  const model = (emb && emb.model) || process.env.MM_EMBED_MODEL;
  if (typeof model === 'string' && model) out.model = model;
  const baseUrl = (emb && emb.baseUrl) || process.env.MM_EMBED_URL || process.env.EMBED_URL;
  if (typeof baseUrl === 'string' && baseUrl) out.baseUrl = baseUrl;
  return out;
}

/**
 * createSemanticLeg({ db, appConfig }) -> { vectorSearch, embedder, status } | null
 *
 * The ONE construction path shared by the route and the MCP server:
 *   - config absent or memory.mm.embeddings.enabled !== true -> null
 *     (keyword-only, nothing constructed, nothing logged);
 *   - config present -> construct the embedding store and the Mongo vector
 *     adapter; ANY construction failure is logged to stderr and yields null.
 *     Nothing here throws: an unreachable endpoint or a bad config degrades
 *     the search to keyword-only, observably (status) but never fatally.
 *
 * status() carries the degradation state for logging/diagnostics:
 *   { constructed: bool, reason?, embedder?, adapter? }
 */
function createSemanticLeg(opts) {
  const o = opts || {};
  const cfg = resolveEmbeddingsConfig(o.appConfig);
  if (!cfg) return null;
  try {
    if (!o.db || typeof o.db.collection !== 'function') {
      throw new Error('a Mongo Database handle is required');
    }
    const embedder = createEmbeddingStore({
      db: o.db,
      enabled: true,
      ...(cfg.model ? { model: cfg.model } : {}),
      ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    });
    const { createMongoVectorSearch } = require('../core/vector-search.js');
    const vectorSearch = createMongoVectorSearch({ db: o.db, embedder });
    return {
      vectorSearch,
      embedder,
      status: () => ({
        constructed: true,
        embedder: embedder.status(),
        adapter: vectorSearch.status(),
      }),
    };
  } catch (e) {
    process.stderr.write(
      `[mm-memory] semantic leg not constructed (${e.message}); search stays keyword-only\n`,
    );
    return null;
  }
}

module.exports = {
  createEmbeddingStore,
  resolveEmbeddingsConfig,
  createSemanticLeg,
  DEFAULT_MODEL,
  DEFAULT_BASE_URL,
  EMBED_COLLECTION,
};
