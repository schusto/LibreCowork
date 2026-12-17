#!/usr/bin/env node
'use strict';
// test-mm92-cost-visibility.js — MM-92: admin cost-visibility.
//
// Erik's ask: "some kind of review possibility for admins to judge the actual
// and needed tokens to keep the memory alive, what a complete rebuild could
// cost." The meter (core/model.js createMeter) is in-process memory: a restart
// zeroes it and there is no time axis, so "actual spend by month" is
// impossible from it alone (MM-76 report §4.2).
//
// What this suite pins:
//   (a) snapshot persistence — a run (ingest nightly pass, rebuild) writes a
//       timestamped snapshot to an isolated collection (mm_cost_events) in the
//       MM store; a FRESH store instance (restart simulation, same db) reads
//       it back.
//   (b) projected-cost math — last nightly run's cost x cadence
//       (memory.mm.ingest.intervalHours); empty history => an honest "no
//       data" projection, never zero-as-fact.
//   (c) admin gating — non-admin GET /cost/overview => 403 (same isAdmin
//       predicate as MM-91's /cost gate).
//   (d) by-month aggregation — snapshots from different months land in
//       separate month buckets with correct per-pass totals.
//   plus: rebuild-estimate projection wired into the same endpoint (the
//       "complete rebuild could cost" number), per-user aggregation, money
//       computed at read time from mm.cost.prices (tokens only when unset).
//
// Pattern: test-mm91-cost-gating.js (route-level stubbed express + isolated
// eval db) + test-ingest-loop.js (real adapter/store fixtures).
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_costvis_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only: no personal content.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb> \
//        MM_AJV_PATH=<path-to-ajv> \
//        node api/server/mm-memory/tests/test-mm92-cost-visibility.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const fs = require('fs');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_costvis_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_costvis_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── stubs for the route file's unresolvable imports ─────────────────────────

const stubbedIds = new Map();
function stubModule(id, exports) {
  stubbedIds.set(id, exports);
  const m = new Module();
  m.id = m.filename = id;
  m.loaded = true;
  m.exports = exports;
  require.cache[id] = m;
}
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (stubbedIds.has(request)) return request;
  return origResolve.call(this, request, ...rest);
};
function fakeExpress() {
  const router = {
    routes: [],
    get: (...a) => router.routes.push(a),
    post: (...a) => router.routes.push(a),
  };
  const app = { use: () => app };
  app.Router = () => router;
  return app;
}
function realRequireJwtAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
let config = null;
function realConfigMiddleware(req, res, next) {
  req.config = config;
  next();
}
stubModule('express', fakeExpress());
const MIDDLEWARE_STUB = {
  requireJwtAuth: realRequireJwtAuth,
  configMiddleware: realConfigMiddleware,
};
stubModule(path.join(MM_DIR, '..', 'middleware.js'), MIDDLEWARE_STUB);
stubModule('~/server/middleware', MIDDLEWARE_STUB);
// MM-96: the route's admin gate is the capability system. The test controls
// the verdict per user via capVerdicts (id -> boolean); unknown users deny.
const capVerdicts = new Map();
stubModule('~/server/middleware/roles/capabilities', {
  hasCapability: async (user, cap) => {
    if (cap !== 'access:admin') return false;
    return capVerdicts.get(String(user && user.id)) === true;
  },
});
stubModule('@librechat/data-schemas', {
  SystemCapabilities: { ACCESS_ADMIN: 'access:admin' },
});

// Recording transport stub: every transport.call is recorded so metering is
// measured, not narrated. Per-tier token sizes so per-pass aggregation can be
// checked against a hand-computed expectation.
const TIER_USAGE = {
  extraction: { input_tokens: 500, output_tokens: 80 },
  moment: { input_tokens: 300, output_tokens: 40 },
  distill: { input_tokens: 200, output_tokens: 30 },
  baseline: { input_tokens: 200, output_tokens: 30 },
  personal: { input_tokens: 300, output_tokens: 40 },
};
const transportStub = {
  calls: [],
  async call(req) {
    transportStub.calls.push({ tier: req.tier, model: req.model, input: String(req.input || '') });
    const usage = TIER_USAGE[req.tier] || { input_tokens: 100, output_tokens: 10 };
    return { verdict: { verdict: 'ok', proposals: [] }, usage };
  },
};
stubModule(path.join(PRODUCT_B_DIR, 'transport.js'), {
  createExtractionTransport: () => transportStub,
});

