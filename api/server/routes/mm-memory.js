const express = (() => {
  try {
    return require('express');
  } catch (_e) {
    // No express available (unit tests invoke the handlers directly).
    return { Router: () => ({ get: () => {}, post: () => {} }) };
  }
})();
// n6 fix: require directly and fail loud. A silent no-op auth fallback would
// be a security backdoor if the module ever failed to resolve with MM enabled.
// memories.js requires the same module directly (no fallback); match it.
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');

// configMiddleware populates req.config from the loaded librechat.yaml; the
// module reads memory.mm from it. Applied after auth on every route (the
// memories route uses the same per-route pattern).
const authed = [requireJwtAuth, configMiddleware];
const { createResolveTools } = require('../mm-memory/product-b/mcp-tools');
// MM-115 follow-up: the HOST conversation-db factory for resolve quote
// verification (MM-77). The MCP server passes libDb; the route did not,
// so every quoted confirm fell to the non-attested path and single-source
// confirms silently did not promote. Same cached factory, same db.
const { getConvDb } = require('../mm-memory/product-b/mcp-server');
const { createStore } = require('../mm-memory/product-b/store');
// MM-68 (BE-14): the Mongo-native semantic search leg. Config-gated
// (memory.mm.embeddings.enabled, DEFAULT OFF); absent/disabled/unreachable =>
// keyword-only, never fatal.
const { createSemanticLeg } = require('../mm-memory/product-b/embeddings');
const { resolveSlug, aliasRowId, aliasRows } = require('../mm-memory/core/alias.js'); // MM-67 (BE-13)
const { createCoexistenceSwitch } = require('../mm-memory/product-b/coexistence');
const { createModelLayer } = require('../mm-memory/core/model');
const { createExtractionTransport } = require('../mm-memory/product-b/transport');
const { createIngestionLoop } = require('../mm-memory/product-b/ingest-loop');
const {
  startIngestionScheduler,
  startRelinkScheduler,
} = require('../mm-memory/product-b/scheduler');
const { createPromptStore } = require('../mm-memory/product-b/prompt-store');

// MM-96: ONE admin gate for every MM admin route. The old predicate read
// req.user.roles, a field that does not exist on the user schema (the field
// is `role`, an ObjectId reference to the roles collection, unpopulated on
// the lean user doc), so isAdmin was ALWAYS false and even the ADMIN holder
// got 403 on every admin route. The canonical pattern is the capability
// system (api/server/routes/config.js): hasCapability(user, ACCESS_ADMIN).
// Fail-closed: a capability-check error denies, never grants.
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { SystemCapabilities } = require('@librechat/data-schemas');
async function isAdminUser(user) {
  if (!user) return false;
  try {
    return await hasCapability(
      { id: user.id ?? user._id, role: user.role ?? '', tenantId: user.tenantId },
      SystemCapabilities.ACCESS_ADMIN,
    );
  } catch (_e) {
    return false;
  }
}
const {
  createAgentImprovementPass,
  createPersonalLearningPass,
  runDistillSubPass,
} = require('../mm-memory/product-b/ingest-passes');
const {
  createPassPrefsStore,
  ceilingFromConfig,
} = require('../mm-memory/product-b/user-pass-prefs');

// MM memory module (opt-in). Enabled via memory.mm.enabled (see
// packages/data-provider/src/config.ts memorySchema).
// userId is taken from the authenticated session (req.user.id), never from input.
const router = express.Router();

let tools = null;
let store = null;
let coexistence = null;
let modelLayer = null;
let _ingestAdapter = null;
let ingestLoop = null;
let schedulerState = null;
// MM-138: the relink timer state + the in-process overlap guard shared by
// the ingestion and relink ticks (design doc §3 Option A risk note).
let relinkSchedulerState = null;
const mmRunGuard = { current: false };

// MM-94: shared builder so the admin CLI (scripts/mm-admin.js) constructs the
// same model layer as the route (one implementation, reachable — MM-87 lesson).
// Pure function: no module state, returns the model layer (zero-LLM on any
// unconfigured or failed transport path).
function buildModelLayer(mm, appConfig) {
  // Transport resolution (handover 2026-12 Part A): memory.mm.extractionBaseUrl
  // / .extractionModel / .extractionApiKey win; when the base URL is unset,
  // fall back to the deployment's FIRST custom endpoint from the loaded
  // librechat.yaml (its apiKey is server-side config, never sent to the
  // client). With neither, the layer stays in zero-LLM mode: the honest
  // default, every call path degrades to a disabled verdict.
  let baseUrl = mm.extractionBaseUrl || process.env.MM_EXTRACTION_BASE_URL;
  let apiKey = mm.extractionApiKey || process.env.MM_EXTRACTION_API_KEY;
  let model = mm.extractionModel || process.env.MM_EXTRACTION_MODEL;
  if (!baseUrl) {
    try {
      const first =
        appConfig.endpoints &&
        Array.isArray(appConfig.endpoints.custom) &&
        appConfig.endpoints.custom[0];
      if (first && first.baseURL) {
        baseUrl = first.baseURL;
        if (first.apiKey) apiKey = first.apiKey;
        if (
          !model &&
          Array.isArray(first.models && first.models.default) &&
          first.models.default.length
        ) {
          model = first.models.default[0];
        }
      }
    } catch (_) {
      /* config shape surprise: stay zero-LLM */
    }
  }
  if (baseUrl && model) {
    try {
      const transport = createExtractionTransport({ baseUrl, apiKey, model });
      // MM-89: wire ALL five ingestion tiers from memory.mm.tiers config.
      // Each tier is optional and defaults to extractionModel when unset;
      // without this the moment/distill/baseline/personal tiers each hit
      // the core model layer's "no model id for this tier" disabled path
      // and the nightly ran extraction only. linkJudgeModel is the
      // link-growth judge tier (MM-65, default off); it is wired here too
      // so one config block covers the whole pipeline. MM-104 adds
      // combinedModel (the combined extraction+personal call, MM-103 D1);
      // same tierModel() pattern: unset defaults to extractionModel, so a
      // deployment with a transport but no explicit combinedModel can still
      // call the combined tier.
      const tierCfg = mm.tiers && typeof mm.tiers === 'object' ? mm.tiers : {};
      const tierModel = (v) => (typeof v === 'string' && v ? v : model);
      return createModelLayer({
        transport,
        tiers: {
          extractionModel: model,
          momentModel: tierModel(tierCfg.momentModel),
          distillModel: tierModel(tierCfg.distillModel),
          baselineModel: tierModel(tierCfg.baselineModel),
          personalModel: tierModel(tierCfg.personalModel),
          linkJudgeModel: tierModel(tierCfg.linkJudgeModel),
          combinedModel: tierModel(tierCfg.combinedModel),
          // MM-142: the topic-naming sub-pass of agent-improvement. Same
          // tierModel() pattern: unset defaults to extractionModel, so a
          // deployment with a transport gets topic naming for free.
          topicModel: tierModel(tierCfg.topicModel),
          // MM-145: the recurrence judge tier. Same tierModel() pattern:
          // unset defaults to extractionModel. Without a transport every
          // cluster degrades to not-confirmed (never a guess).
          recurrenceModel: tierModel(tierCfg.recurrenceModel),
        },
      });
      // zero-LLM default is untouched: no transport => createModelLayer({})
      // below, every tier disabled.
    } catch (e) {
      console.error(
        '[mm-memory] extraction transport failed to construct, staying zero-LLM:',
        e.message,
      );
      return createModelLayer({});
    }
  } else {
    return createModelLayer({}); // zero-LLM mode: no transport configured
  }
}

