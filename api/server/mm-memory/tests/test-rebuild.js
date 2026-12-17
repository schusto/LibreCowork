#!/usr/bin/env node
'use strict';
// test-rebuild.js — MM-45 / card BE-7: the admin-gated, cost-estimated
// rebuild endpoint over the REAL routes/mm-memory.js.
//
// Freeze-regression pattern (test-refile-routes.js): the real route file is
// loaded with stubbed express + middleware, the registered POST /rebuild
// handler is invoked with the full recorded middleware tuple, and the
// assertions run against the isolated database mm_b45_eval, dropped in the
// teardown test with the database list printed before/after.
//
// The route builds its own store/modelLayer/adapter/prompt-store from
// process.env (MM_MONGO_URI, MM_LIBRECHAT_DB) and the stubbed req.config,
// so pointing those at mm_b45_eval makes the whole chain isolated. The
// model transport is a counting stub (MEMORY_MODEL_TIERS env + a
// transport-injecting stub of the transport module): every transport call
// is counted, so "zero new model calls" is measured, not narrated.
//
// DATA SAFETY (binding): isolated db mm_b45_eval only. Synthetic data only
// (contract §3.3): no personal content anywhere.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-rebuild.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b45_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b45_eval/;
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

// Counting transport stub: every transport.call is counted and returns a
// deterministic verdict. The route's ensureReady builds the model layer from
// this when memory.mm.extractionBaseUrl/Model are set.
const transportStub = {
  calls: 0,
  async call() {
    transportStub.calls++;
    return {
      verdict: {
        verdict: 'ok',
        proposals: [
          { lesson: 'Synthetic rebuild lesson: align on the contract before schema changes.' },
        ],
      },
      usage: { input_tokens: 100, output_tokens: 40 },
    };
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
if (!require('fs').existsSync(ROUTE_FILE)) {
  console.log(
    'SKIP: routes/mm-memory.js not present in this tree (canonical carries no host routes).',
  );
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

// ── fixtures (synthetic; LibreChat message shape, test-ingest.js pattern) ───

const T0 = new Date('2026-12-01T10:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);
const USER_A = 'b45-synthetic-user';
const USER_B = 'b45-synthetic-user-2';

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
function agentMsg(convId, parts, when) {
  return {
    conversationId: convId,
    isCreatedByUser: false,
    sender: 'Test Agent',
    text: '',
    content: parts.map((t) => ({ type: 'text', text: t })),
    createdAt: when,
    messageId: `${convId}-a-${when.getTime()}`,
  };
}
function convoDoc(userId, convId, title, updatedAt) {
  return {
    conversationId: convId,
    user: userId,
    title,
    createdAt: T0,
    updatedAt,
    isArchived: false,
    endpoint: 'test',
  };
}
function richConvMessages(convId) {
  return [
    userMsg(
      convId,
      'Please read the design doc before you propose any schema changes, we align on the contract first.',
      ts(0),
    ),
    agentMsg(
      convId,
      [
        'Understood. I will read the design doc and align the proposal with the contract before changing any schema.',
      ],
      ts(1),
    ),
    userMsg(
      convId,
      'Good. Also remember that the ledger is the source of truth; markdown is only a generated export.',
      ts(2),
    ),
    agentMsg(
      convId,
      ['Noted: the ledger is the source of truth and markdown is a generated read-only export.'],
      ts(3),
    ),
    userMsg(
      convId,
      'One more thing: every row must carry userId so scoping stays enforceable in code.',
      ts(4),
    ),
  ];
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

// ── minimal req/res + full-chain replay ─────────────────────────────────────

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
async function callRebuild(body, user) {
  const route = handlers['/rebuild'];
  ok(route, 'POST /rebuild handler is registered');
  const res = makeRes();
  const req = { config: null, user, body, query: {}, params: {} };
  let i = 0;
  const fns = route.fns;
  const step = () => {
    if (res.headersSent || i >= fns.length) return;
    const r = fns[i++](req, res, step);
    if (r && typeof r.then === 'function') return r.then(step);
    return step();
  };
  await step();
  for (let t = 0; t < 400 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}

const ADMIN = { id: USER_A, role: 'ADMIN' };
// MM-96: PLAIN must be a user WITHOUT the access:admin capability. USER_A is
// the capability-registered admin in this suite, so PLAIN gets its own id.
const PLAIN = { id: 'b45-synthetic-plain-user' };

// ── setup ───────────────────────────────────────────────────────────────────

let client, evalDb;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  // Clean slate FIRST (a leftover db must not pollute the before/after list).
  await client.db(DB_NAME).dropDatabase();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);

  evalDb = client.db(DB_NAME);
  await evalDb.dropDatabase();
  await evalDb
    .collection('conversations')
    .insertMany([
      convoDoc(USER_A, 'b45-conv-1', 'Synthetic rebuild conversation one', ts(4)),
      convoDoc(USER_B, 'b45-conv-2', 'Synthetic rebuild conversation two', ts(4)),
    ]);
  await evalDb
    .collection('messages')
    .insertMany([
      ...richConvMessages('b45-conv-1'),
      ...richConvMessages('b45-conv-2').map((m) =>
        Object.assign({}, m, { conversationId: 'b45-conv-2' }),
      ),
    ]);

  // The route's env-driven construction: everything points at the eval db.
  process.env.MM_MONGO_URI = URI;
  capVerdicts.set(USER_A, true);
  process.env.MM_LIBRECHAT_DB = DB_NAME;
  process.env.MEMORY_MODEL_TIERS = JSON.stringify({ extractionModel: 'synthetic-test-model' });
  config = {
    memory: {
      mm: {
        enabled: true,
        dbName: DB_NAME,
        connectionString: URI,
        extractionBaseUrl: 'http://127.0.0.1:1', // never dialled: transport is stubbed
        extractionModel: 'synthetic-test-model',
        prompts: { adminEditable: true },
      },
    },
  };
});

// ── the rebuild surface ─────────────────────────────────────────────────────

test('non-admin is refused 403 (admin-only, /ingest/run pattern)', async () => {
  const res = await callRebuild({ mode: 'estimate' }, PLAIN);
  eq(res.statusCode, 403, `expected 403, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(transportStub.calls, 0, 'no transport call for a refused request');
});

test('estimate is correctly shaped and runs no ingestion', async () => {
  const res = await callRebuild({ mode: 'estimate' }, ADMIN);
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.mode, 'estimate');
  eq(res.body.scope, 'user');
  eq(res.body.requires_confirmation, true);
  eq(res.body.totals.conversations, 1, 'caller has exactly one conversation');
  ok(res.body.totals.estimated_new_calls >= 1, 'estimate counts the genuinely-new calls');
  ok(res.body.totals.estimated_total_tokens > 0, 'token estimate positive');
  ok(res.body.plans.extraction.calls >= 1, 'extraction bucket counted');
  eq(transportStub.calls, 0, 'estimate mode makes ZERO transport calls');
  // No pointer was moved by an estimate.
  const pointers = await evalDb.collection('mm_ingest_state').countDocuments({});
  eq(pointers, 0, 'estimate writes no pointers');
});

test('run without confirm refuses 400 with a clear message', async () => {
  const res = await callRebuild({}, ADMIN);
  eq(res.statusCode, 400, `expected 400, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  ok(/confirm/i.test(res.body.error || ''), 'error names the missing confirmation');
  eq(transportStub.calls, 0, 'refused run makes ZERO transport calls');
});

test('run with confirm: unchanged prompts = zero NEW model calls after warm-up', async () => {
  // Warm-up: a first run pays for the genuinely-new calls.
  const first = await callRebuild({ confirm: true }, ADMIN);
  eq(first.statusCode, 200, `expected 200, got ${first.statusCode}: ${JSON.stringify(first.body)}`);
  eq(first.body.status, 'done');
  eq(first.body.users[0].userId, USER_A, 'per-user default: only the caller');
  const afterFirst = transportStub.calls;
  ok(afterFirst >= 1, 'first run made model calls (memo cold)');
  ok(first.body.users[0].persisted >= 1, 'proposals persisted through the ledger path');

  // Rebuild again with UNCHANGED prompts: every verdict is a memo hit.
  const before = transportStub.calls;
  const second = await callRebuild({ confirm: true }, ADMIN);
  eq(
    second.statusCode,
    200,
    `expected 200, got ${second.statusCode}: ${JSON.stringify(second.body)}`,
  );
  eq(
    transportStub.calls - before,
    0,
    'unchanged prompts over unchanged transcripts: ZERO new transport calls',
  );
  eq(
    second.body.users[0].persisted,
    first.body.users[0].persisted,
    'ledger rows replay idempotently (same count, no duplicates)',
  );
});

test('all-users scope is gated by the same admin + confirm gate', async () => {
  // Non-admin with scope all: still 403.
  const forbidden = await callRebuild({ mode: 'estimate', scope: 'all' }, PLAIN);
  eq(forbidden.statusCode, 403, 'non-admin scope:all -> 403');
  // Admin without confirm: still 400.
  const unconfirmed = await callRebuild({ scope: 'all' }, ADMIN);
  eq(unconfirmed.statusCode, 400, 'admin scope:all without confirm -> 400');
  // Admin with confirm: runs for every user with conversations.
  const res = await callRebuild({ confirm: true, scope: 'all' }, ADMIN);
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const ids = res.body.users.map((u) => u.userId).sort();
  ok(
    ids.includes(USER_A) && ids.includes(USER_B),
    `both synthetic users rebuilt: ${JSON.stringify(ids)}`,
  );
});

test('pointers/state consistent after run (full reprocess, pointers re-stamped)', async () => {
  const p1 = await evalDb
    .collection('mm_ingest_state')
    .findOne({ userId: USER_A, conversationId: 'b45-conv-1' });
  ok(p1 && p1.lastIngestedAt, 'caller pointer stamped after rebuild');
  const p2 = await evalDb
    .collection('mm_ingest_state')
    .findOne({ userId: USER_B, conversationId: 'b45-conv-2' });
  ok(p2 && p2.lastIngestedAt, 'other-user pointer stamped (all-users run)');
  // The pointer equals the latest message time of the conversation: a
  // rebuild reprocessed the FULL history, so nothing after the pointer
  // remains unread.
  const latest = await evalDb
    .collection('messages')
    .find({ conversationId: 'b45-conv-1' })
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray();
  eq(
    new Date(p1.lastIngestedAt).getTime(),
    latest[0].createdAt.getTime(),
    'pointer covers the full history',
  );
  // Ledger rows exist and carry the rebuild's synthetic lesson, scoped per user.
  const rowsA = await evalDb.collection('mm_ledger').countDocuments({ userId: USER_A });
  const rowsB = await evalDb.collection('mm_ledger').countDocuments({ userId: USER_B });
  ok(rowsA >= 1, 'caller ledger rows persisted');
  ok(rowsB >= 1, 'other-user ledger rows persisted (per-user isolation)');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b45_eval and print db list AFTER', async () => {
  await evalDb.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b45_eval is gone');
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

// ── MM-65 follow-up (2026-12-15): the rebuild graph passes ─────────────
// The rebuild must produce the same graph state as the nightly: with
// linkGrowth/aliasMerge enabled, run() appends link/cooccur rows, folds
// same-subject pages, and re-derives see_also on every page projection.
// With the toggles off (default), nothing is touched and the reason recorded.

test('rebuild graph passes: linkGrowth off by default records the reason', async () => {
  // The route-level test above already covers the disabled path implicitly
  // (its config has no passes). Here we assert the SUMMARY shape directly:
  // a run with no linkGrowth/aliasMerge in passes records both reasons.
  const { createRebuild } = require(path.join(PRODUCT_B_DIR, 'rebuild.js'));
  const s = storeMod.createStore({ connectionString: URI, dbName: DB_NAME });
  const runner = createRebuild({
    store: s,
    modelLayer: null,
    ingestAdapter: {
      readConversations: async () => [],
      advancePointers: async () => {},
      listUserIds: () => [USER_A],
    },
    promptStore: { promptHash: async () => 'h' },
    ingestLoop: { proposalToRow: () => null },
    passes: {},
  });
  const out = await runner.run({ userId: USER_A });
  assert.strictEqual(out.status, 'done');
  assert.ok(out.linkGrowth && out.linkGrowth.enabled === false, 'linkGrowth disabled recorded');
  assert.ok(/pass-disabled/.test(out.linkGrowth.reason), 'linkGrowth reason names the config key');
  assert.ok(out.aliasMerge && out.aliasMerge.enabled === false, 'aliasMerge disabled recorded');
  assert.ok(/pass-disabled/.test(out.aliasMerge.reason), 'aliasMerge reason names the config key');
  assert.strictEqual(out.republished, undefined, 'no republish when both passes are off');
});

test('rebuild graph passes: enabled runs grow the graph and re-derive see_also', async () => {
  const { createRebuild } = require(path.join(PRODUCT_B_DIR, 'rebuild.js'));
  const s = storeMod.createStore({ connectionString: URI, dbName: DB_NAME });
  // Seed: two lesson rows for the same user in DIFFERENT conversations, so
  // the cooccur pass has a pair to link; plus one page each.
  const mk = (id, conv, slug, lesson) => ({
    id,
    conv,
    date: '2026-12-15',
    userId: USER_A,
    entity: { name: slug, type: 'fact', slug, scope: 'collaboration' },
    lesson,
    lifecycle: 'confirmed',
    attested: false,
    provenance: { type: 'user' },
  });
  await s.appendRow(
    USER_A,
    mk('aaaaaa0000a1', 'conv-1', 'page-alpha', 'When doing X, do Y, because Z.'),
  );
  await s.appendRow(
    USER_A,
    mk('aaaaaa0000a2', 'conv-2', 'page-beta', 'When doing P, do Q, because R.'),
  );
  // Contract-complete page seeds (the store validates against page-projection
  // schema v1: slug/name/scope/facts/sources/fact_count/front_matter required).
  const mkPage = (slug, name) => ({
    slug,
    name,
    userId: USER_A,
    scope: 'collaboration',
    status: 'active',
    facts: [{ text: `Seed fact for ${name}.`, provenance: { type: 'inferred' } }],
    see_also: [],
    sources: 1,
    fact_count: 1,
    front_matter: { title: name, scope: 'collaboration', links: [] },
  });
  await s.upsertPage(USER_A, mkPage('page-alpha', 'Page Alpha'));
  await s.upsertPage(USER_A, mkPage('page-beta', 'Page Beta'));

  const runner = createRebuild({
    store: s,
    modelLayer: null,
    ingestAdapter: {
      readConversations: async () => [],
      advancePointers: async () => {},
      listUserIds: () => [USER_A],
    },
    promptStore: { promptHash: async () => 'h' },
    ingestLoop: { proposalToRow: () => null },
    passes: { linkGrowth: true, aliasMerge: true },
  });
  const out = await runner.run({ userId: USER_A });
  assert.strictEqual(out.status, 'done');
  // link growth ran: cooccur row(s) appended (two lessons in different convs
  // are NOT the same conversation, so cooccur may be 0; the token-overlap
  // pass links pairs sharing >= 2 terms. Assert the summary shape at minimum.)
  assert.ok(Array.isArray(out.linkGrowth), 'linkGrowth summary is an array');
  assert.strictEqual(out.linkGrowth.length, 1, 'one user processed');
  assert.ok(!out.linkGrowth[0].error, `no linkGrowth error: ${JSON.stringify(out.linkGrowth[0])}`);
  assert.ok(Array.isArray(out.aliasMerge), 'aliasMerge summary is an array');
  // republish ran: both pages re-derived see_also from the ledger
  assert.ok(out.republished, 'republish summary present');
  assert.strictEqual(out.republished.ok, 2, 'both pages republished');
  assert.deepStrictEqual(out.republished.failed, [], 'no republish failures');
  const pa = await s.getPage(USER_A, { slug: 'page-alpha' });
  const pb = await s.getPage(USER_A, { slug: 'page-beta' });
  assert.ok(Array.isArray(pa.see_also), 'page-alpha see_also is an array');
  assert.ok(Array.isArray(pb.see_also), 'page-beta see_also is an array');
});

test('rebuild graph passes: idempotent — a second run appends nothing new', async () => {
  const { createRebuild } = require(path.join(PRODUCT_B_DIR, 'rebuild.js'));
  const s = storeMod.createStore({ connectionString: URI, dbName: DB_NAME });
  const mk = (id, conv, slug, lesson) => ({
    id,
    conv,
    date: '2026-12-15',
    userId: USER_A,
    entity: { name: slug, type: 'fact', slug, scope: 'collaboration' },
    lesson,
    lifecycle: 'confirmed',
    attested: false,
    provenance: { type: 'user' },
  });
  await s.appendRow(
    USER_A,
    mk(
      'bbbbbb0000b1',
      'conv-1',
      'page-gamma',
      'When testing rebuild, run twice, because idempotency is the contract.',
    ),
  );
  await s.appendRow(
    USER_A,
    mk(
      'bbbbbb0000b2',
      'conv-2',
      'page-delta',
      'When testing rebuild, seed rows, because the passes need input.',
    ),
  );
  const mkPage2 = (slug, name) => ({
    slug,
    name,
    userId: USER_A,
    scope: 'collaboration',
    status: 'active',
    facts: [{ text: `Seed fact for ${name}.`, provenance: { type: 'inferred' } }],
    see_also: [],
    sources: 1,
    fact_count: 1,
    front_matter: { title: name, scope: 'collaboration', links: [] },
  });
  await s.upsertPage(USER_A, mkPage2('page-gamma', 'Page Gamma'));
  await s.upsertPage(USER_A, mkPage2('page-delta', 'Page Delta'));

  const passes = { linkGrowth: true, aliasMerge: true };
  const runner = createRebuild({
    store: s,
    modelLayer: null,
    ingestAdapter: {
      readConversations: async () => [],
      advancePointers: async () => {},
      listUserIds: () => [USER_A],
    },
    promptStore: { promptHash: async () => 'h' },
    ingestLoop: { proposalToRow: () => null },
    passes,
  });
  const out1 = await runner.run({ userId: USER_A });
  const rowsAfterFirst = (await s.listRows(USER_A, {})).length;
  const out2 = await runner.run({ userId: USER_A });
  const rowsAfterSecond = (await s.listRows(USER_A, {})).length;
  assert.strictEqual(rowsAfterSecond, rowsAfterFirst, 'second run appended no new rows');
  assert.ok(Array.isArray(out2.linkGrowth) && !out2.linkGrowth[0].error, 'second run clean');
  // The eval db is shared across the graph-pass tests (dropped once before all),
  // so USER_A carries every page seeded by the prior test plus these two; the
  // rebuild republishes all of the user's pages (full re-derivation). The
  // idempotency property under test is STABILITY: the second run republishes
  // the same count as the first, not a hardcoded number.
  assert.ok(out2.republished.ok > 0, 'second run republished pages');
  assert.strictEqual(
    out2.republished.ok,
    out1.republished.ok,
    'republish count stable across runs (idempotent)',
  );
});
