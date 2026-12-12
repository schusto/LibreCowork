const express = (() => {
  try {
    return require('express');
  } catch (e) {
    // No express available (unit tests invoke the handlers directly).
    return { Router: () => ({ get: () => {}, post: () => {} }) };
  }
})();
const { requireJwtAuth } = (() => {
  try {
    return require('~/server/middleware');
  } catch (e) {
    return { requireJwtAuth: (req, res, next) => next() };
  }
})();
const { createMcpTools } = require('../mm-memory/product-b/mcp-tools');
const { createStore } = require('../mm-memory/product-b/store');
const { createCoexistenceSwitch } = require('../mm-memory/product-b/coexistence');
const { toLedgerRow, toPageProjection, loadLedger } = require('../mm-memory/import/import-live-state');

// MM memory module (opt-in). Enabled via appConfig.memory.mmEnabled.
// userId is taken from the authenticated session (req.user.id), never from input.
const router = express.Router();

let tools = null;
let store = null;
let coexistence = null;

function ensureReady(req) {
  const appConfig = req.config;
  const mm = appConfig && appConfig.memory && appConfig.memory.mm;
  if (!mm || !mm.enabled) {
    const err = new Error('MM memory module is not enabled');
    err.status = 404;
    throw err;
  }
  if (!store) {
    store = createStore({
      connectionString: mm.connectionString || process.env.MM_MONGO_URI,
      dbName: mm.dbName || 'mm_memory',
    });
    tools = createMcpTools({ store });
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
    });
  }
  return coexistence;
}

router.post('/search', requireJwtAuth, async (req, res) => {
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

router.post('/assumptions', requireJwtAuth, async (req, res) => {
  try {
    const t = ensureReady(req);
    const out = await t.list_assumptions({ userId: req.user.id, limit: req.body.limit });
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.post('/resolve', requireJwtAuth, async (req, res) => {
  try {
    const t = ensureReady(req);
    const out = await t.resolve_assumption({
      userId: req.user.id,
      id: req.body.id,
      slug: req.body.slug,
      decision: req.body.decision,
      new_text: req.body.new_text,
      quote: req.body.quote,
      reason: req.body.reason,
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

router.get('/pages', requireJwtAuth, async (req, res) => {
  try {
    ensureReady(req);
    const filter = {};
    if (typeof req.query.status === 'string' && req.query.status) filter.status = req.query.status;
    if (typeof req.query.lifecycle === 'string' && req.query.lifecycle) filter.lifecycle = req.query.lifecycle;
    const { limit, offset } = parsePaging(req.query);
    const all = await store.listPages(req.user.id, filter);
    res.json({ pages: all.slice(offset, offset + limit), total: all.length });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.get('/page', requireJwtAuth, async (req, res) => {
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
    const rows = (await store.listRows(req.user.id, {})).filter(
      (r) => r.entity && r.entity.slug === slug,
    );
    res.json({ page, rows });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.get('/state', requireJwtAuth, async (req, res) => {
  try {
    ensureReady(req);
    const state = await (await ensureCoexistence()).readCoexistenceState();
    res.json(state);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// POST /ingest — manual ingestion trigger. Replays the live work-graph state
// (ledger jsonl + page tree) into the MM store for the authenticated user.
// Paths come from appConfig.memory.mm.ingest (never from the request body);
// the body may only narrow the run ({ ledgerOnly?, pagesOnly?, dryRun? }).
// Idempotent: ledger appendRow is idempotent by (userId,id), pages upsert by
// (userId,slug). This is the manual half of the nightly; the nightly agent
// calls the same code path on a schedule.
router.post('/ingest', requireJwtAuth, async (req, res) => {
  try {
    ensureReady(req);
    const appConfig = req.config;
    const mm = appConfig && appConfig.memory && appConfig.memory.mm;
    const ingest = (mm && mm.ingest) || {};
    const ledgerPath = ingest.ledger || process.env.MM_INGEST_LEDGER;
    const pagesDir = ingest.pages || process.env.MM_INGEST_PAGES;
    const opts = req.body || {};
    if (!ledgerPath && !pagesDir) {
      return res.status(400).json({ error: 'no ingest source configured (memory.mm.ingest.ledger / .pages)' });
    }

    const fs = require('fs');
    const path = require('path');
    const result = { ledger: { ok: 0, skipped: 0 }, pages: { ok: 0, skipped: 0 }, dryRun: !!opts.dryRun };

    if (ledgerPath && !opts.pagesOnly) {
      const rows = loadLedger(ledgerPath);
      if (opts.dryRun) {
        let lesson = 0, typed = 0, skipped = 0;
        for (const r of rows) {
          const m = toLedgerRow(r);
          if (!m) { skipped++; continue; }
          if (m.kind) typed++; else lesson++;
        }
        result.ledger = { ok: lesson + typed, skipped, dryRun: true, lesson, typed };
      } else {
        for (const r of rows) {
          const m = toLedgerRow(r);
          if (!m) { result.ledger.skipped++; continue; }
          try { await store.appendRow(req.user.id, m); result.ledger.ok++; }
          catch (e) { result.ledger.skipped++; }
        }
      }
    }

    if (pagesDir && !opts.ledgerOnly && !opts.dryRun) {
      const wiki = require('../mm-memory/core/wiki-format');
      const files = fs.readdirSync(pagesDir).filter((f) => f.endsWith('.md'));
      for (const f of files) {
        const slug = f.replace(/\.md$/, '');
        try {
          const parsed = wiki.parsePage(fs.readFileSync(path.join(pagesDir, f), 'utf8'));
          await store.upsertPage(req.user.id, toPageProjection(slug, parsed));
          result.pages.ok++;
        } catch (e) { result.pages.skipped++; }
      }
    } else if (pagesDir && opts.dryRun) {
      result.pages = { ok: 0, skipped: 0, dryRun: true, note: 'page dry-run counts ledger only' };
    }

    res.json(result);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

module.exports = router;
// Also expose the router itself so tests can introspect registered handlers
// without an HTTP stack (module.exports.router === module.exports here).
module.exports.router = router;