function ensureReady(req) {
  const appConfig = req.config;
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  if (!mm || !mm.enabled) {
    const err = new Error('MM memory module is not enabled');
    err.status = 404;
    throw err;
  }
  if (!store) {
    // Connection resolution order: explicit mm.connectionString, then the
    // MM-specific env, then the host app's own MONGO_URI (the store appends
    // dbName, so any db path on the URI is stripped). Without this the store
    // falls back to 127.0.0.1:27017, which is not reachable from the container.
    let conn = mm.connectionString || process.env.MM_MONGO_URI;
    if (!conn && process.env.MONGO_URI) {
      conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/'); // strip the db path
    }
    store = createStore({
      connectionString: conn,
      dbName: mm.dbName || 'mm_memory',
    });
    // MM-79: create the (userId,id) UNIQUE index and query indexes. Without
    // this, appendRow's duplicate-replay idempotency (Mongo 11000 catch)
    // never fires and replays land as duplicate ledger rows. Fire-and-forget
    // like the sibling init() calls below: never fail the request path on an
    // index error, but DO log it. createIndexes is idempotent.
    store
      .init()
      .catch((e) =>
        console.error(
          '[mm-memory] store index init failed (idempotency degraded until indexes exist):',
          e.message,
        ),
      );
    // MM-68 (BE-14): config-gated semantic leg construction. The embeddings
    // block (memory.mm.embeddings) must be explicitly enabled AND the store
    // must expose a db handle; any failure degrades to keyword-only (the
    // helper logs and returns null, never throws). The leg is injected into
    // the tool factory so search_work_graph fuses it with the keyword leg.
    let semanticLeg = null;
    try {
      const dbHandle = store.db();
      semanticLeg = createSemanticLeg({ db: dbHandle, appConfig });
    } catch (e) {
      console.error(
        '[mm-memory] semantic leg construction failed, staying keyword-only:',
        e.message,
      );
    }
    if (semanticLeg) {
      console.error(
        '[mm-memory] semantic search leg enabled (embeddings: ' +
          JSON.stringify(semanticLeg.status().embedder || {}) +
          ')',
      );
    }
    // createResolveTools wraps createMcpTools and adds the refile decision
    // (MM-42 / BE-4) with sibling-consistent status mapping.
    // MM-68 follow-up (2026-12-15): the yaml memory.mm.search.legWeights
    // (RRF fusion leg weights; equal is the default policy) thread into fusion.
    const searchConfig = (mm && mm.search) || undefined;
    tools = createResolveTools(
      semanticLeg
        ? {
            store,
            vectorSearch: semanticLeg.vectorSearch,
            embedder: semanticLeg.embedder,
            searchConfig,
            libDb: () => getConvDb(store),
          }
        : { store, searchConfig, libDb: () => getConvDb(store) },
    );
    if (!modelLayer) {
      // MM-94: transport resolution + MM-89 tier wiring moved verbatim into
      // the shared buildModelLayer builder (one implementation, reachable by
      // the admin CLI too).
      modelLayer = buildModelLayer(mm, appConfig);
    }
    ensureIngestion(mm);
    // The coexistence switch needs a db handle for its audit log; the store's
    // collection() hatch is deliberately restricted to the two MM collections.
    // Constructed lazily here (needs the store) and cached on the module.
  }
  return tools;
}

// Lazily constructed (needs the store, and the store's client may not be
// connected yet): the switch takes the store itself plus its dbName; the
// driver client is resolved on first use.
async function ensureCoexistence() {
  if (!coexistence) {
    const client = await store.connect(); // the store owns/returns the driver client
    coexistence = createCoexistenceSwitch({
      mmStore: store,
      mongoClient: client,
      dbName: store.dbName,
      config: {
        mmEnabled: true, // this switch is only constructed when mm.enabled
        // assertNoDualWrite probe (FREEZE-SEMANTICS.md): upstream write
        // activity newer than frozenAt = dual-write = forbidden state.
        upstreamWriteProbe: async () => {
          // MM-85 seam: this probe THROWS on failure instead of swallowing
          // errors into []. coexistence.assertNoDualWrite() catches per-check
          // and records checked=false with the reason (fail-open: a probe
          // failure never blocks startup), so GET /state can say WHY the
          // check did not run instead of pretending it was clean.
          const { MongoClient } = require(
            require('../mm-memory/product-b/store').resolveDriverPath(),
          );
          const uri = process.env.MM_UPSTREAM_PROBE_URI || process.env.MONGO_URI;
          if (!uri)
            throw new Error(
              'probe unavailable: no upstream URI configured (MM_UPSTREAM_PROBE_URI / MONGO_URI)',
            );
          const probeClient = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
          await probeClient.connect();
          try {
            const doc = await probeClient
              .db()
              .collection('memories')
              .find({})
              .sort({ updated_at: -1 })
              .limit(1)
              .toArray();
            return doc.length ? [{ at: new Date(doc[0].updated_at), site: 'mongo:memories' }] : [];
          } finally {
            await probeClient.close();
          }
        },
      },
    });
    // FREEZE-SEMANTICS.md — startup dual-write check is ADVISORY, not a
    // refusal to run: a detected dual-write is logged loudly and surfaced
    // via GET /state (dualWrite field, MM-85); the freeze guards remain
    // enforced regardless. The probe is fail-open: no upstream URI or any
    // probe error records checked=false in the state — absence of a
    // detection is NOT proof of no dual-write.
    coexistence
      .assertNoDualWrite()
      .catch((e) => console.error('[mm-memory] assertNoDualWrite at startup:', e.message));
  }
  return coexistence;
}