const ROUTE_FILE = path.resolve(
  MM_DIR,
  '..',
  '..',
  '..',
  'api',
  'server',
  'routes',
  'mm-memory.js',
);
if (!fs.existsSync(ROUTE_FILE)) {
  console.log('SKIP: routes/mm-memory.js not present in this tree.');
  process.exit(0);
}
const routeMod = require(ROUTE_FILE);
const router = routeMod.router || routeMod;
const handlers = {};
for (const entry of router.routes || []) {
  const [routePath, ...fns] = entry;
  const fn = fns[fns.length - 1];
  if (typeof fn === 'function') handlers[routePath] = { path: routePath, fns };
}

// ── tiny test harness ───────────────────────────────────────────────────────

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, msg);
}

// ── minimal req/res + full-chain replay (test-mm91 pattern) ─────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(c) {
      res.statusCode = c;
      return res;
    },
    json(b) {
      res.body = b;
      res.headersSent = true;
      return res;
    },
  };
  return res;
}
async function callRoute(routePath, user, extra = {}) {
  const route = handlers[routePath];
  ok(route, `${routePath} handler is registered`);
  const res = makeRes();
  const req = { config: null, user, body: extra.body || {}, query: extra.query || {}, params: {} };
  let i = 0;
  const fns = route.fns;
  const step = () => {
    if (res.headersSent || i >= fns.length) return;
    const r = fns[i++](req, res, step);
    if (r && typeof r.then === 'function') return r.then(step);
    return step();
  };
  await step();
  for (let t = 0; t < 2000 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}

const USER_A = 'mm92-synthetic-user-a';
const USER_B = 'mm92-synthetic-user-b';
const NON_ADMIN = { id: USER_A };
const ADMIN = { id: USER_B, role: 'ADMIN' };
const ADMIN_ALT = { id: 'mm92-synthetic-admin-alt', role: 'ADMIN' };

// ── fixtures (synthetic; LibreChat message shape, mirroring test-ingest-loop) ──

const T0 = new Date('2026-12-10T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);
function userMsg(convId, text, when) {
  return {
    conversationId: convId,
    isCreatedByUser: true,
    sender: 'User',
    text,
    createdAt: when,
    messageId: `${convId}-u-${when.getTime()}`,
  };
}
function agentMsg(convId, text, when) {
  return {
    conversationId: convId,
    isCreatedByUser: false,
    sender: 'Test Agent',
    text: '',
    content: [{ type: 'text', text }],
    createdAt: when,
    messageId: `${convId}-a-${when.getTime()}`,
  };
}
function convoDoc(userId, convId) {
  return {
    conversationId: convId,
    user: userId,
    title: 'synthetic',
    createdAt: T0,
    updatedAt: ts(10),
    isArchived: false,
    endpoint: 'test',
  };
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, evalDb;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, isolated eval db ready', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  await client.db(DB_NAME).dropDatabase(); // clean slate first
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  evalDb = client.db(DB_NAME);

  // The route's env-driven construction: everything points at the eval db.
  process.env.MM_MONGO_URI = URI;
  capVerdicts.set(USER_B, true);
  capVerdicts.set('mm92-synthetic-admin-alt', true);
  process.env.MM_LIBRECHAT_DB = DB_NAME;
  config = {
    memory: {
      mm: {
        enabled: true,
        dbName: DB_NAME,
        connectionString: URI,
        extractionBaseUrl: 'http://127.0.0.1:1', // never dialled: transport is stubbed
        extractionModel: 'synthetic-extraction-model',
        prompts: { adminEditable: true },
        ingest: { intervalHours: 12 },
        cost: { prices: { extraction: { inputPer1k: 0.01, outputPer1k: 0.03 } } },
      },
    },
  };

  // Seed: user A one signal-rich conversation, user B one signal-rich one.
  await evalDb
    .collection('conversations')
    .insertMany([convoDoc(USER_A, 'conv-a-rich'), convoDoc(USER_B, 'conv-b-rich')]);
  await evalDb
    .collection('messages')
    .insertMany([
      userMsg('conv-a-rich', 'please always verify the build before you claim it is fixed', ts(1)),
      userMsg('conv-a-rich', 'also write the migration script before touching the schema', ts(2)),
      userMsg('conv-a-rich', 'and remember: synthetic test data only, never real content', ts(3)),
      agentMsg('conv-a-rich', 'Understood. I will verify builds before claiming fixes.', ts(4)),
      userMsg('conv-b-rich', 'the deployment runs inside the container, never on the host', ts(7)),
      userMsg('conv-b-rich', 'prefer intervalHours over cron for scheduled jobs', ts(8)),
      userMsg('conv-b-rich', 'keep the review UI as the gate for every assumption', ts(9)),
      agentMsg('conv-b-rich', 'Noted: in-container scheduling with the review gate.', ts(10)),
    ]);
});

// ── 1. module-level: snapshot persistence across a "restart" ────────────────

test('(a) RED->GREEN: a run writes a timestamped snapshot; a fresh store instance reads it back', async () => {
  const { createIngestAdapter } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
  const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

  const store1 = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store1.init();
  const adapter1 = createIngestAdapter({
    mongoClient: client,
    dbName: DB_NAME,
    stateDbName: DB_NAME,
  });
  await adapter1.initState();

  const transport = {
    async call(req) {
      const usage = TIER_USAGE[req.tier] || { input_tokens: 100, output_tokens: 10 };
      return { verdict: { verdict: 'ok', proposals: [] }, usage };
    },
  };
  const layer1 = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop1 = createIngestionLoop({ store: store1, modelLayer: layer1, ingestAdapter: adapter1 });
  const summary = await loop1.runPass({ userId: USER_A });
  ok(summary.meter && summary.meter.llmCalls >= 1, 'the run metered at least one call');

  // The snapshot must exist WITHOUT a manual persist call: the run persists it.
  const docs = await evalDb.collection('mm_cost_events').find({ runKind: 'nightly' }).toArray();
  ok(
    docs.length >= 1,
    `runPass persisted a cost snapshot to mm_cost_events (found ${docs.length})`,
  );
  const snap = docs[docs.length - 1];
  ok(snap.ts instanceof Date || typeof snap.ts === 'string', 'snapshot carries a timestamp');
  ok(new Date(snap.ts).getTime() > 0, 'snapshot timestamp is a real date');
  eq(snap.userId, USER_A, 'snapshot carries the run user');
  ok(snap.meter && typeof snap.meter.llmCalls === 'number', 'snapshot carries the per-run meter');

  // RESTART SIMULATION: a fresh model layer (fresh in-memory meter) + a fresh
  // store instance over the SAME db. The snapshot must read back.
  const layer2 = createModelLayer({ tiers: {} }); // fresh meter: zeroed, like a restart
  eq(layer2.meter.snapshot().llmCalls, 0, 'fresh layer meter is zeroed (the restart)');
  const store2 = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  const list = await store2.listCostEvents({});
  ok(Array.isArray(list), 'store exposes listCostEvents');
  const nightlies = list.filter((d) => d.runKind === 'nightly' && d.userId === USER_A);
  ok(nightlies.length >= 1, `fresh store instance reads the snapshot back (${nightlies.length})`);
  const last = nightlies[nightlies.length - 1];
  eq(last.meter.llmCalls, summary.meter.llmCalls, 'read-back meter matches the run meter');
});

test('(a) a rebuild run persists a runKind:"rebuild" snapshot too', async () => {
  const { createRebuild } = require(path.join(PRODUCT_B_DIR, 'rebuild.js'));
  const { createIngestAdapter } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
  const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

  const store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  const adapter = createIngestAdapter({
    mongoClient: client,
    dbName: DB_NAME,
    stateDbName: DB_NAME,
  });
  const layer = createModelLayer({ tiers: { extractionModel: 'stub-model' } });
  const loop = createIngestionLoop({ store, modelLayer: layer, ingestAdapter: adapter });
  const runner = createRebuild({
    store,
    modelLayer: layer,
    ingestAdapter: adapter,
    promptStore: { promptHash: async () => 'mm92-hash' },
    ingestLoop: loop,
    passes: {},
  });
  const out = await runner.run({ userId: USER_B });
  eq(out.status, 'done', 'rebuild run completed');

  const docs = await evalDb
    .collection('mm_cost_events')
    .find({ runKind: 'rebuild', userId: USER_B })
    .toArray();
  ok(docs.length >= 1, `rebuild persisted a cost snapshot (found ${docs.length})`);
  const snap = docs[docs.length - 1];
  ok(snap.meter && typeof snap.meter.llmCalls === 'number', 'rebuild snapshot carries the meter');
  ok(new Date(snap.ts).getTime() > 0, 'rebuild snapshot timestamped');
});

// ── 2. module-level: aggregation math (by-pass / by-user / by-month) ────────

test('(d) RED->GREEN: aggregation splits by pass, by user, by month; empty => honest no-data', async () => {
  const aggMod = require(path.join(PRODUCT_B_DIR, 'cost-events.js'));
  ok(
    aggMod && typeof aggMod.createCostAggregator === 'function',
    'product-b/cost-events.js exposes createCostAggregator',
  );
  // Prices configured for extraction only (moment/personal stay unpriced:
  // the money block must cover ONLY the priced tier).
  const agg = aggMod.createCostAggregator({
    store: storeMod.createStore({ mongoClient: client, dbName: DB_NAME }),
    prices: { extraction: { inputPer1k: 0.01, outputPer1k: 0.03 } },
  });

  // Two synthetic snapshots: different users, different months, two passes.
  await evalDb.collection('mm_cost_events').insertMany([
    {
      ts: new Date('2026-11-05T02:00:00Z'),
      runKind: 'nightly',
      userId: USER_A,
      meter: {
        llmCalls: 2,
        disabledCalls: 0,
        skippedCalls: 0,
        cacheHits: 0,
        byPhase: {
          extraction: { calls: 1, inputTokens: 500, outputTokens: 80 },
          moment: { calls: 1, inputTokens: 300, outputTokens: 40 },
        },
        byUser: { [USER_A]: { calls: 2, inputTokens: 800, outputTokens: 120 } },
      },
    },
    {
      ts: new Date('2026-12-15T02:00:00Z'),
      runKind: 'nightly',
      userId: USER_B,
      meter: {
        llmCalls: 3,
        disabledCalls: 1,
        skippedCalls: 0,
        cacheHits: 2,
        byPhase: {
          extraction: { calls: 2, inputTokens: 1000, outputTokens: 160 },
          personal: { calls: 1, inputTokens: 300, outputTokens: 40 },
        },
        byUser: { [USER_B]: { calls: 3, inputTokens: 1300, outputTokens: 200 } },
      },
    },
  ]);

  // Scope to the two SEEDED snapshots (ts >= 2026-11-01): the earlier real
  // run-snapshots from test (a) carry "now" timestamps and must not pollute
  // the hand-computed totals.
  const out = await agg.overview({
    since: new Date('2026-11-01T00:00:00Z'),
    until: new Date('2026-12-15T03:00:00Z'), // the two seeded snapshots only
  });
  eq(out.actual.runs, 2, 'exactly the two seeded snapshots in window');

  // byPass: extraction 1+2 calls, moment 1, personal 1; tokens summed.
  eq(out.actual.byPass.extraction.calls, 3, 'extraction call count across snapshots');
  eq(out.actual.byPass.extraction.inputTokens, 1500, 'extraction input tokens summed');
  eq(out.actual.byPass.moment.calls, 1, 'moment calls');
  eq(out.actual.byPass.personal.inputTokens, 300, 'personal input tokens');

  // byUser
  eq(out.actual.byUser[USER_A].calls, 2, 'user A calls');
  eq(out.actual.byUser[USER_B].calls, 3, 'user B calls');

  // byMonth: 2026-11 and 2026-12, separate buckets.
  ok(out.actual.byMonth['2026-11'], '2026-11 bucket exists');
  ok(out.actual.byMonth['2026-12'], '2026-12 bucket exists');
  eq(out.actual.byMonth['2026-11'].calls, 2, '2026-11 total calls');
  eq(out.actual.byMonth['2026-12'].calls, 3, '2026-12 total calls');
  eq(out.actual.byMonth['2026-11'].inputTokens, 800, '2026-11 input tokens');
  eq(out.actual.byMonth['2026-12'].inputTokens, 1300, '2026-12 input tokens');

  // Money at read time: only extraction is priced in config.
  // extraction: 1500 in + (80+160)=240 out at inputPer1k 0.01 / outputPer1k 0.03
  const money = out.actual.money;
  ok(
    money && typeof money.total === 'number',
    'money computed at read time when prices configured',
  );
  const expected = (1500 * 0.01 + 240 * 0.03) / 1000;
  ok(Math.abs(money.total - expected) < 1e-9, `money total ${money.total} ~= ${expected}`);
  ok(money.priced && money.priced.extraction, 'money broken out per priced pass');

  // Empty filter: honest no-data, never zero-as-fact.
  const emptyOut = await agg.overview({ runKind: 'backfill' }); // no backfill snapshots exist
  eq(emptyOut.actual.runs, 0, 'no matching runs => runs: 0');
  eq(emptyOut.actual.byPass, {}, 'no matching runs => empty byPass (not zero buckets)');
  ok(
    emptyOut.projection.nightly && emptyOut.projection.nightly.data === 'no-data',
    'empty history => projection.nightly.data === "no-data", never a zero number',
  );
});

// ── 3. route-level: admin gate + endpoint shape + projections ───────────────

test('(c) RED->GREEN: non-admin GET /cost/overview => 403 (same predicate as /cost)', async () => {
  const res = await callRoute('/cost/overview', NON_ADMIN);
  eq(
    res.statusCode,
    403,
    `non-admin must get 403, got ${res.statusCode}: ${JSON.stringify(res.body)}`,
  );
  ok(!res.body || !res.body.actual, 'the 403 body must NOT carry cost data');
});

test('non-admin with empty roles still 403; unauthenticated still 401', async () => {
  const res = await callRoute('/cost/overview', { id: USER_A, roles: [] });
  eq(res.statusCode, 403, 'empty roles must not pass the gate');
  const res2 = await callRoute('/cost/overview', undefined);
  eq(res2.statusCode, 401, 'unauthenticated must get 401');
});

test('admin (roles key ADMIN) GET /cost/overview => 200 with actual + projections', async () => {
  const res = await callRoute('/cost/overview', ADMIN);
  eq(res.statusCode, 200, `admin must get 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  ok(res.body.actual, 'response carries actual');
  ok(
    res.body.actual.byPass && res.body.actual.byUser && res.body.actual.byMonth,
    'actual splits by pass/user/month',
  );
  ok(res.body.projection && res.body.projection.nightly, 'response carries the nightly projection');
  ok(res.body.projection.rebuild, 'response carries the rebuild projection');
  console.log(`OVERVIEW: ${JSON.stringify(res.body).slice(0, 400)}`);
});

test('admin via roles:[{role:"ADMIN"}] also passes (same predicate as MM-91)', async () => {
  const res = await callRoute('/cost/overview', ADMIN_ALT);
  eq(res.statusCode, 200, `roles:[{role:'ADMIN'}] must pass, got ${res.statusCode}`);
});

test('(b) RED->GREEN: nightly projection = last nightly run cost x cadence', async () => {
  // The last nightly snapshot belongs to USER_B (the module-level test above):
  // extraction 2 calls (1000 in/160 out) + personal 1 (300 in/40 out).
  // Configured prices cover extraction only:
  //   money = (1000*0.01 + 160*0.03)/1000 per run, x2 runs/day (12h cadence).
  // Cadence: ingest.intervalHours = 12 => 2 runs/day.
  // Scoped to the seeded window: the last nightly run in it is the USER_B
  // synthetic snapshot (1300 in / 200 out), not the real runs from test (a).
  const res = await callRoute('/cost/overview', ADMIN, {
    query: { since: '2026-11-01T00:00:00Z', until: '2026-12-15T03:00:00Z' },
  });
  const proj = res.body.projection.nightly;
  eq(proj.data, 'last-run', 'projection basis is the last nightly run');
  ok(proj.lastRun, 'projection carries the last run reference');
  eq(proj.cadenceHours, 12, 'cadence from memory.mm.ingest.intervalHours');
  // last-run tokens: 1000+300 in, 160+40 out
  eq(proj.lastRun.inputTokens, 1300, 'last run input tokens');
  eq(proj.lastRun.outputTokens, 200, 'last run output tokens');
  // projected per day at 12h cadence = 2 runs
  ok(
    Math.abs(proj.projected.inputTokensPerDay - 2600) < 1e-9,
    `projected input/day 2600, got ${proj.projected.inputTokensPerDay}`,
  );
  ok(
    Math.abs(proj.projected.outputTokensPerDay - 400) < 1e-9,
    `projected output/day 400, got ${proj.projected.outputTokensPerDay}`,
  );
  // money only for priced tiers: extraction 1000 in + 160 out at 12h cadence
  const expectedMoney = ((1000 * 0.01 + 160 * 0.03) / 1000) * 2;
  ok(
    proj.projected.money && Math.abs(proj.projected.money.perDay - expectedMoney) < 1e-9,
    `projected money/day ${proj.projected.money && proj.projected.money.perDay} ~= ${expectedMoney}`,
  );
});

test('(b) empty-history projection is honest no-data (filtered window)', async () => {
  // Filter by a runKind with no snapshots: the projection must say no-data.
  const res = await callRoute('/cost/overview', ADMIN, { query: { runKind: 'backfill' } });
  eq(res.statusCode, 200, 'admin still gets 200');
  eq(res.body.projection.nightly.data, 'no-data', 'no nightly snapshots => no-data');
  ok(
    res.body.projection.nightly.projected === null ||
      res.body.projection.nightly.projected === undefined,
    'no-data projection carries NO fabricated number',
  );
});

test('rebuild projection: estimate wired in, per-user plans + totals', async () => {
  const res = await callRoute('/cost/overview', ADMIN);
  const rb = res.body.projection.rebuild;
  ok(rb && rb.scope === 'all', 'rebuild projection covers all users');
  ok(Array.isArray(rb.plans) && rb.plans.length >= 2, 'one plan per user with conversations');
  ok(typeof rb.totals.estimated_new_calls === 'number', 'totals carry estimated_new_calls');
  ok(typeof rb.totals.estimated_input_tokens === 'number', 'totals carry estimated_input_tokens');
  ok(rb.totals.estimated_input_tokens > 0, 'estimate is positive for seeded conversations');
  // Money at read time for the rebuild estimate: priced from the plan's own
  // memoMisses x TYPICAL_TOKENS x the price table. The live memo state (the
  // module-level rebuild run memoised USER_B's verdicts) decides whether any
  // miss remains, so the assertion is the SHAPE: a money block with a
  // numeric estimate + per-pass priced map, or honestly absent.
  if (rb.totals.money) {
    ok(typeof rb.totals.money.estimated === 'number', 'money block carries a numeric estimate');
    ok(
      rb.totals.money.priced && typeof rb.totals.money.priced === 'object',
      'money block carries the per-pass priced map',
    );
  }
  console.log(`REBUILD PROJECTION: ${JSON.stringify(rb.totals).slice(0, 300)}`);
});

test('GET /cost keeps its MM-91 shape (regression on the same router)', async () => {
  const res = await callRoute('/cost', ADMIN);
  eq(res.statusCode, 200, 'admin /cost still 200');
  ok(res.body.meter, '/cost still returns the live meter');
  const res2 = await callRoute('/cost', NON_ADMIN);
  eq(res2.statusCode, 403, '/cost still admin-gated (MM-91)');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_costvis_eval and print db list AFTER', async () => {
  await evalDb.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_costvis_eval is gone');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}\n     ${e.message}`);
    }
  }
  console.log(`\n${results.length} tests: ${results.length - failures} ok, ${failures} failed.`);
  process.exit(failures ? 1 : 0);
})();
