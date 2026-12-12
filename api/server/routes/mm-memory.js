const express = require('express');
const { requireJwtAuth } = require('~/server/middleware');
const { createMcpTools } = require('../mm-memory/product-b/mcp-tools');
const { createStore } = require('../mm-memory/product-b/store');

// MM memory module (opt-in). Enabled via appConfig.memory.mmEnabled.
// userId is taken from the authenticated session (req.user.id), never from input.
const router = express.Router();

let tools = null;
let store = null;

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
  }
  return tools;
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

module.exports = router;