router.post('/search', ...authed, async (req, res) => {
  try {
    const t = ensureReady(req);
    const out = await t.search_work_graph({
      query: req.body.query,
      userId: req.user.id,
      filters: req.body.filters,
      limit: req.body.limit,
      score_threshold: req.body.score_threshold,
      include_superseded: req.body.include_superseded,
    });
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post('/assumptions', ...authed, async (req, res) => {
  try {
    const t = ensureReady(req);
    const out = await t.list_assumptions({
      userId: req.user.id,
      limit: req.body.limit,
      slug: req.body.slug, // MM-117: server-side per-page filter (the client
      // fetched limit:200 and filtered by slug; pages past the cap showed none)
      domain: req.body.domain, // MM-120: domain filter (personal | reflection | world | unsegmented)
    });
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post('/resolve', ...authed, async (req, res) => {
  try {
    const t = ensureReady(req);
    const out = await t.resolve_assumption({
      userId: req.user.id,
      id: req.body.id,
      slug: req.body.slug,
      decision: req.body.decision,
      // MM-117: the route is the authenticated user's own hand: Confirm here
      // is a personal attestation (owner-attested, promotes without the
      // two-source rule). The MCP channel passes no channel and stays gated.
      channel: 'ui',
      new_text: req.body.new_text,
      title: req.body.title, // MM-42 (BE-4): refile target subject
      quote: req.body.quote,
      reason: req.body.reason,
      // MM-130: supersede target page slug (the "winner"; the row's own page
      // is the loser). Optional: without it the target derives from new_text.
      target_slug: req.body.target_slug,
    });
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── browse endpoints (card B5, server half) ─────────────────────────────────
// Read-only review surface over the store. userId always comes from the
// authenticated session (req.user.id), never from query/body.

function parsePaging(query) {
  const limitRaw = parseInt(query.limit, 10);
  const offsetRaw = parseInt(query.offset, 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
  return { limit, offset };
}

router.get('/pages', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const filter = {};
    if (typeof req.query.status === 'string' && req.query.status) filter.status = req.query.status;
    if (typeof req.query.lifecycle === 'string' && req.query.lifecycle)
      filter.lifecycle = req.query.lifecycle;
    // MM-120: domain filter (personal | reflection | world | unsegmented).
    // 'unsegmented' matches pages whose facts carry no domain (legacy).
    if (typeof req.query.domain === 'string' && req.query.domain) filter.domain = req.query.domain;
    const { limit, offset } = parsePaging(req.query);
    const all = await store.listPages(req.user.id, filter);
    const page = all.slice(offset, offset + limit);
    // MM-41 (BE-3): surface the usage/publish stamps explicitly alongside the
    // full projection (fields may be absent on legacy pages — absent stays
    // absent, never fabricated; the staleness filter treats it as unknown).
    res.json({
      pages: page.map((pg) =>
        Object.assign({}, pg, {
          updated: pg.updated || (pg.front_matter && pg.front_matter.updated) || null,
          last_used: pg.last_used || (pg.front_matter && pg.front_matter.last_used) || null,
        }),
      ),
      total: all.length,
      // MM-121: full-corpus facet counts for the review pills. Computed over
      // the UNFILTERED set; a counting failure degrades to no facets (the
      // client falls back to its own capped counts), never a failed request.
      facets: await store.facetCounts(req.user.id).catch(() => undefined),
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.get('/page', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const slug = req.query.slug;
    if (typeof slug !== 'string' || !slug) {
      res.status(400).json({ error: 'query param slug is required' });
      return;
    }
    const page = await store.getPage(req.user.id, { slug });
    if (!page) {
      res.status(404).json({ error: 'page not found: ' + slug });
      return;
    }
    // Page -> rows link: the store has no direct page->rows key. Ledger rows
    // carry entity.slug (contract v1 5.1), so a page's rows are the rows
    // whose entity.slug equals the page slug. Documented per card B5.
    // m3 fix: entity.slug filter pushed into the query (userId_entitySlug index).
    const rows = await store.listRows(req.user.id, { entitySlug: slug });
    // MM-41 (BE-3): explicit usage/publish stamps on the single-page response
    // too (null when the page never carried them; no fabrication).
    res.json({
      page: Object.assign({}, page, {
        updated: page.updated || (page.front_matter && page.front_matter.updated) || null,
        last_used: page.last_used || (page.front_matter && page.front_matter.last_used) || null,
      }),
      rows,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// MM-65 (BE-12): the page's derived see_also edges (work-graph link layer).
// Read-only; the review UI (MM-64) consumes this. The projection is the
// source: republish rebuilds see_also from the ledger (core/see-also.js).
router.get('/pages/:slug/related', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const slug = req.params.slug;
    if (typeof slug !== 'string' || !slug) {
      res.status(400).json({ error: 'path param slug is required' });
      return;
    }
    const page = await store.getPage(req.user.id, { slug });
    if (!page) {
      res.status(404).json({ error: 'page not found: ' + slug });
      return;
    }
    res.json({ slug, see_also: page.see_also || [] });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// MM-64 (UI-14): the bulk related-graph — every page's see_also edges in ONE
// round trip. The review UI's graph grouping needs the whole projected graph;
// fetching /pages/:slug/related per page would be 296 round trips at the
// current corpus size. One store.listPages call (the same slug-sorted scan
// /pages uses), edges read off the projection (MM-65: republish rebuilds
// see_also from the ledger). Read-only; userId from the session, never input.
router.get('/related-graph', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const all = await store.listPages(req.user.id, {});
    res.json({
      nodes: all.map((pg) => ({ slug: pg.slug, see_also: pg.see_also || [] })),
      total: all.length,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// MM-67 (BE-13): the page's alias state (subject-cluster merge, the
// person-alias pattern). Read-only; the review UI shows the merge and offers
// revoke (POST below). The ledger is the source of truth: `canonical` is
// resolved live from the alias/alias_revoke verdict rows (core/alias.js).
router.get('/pages/:slug/aliases', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const slug = req.params.slug;
    if (typeof slug !== 'string' || !slug) {
      res.status(400).json({ error: 'path param slug is required' });
      return;
    }
    const page = await store.getPage(req.user.id, { slug });
    if (!page) {
      res.status(404).json({ error: 'page not found: ' + slug });
      return;
    }
    const rows = await store.listRows(req.user.id, {});
    const canonical = resolveSlug(rows, slug);
    // Every verdict row touching this slug (alias or alias_revoke, either
    // direction), oldest first - the review surface shows the full history.
    const touching = aliasRows(rows).filter((r) => r.old === slug || r.new === slug);
    res.json({
      slug,
      canonical,
      isAlias: canonical !== slug,
      aliasOf: canonical !== slug ? canonical : undefined,
      rows: touching.map((r) => ({
        kind: r.kind,
        date: r.date,
        old: r.old,
        new: r.new,
        why: r.why,
      })),
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// MM-67 (BE-13): revoke a live alias on this slug. The routes have no generic
// row-append endpoint (POST /resolve is decision-scoped), so the revoke gets
// its own route: it APPENDS a kind=alias_revoke row (deterministic id, the
// reference person-alias formula) - the older alias row is never rewritten.
// Revoking a slug with no live alias is a 409 (nothing to revoke).
router.post('/pages/:slug/alias-revoke', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const slug = req.params.slug;
    if (typeof slug !== 'string' || !slug) {
      res.status(400).json({ error: 'path param slug is required' });
      return;
    }
    const page = await store.getPage(req.user.id, { slug });
    if (!page) {
      res.status(404).json({ error: 'page not found: ' + slug });
      return;
    }
    const rows = await store.listRows(req.user.id, {});
    const canonical = resolveSlug(rows, slug);
    if (canonical === slug) {
      res.status(409).json({ error: 'no live alias on this slug: nothing to revoke' });
      return;
    }
    // The verdict row keeps the reference endpoint order (old = absorbed
    // side, new = canonical side) with a deterministic id, so a replay
    // appends nothing new (store.appendRow dedupes on (userId, id)).
    const [lo, hi] = slug < canonical ? [slug, canonical] : [canonical, slug];
    const today = new Date().toISOString().slice(0, 10);
    const why =
      req.body && typeof req.body.why === 'string' && req.body.why.trim()
        ? req.body.why.trim().slice(0, 200)
        : 'manual revoke via review UI';
    const row = {
      id: aliasRowId('alias_revoke', lo, hi),
      kind: 'alias_revoke',
      date: today,
      old: lo, // absorbed side
      new: hi, // canonical side
      why,
    };
    const appended = await store.appendRow(req.user.id, row);
    res.json({
      slug,
      revoked: true,
      row: {
        kind: appended.kind,
        date: appended.date,
        old: appended.old,
        new: appended.new,
        why: appended.why,
      },
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.get('/state', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const state = await (await ensureCoexistence()).readCoexistenceState();
    res.json(state);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// MM-63 (BE-11): the markdown-replay POST /ingest route is REMOVED. It was a
// migration tool from the pre-MM era (ledger jsonl + page tree file paths via
// memory.mm.ingest.ledger/.pages); the migration is done and the ledger lives in
// the database. Keeping it made the module look file-backed. The import/ tooling
// stays in the repo as ops tooling, reachable only from the command line.

// ── ingestion loop + nightly schedule (handover 2026-12, Part B) ────────────
// The conversation-reading loop (readConversations -> proposeLessons ->
// store.appendRow as lifecycle=assumption rows). Proposals are NEVER
// auto-confirmed: the review UI (POST /resolve) is the gate.

// MM-94: shared builder so the admin CLI (scripts/mm-admin.js) constructs the
// same ingestion stack as the route (one implementation, reachable — MM-87
// lesson). Takes the pieces as arguments; touches no module state except the
// fire-and-forget init logs (identical to the route's behaviour).
function buildIngestionStack({ mmCfg, store, modelLayer, _appConfig }) {
  const { createIngestAdapter } = require('../mm-memory/product-b/ingest');
  const conn =
    (mmCfg && mmCfg.connectionString) || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
  // MM-176: memory.mm.ingest.convLimit threads the reader window through the
  // SAME mmCfg block the scheduler reads intervalHours from. Absent or
  // non-finite: the adapter's own 300 default stands (unchanged behavior).
  // Window semantics: conversations sort {updatedAt:-1}; history beyond
  // convLimit is NEVER reachable by any pass — full coverage needs
  // convLimit >= total conversations (see docs/handover MM-176).
  const ingestAdapter = createIngestAdapter({
    connectionString: conn,
    dbName: process.env.MM_LIBRECHAT_DB || 'LibreChat',
    stateDbName: (mmCfg && mmCfg.dbName) || 'mm_memory',
    limit: mmCfg && mmCfg.ingest ? mmCfg.ingest.convLimit : undefined,
  });
  ingestAdapter
    .initState()
    .catch((e) => console.error('[mm-memory] ingest pointer index init failed:', e.message));
  // MM-39 (BE-2): the two new passes need the per-user prompt store (prompt
  // slots + prompt hashes). Same connection discipline as the prompt-store
  // routes; the loop reads the per-pass toggles from memory.mm.ingest.passes.
  const promptsCfg = (mmCfg && mmCfg.prompts) || {};
  const ingestionPromptStore = createPromptStore({
    connectionString:
      (mmCfg && mmCfg.connectionString) || process.env.MM_MONGO_URI || process.env.MONGO_URI,
    dbName: (mmCfg && mmCfg.dbName) || 'mm_memory',
    adminEditable: promptsCfg.adminEditable === true,
    config: promptsCfg, // BE-6: memory.mm.prompts.defaults override the seeded texts
  });
  ingestionPromptStore
    .init()
    .catch((e) => console.error('[mm-memory] prompt store init failed:', e.message));
  // MM-48: per-user pass preferences. The loop consults the effective state
  // (ceiling AND user pref) per user; same connection discipline as the
  // prompt store. Without a prefs store the loop keeps the MM-39 behaviour.
  let conn48 = (mmCfg && mmCfg.connectionString) || process.env.MM_MONGO_URI;
  if (!conn48 && process.env.MONGO_URI) {
    conn48 = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/'); // strip the db path
  }
  const passPrefsStore = createPassPrefsStore({
    connectionString: conn48,
    dbName: (mmCfg && mmCfg.dbName) || 'mm_memory',
    config: mmCfg || {},
  });
  // MM-114: the ingestion loop refreshes page vectors on its MM-110 surgical
  // republish. The semantic leg is constructed here from the SAME config
  // shape the search path uses (createSemanticLeg never throws; disabled or
  // failing construction degrades to null = keyword/vector-free, and the
  // leg reports its own state). Injection via the `embedder` option wins
  // inside the loop; here we pass the constructed leg's embedder.
  let ingestEmbedder = null;
  try {
    const leg = createSemanticLeg({
      db: typeof store.db === 'function' ? store.db() : null,
      appConfig: { memory: { mm: mmCfg || {} } },
    });
    ingestEmbedder = leg ? leg.embedder : null;
  } catch (e) {
    console.error('[mm-memory] ingestion embedder construction failed, no vectors:', e.message);
  }
  const loop = createIngestionLoop({
    store,
    modelLayer,
    ingestAdapter,
    config: { memory: { mm: mmCfg || {} } },
    embedder: ingestEmbedder,
    promptStore: ingestionPromptStore,
    passPrefs: passPrefsStore,
    passes: {
      agentImprovementPass: createAgentImprovementPass({ promptStore: ingestionPromptStore }),
      personalLearningPass: createPersonalLearningPass({ promptStore: ingestionPromptStore }),
      runDistillSubPass,
      // MM-90: the link-growth judge reads the 'link-judge' prompt-store
      // slot; the loop's ensureLinkGrowth passes its promptStore through.
    },
  });
  return { ingestAdapter, promptStore: ingestionPromptStore, passPrefs: passPrefsStore, loop };
}

function ensureIngestion(mmCfg) {
  if (ingestLoop) return ingestLoop;
  // MM-94: the stack construction moved verbatim into buildIngestionStack;
  // the module-level ingestAdapter/ingestLoop are cached here as before.
  const stack = buildIngestionStack({ mmCfg, store, modelLayer });
  _ingestAdapter = stack.ingestAdapter;
  ingestLoop = stack.loop;

  // Nightly schedule: in-process timer, started once per process.
  if (!schedulerState) {
    schedulerState = startIngestionScheduler({
      appConfig: { memory: { mm: Object.assign({}, mmCfg, { enabled: true }) } },
      // MM-138: the shared running guard (no ingest/relink overlap).
      runPass: async (opts) => {
        if (mmRunGuard.current) {
          console.log('[mm-memory] scheduled ingestion skipped: another MM run is in flight');
          return {
            users: [],
            proposals: 0,
            persisted: 0,
            failedRows: 0,
            conversationsProcessed: 0,
            skipped: 'relink-in-flight',
          };
        }
        mmRunGuard.current = true;
        try {
          return await ingestLoop.runPass(opts);
        } finally {
          mmRunGuard.current = false;
        }
      },
      log: (m) => console.log(m),
      running: mmRunGuard,
    });
    if (schedulerState.started) {
      console.log(
        `[mm-memory] nightly ingestion scheduled every ${schedulerState.intervalHours}h (in-container)`,
      );
    }
    // MM-138: the relink timer (Option A, design doc §3): a SECOND
    // in-process timer driven by memory.mm.relinkIntervalHours (SEPARATE
    // knob, Erik ruling 2026-12-18). INERT unless the knob is present and
    // positive, so shipping this code changes no behaviour until Erik's
    // yaml sets it. The two ticks share an in-process running guard (no
    // overlap).
    relinkSchedulerState = startRelinkScheduler({
      appConfig: { memory: { mm: Object.assign({}, mmCfg, { enabled: true }) } },
      runPass: (opts) => ingestLoop.runLinkPassOnly(opts),
      log: (m) => console.log(m),
      running: mmRunGuard,
    });
    if (relinkSchedulerState.started) {
      console.log(
        `[mm-memory] nightly relink scheduled every ${relinkSchedulerState.intervalHours}h (in-container)`,
      );
    }
  }
  return ingestLoop;
}

router.post('/ingest/run', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const mm = req.config && req.config.memory && req.config.memory.mm;
    const isAdmin = await isAdminUser(req.user);
    const allUsers = !!(mm && mm.ingest && mm.ingest.allUsersOnRun) && isAdmin;
    const loop = ensureIngestion(mm || {});
    const summary = await loop.runPass(allUsers ? {} : { userId: req.user.id });
    res.json(summary);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── digest endpoint (card B6) ────────────────────────────────────────────────
// Deterministic review digest: lifecycle counts, sources, staleness markers.
// No LLM call in its path. Passive half of the review loop.

router.get('/digest', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const { createDigest } = require('../mm-memory/product-b/digest');
    const digest = createDigest({ store });
    const summary = await digest.generate(req.user.id);
    res.json(summary);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── cost meter + backfill estimate (card B7) ─────────────────────────────────
// Meter: calls per run, tokens per phase, per user. Visible per run.
// Backfill: opt-in with disclosed estimate. Refuses to start without explicit
// confirmation (the caller must pass confirm: true).

router.get('/cost', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    // Admin-only: the meter snapshot is GLOBAL (byUser buckets for every
    // user). Exposing it to any authenticated user leaks cross-user token
    // spend. Same gate as /rebuild and /ingest/run.
    const isAdmin = await isAdminUser(req.user);
    if (!isAdmin) {
      return res.status(403).json({ error: 'cost meter is admin-only' });
    }
    const snapshot = modelLayer.meter.snapshot();
    res.json({
      meter: snapshot,
      zeroLLM: modelLayer.zeroLLM,
      note: modelLayer.zeroLLM
        ? 'No model transport configured. All LLM-dependent paths are in zero-LLM mode (deterministic verdicts, zero cost).'
        : 'Model transport active. Costs accumulate per run.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── admin cost-visibility (MM-92) ───────────────────────────────────────────
// GET /cost/overview — ACTUAL spend (persisted per-run snapshots in
// mm_cost_events, by pass / by user / by month) + PROJECTED nightly cost
// (last nightly run x cadence) + PROJECTED rebuild cost (the existing
// { mode: "estimate" } plan path, priced at read time). Admin-only with the
// EXACT MM-91 /cost predicate. Money is computed at READ time from stored
// tokens x current memory.mm.cost.prices (never stored, so a price change
// does not rewrite history); with no prices configured the response is
// tokens-only (no fabricated zero). Empty snapshot history => the nightly
// projection says data:"no-data" instead of zero-as-fact.
// Query filters (all optional): runKind, userId, since (ISO date).

router.get('/cost/overview', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    // Same isAdmin predicate as MM-91's /cost gate and /rebuild.
    const isAdmin = await isAdminUser(req.user);
    if (!isAdmin) {
      return res.status(403).json({ error: 'cost overview is admin-only' });
    }
    const mm = req.config && req.config.memory && req.config.memory.mm;
    const { createCostAggregator, rebuildMoney } = require('../mm-memory/product-b/cost-events');
    const { TYPICAL_TOKENS } = require('../mm-memory/product-b/rebuild');
    const costCfg = (mm && mm.cost) || {};
    const prices = costCfg.prices && typeof costCfg.prices === 'object' ? costCfg.prices : {};
    const agg = createCostAggregator({ store, prices });

    // Rebuild projection: the SAME estimate path as POST /rebuild
    // { mode: "estimate" } (one scan path, so the projection cannot drift
    // from what the run would do). Read-only: planFor makes no model call.
    let rebuildProjection = null;
    try {
      const runner = ensureRebuild(req);
      const userIds = await runner.listUserIds();
      const plans = [];
      for (const uid of userIds)
        plans.push((await runner.estimate({ userId: uid, scope: 'user' })).plan);
      const totals = plans.reduce(
        (acc, p) => ({
          conversations: acc.conversations + p.conversations,
          estimated_new_calls: acc.estimated_new_calls + p.estimated_new_calls,
          estimated_input_tokens: acc.estimated_input_tokens + p.estimated_tokens.input,
          estimated_output_tokens: acc.estimated_output_tokens + p.estimated_tokens.output,
          estimated_total_tokens: acc.estimated_total_tokens + p.estimated_tokens.total,
        }),
        {
          conversations: 0,
          estimated_new_calls: 0,
          estimated_input_tokens: 0,
          estimated_output_tokens: 0,
          estimated_total_tokens: 0,
        },
      );
      rebuildProjection = {
        scope: 'all',
        users: plans.length,
        plans,
        totals,
        note: 'Read-only estimate (POST /rebuild { mode: "estimate" } is the same scan path). Memoised conversations cost zero new calls.',
      };
      const money = rebuildMoney(plans, prices, TYPICAL_TOKENS);
      if (money) rebuildProjection.totals.money = money;
    } catch (e) {
      // A rebuild-estimate failure must not blind the actual-spend view.
      rebuildProjection = { scope: 'all', error: e.message };
    }

    const q = req.query || {};
    const since = typeof q.since === 'string' && q.since ? new Date(q.since) : undefined;
    const until = typeof q.until === 'string' && q.until ? new Date(q.until) : undefined;
    const overview = await agg.overview({
      runKind: typeof q.runKind === 'string' && q.runKind ? q.runKind : undefined,
      userId: typeof q.userId === 'string' && q.userId ? q.userId : undefined,
      since: since && !isNaN(since.getTime()) ? since : undefined,
      until: until && !isNaN(until.getTime()) ? until : undefined,
      intervalHours: mm && mm.ingest && mm.ingest.intervalHours,
      rebuildProjection,
    });
    res.json({
      ...overview,
      live: modelLayer ? modelLayer.meter.snapshot() : null, // process-lifetime meter, for cross-checking
      zeroLLM: !!(modelLayer && modelLayer.zeroLLM),
      pricesConfigured: Object.keys(prices).length > 0,
      note: 'actual = persisted per-run snapshots (mm_cost_events); projection.nightly = last nightly run x cadence; projection.rebuild = the { mode: "estimate" } plan path. Money is computed at read time from memory.mm.cost.prices; unpriced tiers report tokens only.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post('/backfill/estimate', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    const userId = req.user.id;
    const [pages, rows] = await Promise.all([
      store.listPages(userId, {}),
      store.listRows(userId, {}),
    ]);

    // Deterministic estimate: each page needs ~1 extraction call (avg 800 input
    // tokens, 200 output), each ledger row needs ~0.3 pair-check calls (avg
    // 400 input, 100 output). These are configurable constants, not learned.
    const TOKENS_PER_PAGE_INPUT = 800;
    const TOKENS_PER_PAGE_OUTPUT = 200;
    const TOKENS_PER_ROW_PAIRCHECK = 400;
    const TOKENS_PER_ROW_OUTPUT = 100;
    const PAIRCHECK_RATIO = 0.3; // only 30% of rows trigger a pair-check

    const pageInput = pages.length * TOKENS_PER_PAGE_INPUT;
    const pageOutput = pages.length * TOKENS_PER_PAGE_OUTPUT;
    const rowCount = Math.ceil(rows.length * PAIRCHECK_RATIO);
    const rowInput = rowCount * TOKENS_PER_ROW_PAIRCHECK;
    const rowOutput = rowCount * TOKENS_PER_ROW_OUTPUT;
    const totalInput = pageInput + rowInput;
    const totalOutput = pageOutput + rowOutput;

    res.json({
      pages: pages.length,
      ledger_rows: rows.length,
      estimated_calls: pages.length + rowCount,
      estimated_input_tokens: totalInput,
      estimated_output_tokens: totalOutput,
      estimated_total_tokens: totalInput + totalOutput,
      assumptions: {
        tokens_per_page_input: TOKENS_PER_PAGE_INPUT,
        tokens_per_page_output: TOKENS_PER_PAGE_OUTPUT,
        tokens_per_row_paircheck: TOKENS_PER_ROW_PAIRCHECK,
        paircheck_ratio: PAIRCHECK_RATIO,
      },
      requires_confirmation: true,
      note: 'POST /api/mm-memory/backfill/run with { confirm: true } to execute. Without confirm, this endpoint is read-only.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post('/backfill/run', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    if (!req.body || req.body.confirm !== true) {
      return res.status(400).json({
        error: 'backfill requires explicit confirmation',
        hint: 'POST with { confirm: true } after reviewing GET /api/mm-memory/backfill/estimate',
      });
    }
    // In zero-LLM mode, backfill is a no-op (all verdicts are deterministic).
    // When a transport is configured, this would iterate pages and run extraction.
    if (modelLayer.zeroLLM) {
      return res.json({
        status: 'no-op',
        reason: 'zero-LLM mode: no model transport configured, nothing to backfill',
        meter: modelLayer.meter.snapshot(),
      });
    }
    // Future: actual backfill loop here
    res.status(501).json({ error: 'backfill execution not yet implemented (transport required)' });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── rebuild endpoint (card BE-7 / MM-45) ─────────────────────────────────────
// Admin-gated, confirm-gated, cost-estimated rebuild: re-run ingestion over
// the caller's PAST conversations under the CURRENT effective prompts.
// Estimate is a MODE of this one endpoint ({ mode: "estimate" }), not a
// separate path: estimate and run share one scan path, so the estimate
// cannot drift from what the run would do (rationale in product-b/rebuild.js).
// Admin check mirrors /ingest/run exactly (isAdminUser, MM-96 capability gate).
// scope: "all" (all-users variant) requires the same admin + confirm gate.

let rebuildRunner = null;
function ensureRebuild(req) {
  if (rebuildRunner) return rebuildRunner;
  const mm = req.config && req.config.memory && req.config.memory.mm;
  const { createRebuild } = require('../mm-memory/product-b/rebuild');
  const promptsCfg = (mm && mm.prompts) || {};
  // Same connection discipline as the prompt-store routes.
  let conn = (mm && mm.connectionString) || process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) {
    conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/'); // strip the db path
  }
  const dbName = (mm && mm.dbName) || 'mm_memory';
  const ps = createPromptStore({
    connectionString: conn,
    dbName,
    adminEditable: promptsCfg.adminEditable === true,
    config: promptsCfg, // BE-6: yaml defaults ride per-request config
  });
  const { createIngestAdapter } = require('../mm-memory/product-b/ingest');
  const adapter = createIngestAdapter({
    connectionString: conn,
    dbName: process.env.MM_LIBRECHAT_DB || 'LibreChat',
    stateDbName: dbName,
    // MM-176: the rebuild path constructs its OWN adapter (not through
    // buildIngestionStack), so the same convLimit knob must be threaded here
    // or an admin rebuild silently re-truncates to 300 while the nightly runs
    // raised. Same source (memory.mm.ingest.convLimit), same undefined-means-
    // default semantics as the builder above.
    limit: mm && mm.ingest ? mm.ingest.convLimit : undefined,
  });
  const {
    createAgentImprovementPass,
    createPersonalLearningPass,
    runDistillSubPass,
  } = require('../mm-memory/product-b/ingest-passes');
  // MM-65 follow-up (2026-12-15, rebuild gap): the graph-pass toggles
  // ride the same config surface as the nightly (memory.mm.ingest.passes), so
  // a rebuild honours linkGrowth/aliasMerge exactly as the loop does.
  const passesCfg = (mm && mm.ingest && mm.ingest.passes) || {};
  rebuildRunner = createRebuild({
    store,
    modelLayer,
    ingestAdapter: adapter,
    promptStore: ps,
    ingestLoop: ensureIngestion(mm || {}),
    passes: {
      agentImprovementPass: createAgentImprovementPass({ promptStore: ps }),
      personalLearningPass: createPersonalLearningPass({ promptStore: ps }),
      runDistillSubPass,
      // MM-112: linkGrowth accepts BOTH forms (boolean true legacy AND the
      // object block); rebuild.js resolves the enabled key itself.
      linkGrowth: passesCfg.linkGrowth,
      aliasMerge: passesCfg.aliasMerge === true,
    },
  });
  return rebuildRunner;
}

router.post('/rebuild', ...authed, async (req, res) => {
  try {
    ensureReady(req);
    // Admin-only, exactly the /ingest/run pattern.
    const isAdmin = await isAdminUser(req.user);
    if (!isAdmin) {
      return res.status(403).json({ error: 'rebuild is admin-only' });
    }
    const body = req.body || {};
    const scope = body.scope === 'all' ? 'all' : 'user';
    const runner = ensureRebuild(req);

    // Users in scope. scope "all" lists through the runner's OWN adapter
    // (same connection discipline as the rest of the endpoint; never a
    // second, differently-configured connection).
    let userIds;
    if (scope === 'all') {
      userIds = await runner.listUserIds();
    } else {
      userIds = [req.user.id];
    }

    if (body.mode === 'estimate') {
      // Read-only: no model call, no write, no pointer movement.
      const plans = [];
      for (const uid of userIds) plans.push(await runner.estimate({ userId: uid, scope }));
      const totals = plans.reduce(
        (acc, p) => ({
          conversations: acc.conversations + p.plan.conversations,
          estimated_new_calls: acc.estimated_new_calls + p.plan.estimated_new_calls,
          estimated_input_tokens: acc.estimated_input_tokens + p.plan.estimated_tokens.input,
          estimated_output_tokens: acc.estimated_output_tokens + p.plan.estimated_tokens.output,
          estimated_total_tokens: acc.estimated_total_tokens + p.plan.estimated_tokens.total,
        }),
        {
          conversations: 0,
          estimated_new_calls: 0,
          estimated_input_tokens: 0,
          estimated_output_tokens: 0,
          estimated_total_tokens: 0,
        },
      );
      return res.json({
        mode: 'estimate',
        scope,
        users: plans.length,
        totals,
        plans: scope === 'all' ? plans.map((p) => p.plan) : plans[0].plan,
        requires_confirmation: true,
        note: 'POST /api/mm-memory/rebuild with { confirm: true } to execute. Memoised conversations (unchanged prompts over unchanged transcripts) cost zero new calls.',
      });
    }

    // Run refuses without explicit confirmation, mirroring /backfill/run.
    if (body.confirm !== true) {
      return res.status(400).json({
        error: 'rebuild requires explicit confirmation',
        hint: 'POST with { confirm: true } after reviewing { mode: "estimate" } on this endpoint',
      });
    }
    const summary = await runner.run(scope === 'all' ? { userIds } : { userId: req.user.id });
    res.json(summary);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── config surface (card MM-40 / UI-4) ───────────────────────────────────────
// Read-only deployment-config surfacing: NO module behavior change. The
// per-pass toggles mirror the ingest loop's own resolution exactly
// (product-b/ingest-loop.js: passesCfg[key] !== false, default true), and
// defaultsProvenance mirrors admin-defaults.js loadDefaults precedence:
// a non-empty string under memory.mm.prompts.defaults[slot] (librechat.yaml)
// is a 'yaml' default, otherwise the shipped text file is the default.
// Deliberately NOT admin-gated: this is non-secret deployment metadata the
// review UI renders for every user (no userId involved).

router.get('/config', ...authed, async (req, res) => {
  try {
    const appConfig = req.config;
    const mm = appConfig && appConfig.memory && appConfig.memory.mm;
    if (!mm || !mm.enabled) {
      return res.status(404).json({ error: 'MM memory module is not enabled' });
    }
    const ingestCfg = (mm.ingest && typeof mm.ingest.passes === 'object' && mm.ingest.passes) || {};
    // Same default-true semantics as the ingest loop's toggle(): only an
    // explicit false disables a pass.
    // MM-70: linkJudge joins the surface, resolved from the NESTED
    // linkGrowth.judgeEnabled ceiling (same shared function as the
    // pass-prefs routes; the UI reads this for defaults provenance only).
    const passes = {
      extraction: ingestCfg.extraction !== false,
      agentImprovement: ingestCfg.agentImprovement !== false,
      personalLearning: ingestCfg.personalLearning !== false,
      linkJudge: ceilingFromConfig(ingestCfg).linkJudge,
    };
    const defaultsCfg =
      (mm.prompts && typeof mm.prompts.defaults === 'object' && mm.prompts.defaults) || {};
    const defaultsProvenance = {};
    // MM-70: link-judge joins the provenance surface (the slot exists in
    // the prompt store; the client renders the three slot cards, the judge
    // toggle card carries no provenance label).
    for (const slot of [
      'memory-extraction',
      'agent-improvement',
      'personal-learning',
      'link-judge',
    ]) {
      const override = defaultsCfg[slot];
      defaultsProvenance[slot] =
        typeof override === 'string' && override.trim().length > 0 ? 'yaml' : 'file';
    }
    res.json({ passes, defaultsProvenance });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── per-user pass preferences (card MM-48) ───────────────────────────────────
// The deployment config memory.mm.ingest.passes is the ADMIN CEILING: a pass
// disabled in config cannot be enabled by a user; a pass enabled in config
// is user-choosable. GET returns { ceiling, user } (user = the effective
// booleans for the authenticated user, ceiling values when the user has no
// stored doc). PUT clamps to the ceiling (attempts to enable a config-disabled
// pass are forced off, reported in `clamped`) and is last-write-wins: no
// revisions (product-b/user-pass-prefs.js header). GET /config above is
// UNCHANGED: it keeps serving the raw deployment ceiling.

const passPrefsStores = new Map();

function ensurePassPrefsStore(req) {
  ensureReady(req);
  const appConfig = req.config;
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  // Same connection discipline as the prompt-store routes.
  let conn = (mm && mm.connectionString) || process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) {
    conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/'); // strip the db path
  }
  const dbName = (mm && mm.dbName) || 'mm_memory';
  const key = `${conn || ''}|${dbName}`;
  let ps = passPrefsStores.get(key);
  if (!ps) {
    ps = createPassPrefsStore({ connectionString: conn, dbName, config: mm || {} });
    passPrefsStores.set(key, ps);
  }
  return ps;
}

// Ceiling resolution from the request config: same default-true semantics as
// GET /config (only an explicit false disables a pass). MM-70: delegated to
// user-pass-prefs.ceilingFromConfig so the route and the store can never
// disagree (linkJudge reads the NESTED linkGrowth.judgeEnabled ceiling).
function ceilingOf(req) {
  const mm = req.config && req.config.memory && req.config.memory.mm;
  const ingestCfg =
    (mm && mm.ingest && typeof mm.ingest.passes === 'object' && mm.ingest.passes) || {};
  return ceilingFromConfig(ingestCfg);
}

router.get('/pass-prefs', ...authed, async (req, res) => {
  try {
    const ps = ensurePassPrefsStore(req);
    const out = await ps.getEffective(req.user.id);
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Registered through the method-resolving form below: the express stub in
// the route tests records get/post only and lacks `put`, so a bare
// router.put(...) call would crash those harnesses at load time. The
// resolver falls back to POST when `put` is absent (stub routers), so the
// existing suites keep loading and this test suite finds the handler.
const registerPassPrefs = typeof router.put === 'function' ? 'put' : 'post';
router[registerPassPrefs]('/pass-prefs', ...authed, async (req, res) => {
  try {
    const ps = ensurePassPrefsStore(req);
    const body = req.body || {};
    if (!body.passes || typeof body.passes !== 'object') {
      return res.status(400).json({ error: 'body param passes is required (object of booleans)' });
    }
    const out = await ps.setPasses(req.user.id, body.passes);
    res.json({ ceiling: ceilingOf(req), user: out.doc.passes, clamped: out.clamped });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
// ── prompt endpoints (card BE-1 / MM-38) ─────────────────────────────────────
// Per-user prompt store over the three slots (memory-extraction,
// agent-improvement, personal-learning). userId always comes from the
// authenticated session (req.user.id), never from input. Admin editability
// comes from module config memory.mm.prompts.adminEditable (default false).

// One prompt store per (connectionString, dbName, adminEditable) tuple: the
// admin flag is read from config at construction time and cached, so a config
// flip requires a new instance (keyed rebuild below).
const promptStores = new Map();

function ensurePromptStore(req) {
  ensureReady(req);
  const appConfig = req.config;
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  const promptsCfg = (mm && mm.prompts) || {};
  const adminEditable = promptsCfg.adminEditable === true;
  // Same connection discipline as the main store: explicit
  // mm.connectionString, then MM_MONGO_URI, then the host MONGO_URI with
  // the db path stripped (the store appends dbName itself).
  let conn = (mm && mm.connectionString) || process.env.MM_MONGO_URI;
  if (!conn && process.env.MONGO_URI) {
    conn = process.env.MONGO_URI.replace(/\/[^/]*\/?$/, '/'); // strip the db path
  }
  const dbName = (mm && mm.dbName) || 'mm_memory';
  const key = `${conn || ''}|${dbName}|${adminEditable}`;
  let ps = promptStores.get(key);
  if (!ps) {
    ps = createPromptStore({
      connectionString: conn,
      dbName,
      adminEditable,
      // BE-6: memory.mm.prompts (incl. per-slot `defaults` strings from
      // librechat.yaml) reaches the store; non-empty defaults win over the
      // shipped prompt files.
      config: promptsCfg,
    });
    promptStores.set(key, ps);
  }
  return ps;
}

function promptSlotError(e, res) {
  // Unknown slot -> 400; everything else falls through to the generic handler.
  if (/unknown prompt slot/.test(e.message)) {
    res.status(400).json({ error: e.message });
    return true;
  }
  return false;
}

router.get('/prompts', ...authed, async (req, res) => {
  try {
    const ps = ensurePromptStore(req);
    const slots = await ps.listSlots(req.user.id);
    res.json({
      prompts: slots,
      overridable: ps.adminEditable === true,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Slot resolution: express fills req.params.slot from the :slot path
// segment; the stub-router harness (tests/test-prompt-routes.js, the
// test-browse-routes.js pattern) passes it through as params or query, and
// the req.query.slot fallback mirrors the /page handler's query.slug style.
function promptSlotOf(req) {
  if (req.params && typeof req.params.slot === 'string') return req.params.slot;
  if (req.query && typeof req.query.slot === 'string') return req.query.slot;
  return null;
}

// Distinct literal paths (no :params): the stub-router harness keys handlers
// by path tuple, and duplicate paths would collide in a plain object map.
// In real express both the literal and :slot forms resolve; the literal
// covers the documented surface.
router.get('/prompts/:slot', ...authed, async (req, res) => {
  try {
    const ps = ensurePromptStore(req);
    const slot = promptSlotOf(req);
    if (!slot) {
      res.status(400).json({ error: 'slot is required' });
      return;
    }
    const current = await ps.getCurrentPrompt(req.user.id, slot);
    res.json({ prompt: current, overridable: ps.adminEditable === true });
  } catch (e) {
    if (!promptSlotError(e, res)) res.status(e.status || 500).json({ error: e.message });
  }
});

router.get('/prompts/:slot/history', ...authed, async (req, res) => {
  try {
    const ps = ensurePromptStore(req);
    const slot = promptSlotOf(req);
    if (!slot) {
      res.status(400).json({ error: 'slot is required' });
      return;
    }
    const history = await ps.getHistory(req.user.id, slot);
    res.json({ slot, history });
  } catch (e) {
    if (!promptSlotError(e, res)) res.status(e.status || 500).json({ error: e.message });
  }
});

router.post('/prompts/:slot', ...authed, async (req, res) => {
  try {
    const ps = ensurePromptStore(req);
    const slot = promptSlotOf(req);
    if (!slot) {
      res.status(400).json({ error: 'slot is required' });
      return;
    }
    const text = req.body && req.body.text;
    if (typeof text !== 'string' || text.trim().length === 0) {
      return res.status(400).json({ error: 'body param text is required (non-empty string)' });
    }
    // Read-only deployments reject before the store's own guard, with a 403.
    if (ps.adminEditable !== true) {
      return res.status(403).json({
        error:
          'prompt revisions are not editable in this deployment (memory.mm.prompts.adminEditable is false)',
      });
    }
    const revision = await ps.appendRevision(req.user.id, slot, text, 'user');
    res.json({ revision });
  } catch (e) {
    if (!promptSlotError(e, res)) res.status(e.status || 500).json({ error: e.message });
  }
});

module.exports = router;
// Also expose the router itself so tests can introspect registered handlers
// without an HTTP stack (module.exports.router === module.exports here).
module.exports.router = router;
// MM-94: shared builders so the admin CLI (scripts/mm-admin.js) constructs the
// same ingestion stack as the route (one implementation, reachable — MM-87 lesson).
module.exports.buildModelLayer = buildModelLayer;
module.exports.buildIngestionStack = buildIngestionStack;
