#!/usr/bin/env node
'use strict';
// test-mm141-subject-grouping.js — MM-141 Layer 1: subject-key grouping for
// list_assumptions evidence counting, with the confirm fan-out pinned.
//
// Surfaces under test:
//   1. A REWORDED-RESTATEMENT pair (same subject, different lesson text) from
//      2 distinct conversations shows as ONE assumption with sources:2.
//      MM-144 UPDATE: ready_to_promote is now FALSE for this pair — the
//      two-source signal is per-statement (exact lesson text), and a reworded
//      pair is two single-source statements. Grouping/evidence counting is
//      unchanged; only the promote signal was reweighted (see MM-144).
//   2. Subjectless rows (no entity.subject, no entity.name) keep the exact-text
//      grouping floor: two identical statements from 2 convs group; two
//      different statements from 2 convs do NOT merge.
//   3. The MM-118/MM-120/MM-122 filters still run BEFORE grouping: a
//      confirmed row in the same subject never joins the group; the slug and
//      domain filters narrow before grouping.
//   4. The confirm fan-out is UNCHANGED: confirming one row of a
//      reworded-restatement pair promotes ONLY the identical-statement rows
//      (promoted_ids has exactly the identical sibling), while two IDENTICAL
//      statements from 2 convs still fan out to both rows.
//
// DATA SAFETY (binding): isolated db mm_mm141_eval ONLY (guard regex asserted
// below); synthetic data only. Teardown drops the db and asserts the database
// list before/after deep-equal (test-mm116-confirm-path.js pattern).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb> MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_HOST_DB_NAME=mm_mm141_eval node api/server/mm-memory/tests/test-mm141-subject-grouping.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { MongoClient: _MC } = require(storeMod.resolveDriverPath());

const DB_NAME = 'mm_mm141_eval';
assert(/^mm_mm141_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
process.env.MM_HOST_DB_NAME = DB_NAME;

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'bbbbbbbbbbbbbbbb';
const CONV_1 = 'conv-mm141-0001';
const CONV_2 = 'conv-mm141-0002';
const TRUE_QUOTE = 'please always verify the build before you claim it is fixed';

// ── stubs for the route file's unresolvable imports (test-mm116 pattern) ──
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
const config = { memory: { mm: { enabled: true, dbName: DB_NAME } } };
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
stubModule('~/server/middleware/roles/capabilities', {
  hasCapability: async () => true,
});
stubModule('@librechat/data-schemas', {
  SystemCapabilities: { ACCESS_ADMIN: 'access:admin' },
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

// ── fixtures ────────────────────────────────────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      id: 'aaaaaaaa001',
      conv: CONV_1,
      date: '2026-12-18',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        subject: 'Example Person',
      },
      lesson: 'Example Person prefers verifying builds before claims.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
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
async function callResolve(body, user) {
  const route = handlers['/resolve'];
  ok(route, 'POST /resolve handler is registered');
  const res = makeRes();
  const req = { config: null, user, body, query: {} };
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

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  await db.dropDatabase();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  const now = new Date();
  await db.collection('conversations').insertOne({
    _id: 'c1',
    conversationId: CONV_1,
    title: 'Synthetic chat for MM-141',
    user: USER_A,
    isArchived: false,
    updatedAt: now,
  });
  await db.collection('messages').insertOne({
    conversationId: CONV_1,
    sender: 'user',
    isCreatedByUser: true,
    createdAt: now,
    text: TRUE_QUOTE,
  });

  // Group 1: REWORDED restatement of the same subject, 2 distinct convs.
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa001',
      lesson: 'Example Person prefers verifying builds before claims.',
      conv: CONV_1,
    }),
  );
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa002',
      lesson: 'Example Person wants the build verified before any fixed claim.',
      conv: CONV_2,
    }),
  );
  // Group 2: IDENTICAL statement, 2 distinct convs (fan-out floor).
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa003',
      lesson: 'Identical gamma statement.',
      conv: CONV_1,
      entity: { name: 'gamma-page', type: 'person', slug: 'gamma-page', scope: 'person' },
    }),
  );
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa004',
      lesson: 'Identical gamma statement.',
      conv: CONV_2,
      entity: { name: 'gamma-page', type: 'person', slug: 'gamma-page', scope: 'person' },
    }),
  );
  // Group 3: the grouping floor. The contract REQUIRES entity.name on every
  // lesson row, so a truly subjectless row can never be appended under strict
  // validation; the floor that matters is: rows with DIFFERENT names never
  // merge, even when the lesson text is identical. Two delta rows (same name,
  // same text, 2 convs) group and promote; one epsilon row (different name,
  // different text) stays its own single-source group.
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa005',
      lesson: 'Delta page statement.',
      conv: CONV_1,
      entity: { name: 'delta-page', type: 'fact', slug: 'delta-page', scope: 'collaboration' },
    }),
  );
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa006',
      lesson: 'Delta page statement.',
      conv: CONV_2,
      entity: { name: 'delta-page', type: 'fact', slug: 'delta-page', scope: 'collaboration' },
    }),
  );
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa007',
      lesson: 'Epsilon page DIFFERENT statement.',
      conv: CONV_1,
      entity: { name: 'epsilon-page', type: 'fact', slug: 'epsilon-page', scope: 'collaboration' },
    }),
  );
  // Filter probes: a CONFIRMED row on the same subject (must never group),
  // and a domain-stamped row (MM-120 filter order).
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa008',
      lesson: 'Example Person confirmed legacy statement.',
      conv: CONV_1,
      lifecycle: 'confirmed',
      entity: {
        name: 'example-person-confirmed',
        type: 'person',
        slug: 'example-person-confirmed',
        scope: 'person',
        subject: 'Example Person Confirmed',
      },
    }),
  );
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaaaa009',
      lesson: 'Example Person world-domain statement.',
      conv: CONV_1,
      domain: 'world',
      entity: {
        name: 'example-person-world',
        type: 'person',
        slug: 'example-person-world',
        scope: 'person',
        subject: 'Example Person World',
      },
    }),
  );
});

test('case 1: reworded restatement pair from 2 convs -> ONE group, sources:2, ready_to_promote:false (MM-144)', async () => {
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s });
  const res = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  const group = res.assumptions.find((a) => a.ids.includes('aaaaaaaa001'));
  ok(group, 'the reworded pair surfaces as an assumption group');
  eq(group.ids.length, 2, 'both wordings are in ONE group');
  ok(group.ids.includes('aaaaaaaa002'), 'the reworded sibling is in the group');
  eq(group.sources, 2, 'sources = distinct convs across the group');
  // MM-144: the two-source SIGNAL is per-statement. A reworded pair is TWO
  // distinct lesson texts, each seen in ONE conversation: bucket recurrence
  // is no longer promotion evidence. Near-duplicate restatements of one
  // statement need similarity clustering (card option (c), MM-140 math);
  // exact-text recurrence still promotes (case 2's identical delta pair).
  eq(
    group.ready_to_promote,
    false,
    'reworded pair: no single statement text recurred (MM-144 per-statement signal)',
  );
  eq(group.reason, 'single source, no attestation', 'strongest statement has one source');
  ok(
    group.seen_in.includes(CONV_1) && group.seen_in.includes(CONV_2),
    'seen_in carries both conversations',
  );
});

test('case 2: grouping floor (same-name rows group, different names never merge)', async () => {
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s });
  const res = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  const delta = res.assumptions.find((a) => a.ids.includes('aaaaaaaa005'));
  ok(delta, 'the same-name identical pair groups');
  eq(delta.ids.length, 2, 'both identical delta rows in one group');
  eq(delta.sources, 2, 'the delta pair is two-source ready');
  eq(delta.ready_to_promote, true, 'two-source rule fires');
  const eps = res.assumptions.find((a) => a.ids.includes('aaaaaaaa007'));
  ok(eps, 'the different-name statement stays its own group');
  eq(eps.ids.length, 1, 'different names never merge');
  eq(eps.ready_to_promote, false, 'single source, no attestation');
});

test('case 3: filters run BEFORE grouping (confirmed row excluded; domain filter narrows)', async () => {
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s });
  const res = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  // MM-118/semantic gate: the confirmed row never appears, and the subject
  // group's text count is unaffected by it.
  ok(
    !res.assumptions.some((a) => a.ids.includes('aaaaaaaa008')),
    'confirmed row is not an assumption',
  );
  const group = res.assumptions.find((a) => a.ids.includes('aaaaaaaa001'));
  ok(!group.ids.includes('aaaaaaaa009'), 'the domain-stamped row is in its own bucket');
  // MM-120: the domain filter narrows BEFORE grouping.
  const world = await tools.list_assumptions({ userId: USER_A, limit: 200, domain: 'world' });
  eq(world.total, 1, 'domain=world returns only the world row');
  eq(world.assumptions[0].ids[0], 'aaaaaaaa009', 'the world row is the returned one');
  // MM-117: the slug filter narrows BEFORE grouping.
  const bySlug = await tools.list_assumptions({ userId: USER_A, limit: 200, slug: 'gamma-page' });
  eq(bySlug.total, 1, 'slug filter returns the gamma group only');
  eq(bySlug.assumptions[0].ids.length, 2, 'the gamma group carries both identical rows');
});

test('case 4a: confirm fan-out UNCHANGED — reworded pair promotes ONLY the identical rows', async () => {
  // The HARD CONSTRAINT: grouping changes evidence counting, never decision
  // semantics. Confirming one wording of the reworded pair must NOT promote
  // the reworded sibling (it is not an identical statement).
  const res = await callResolve({ id: 'aaaaaaaa001', decision: 'confirm' }, { id: USER_A });
  eq(res.statusCode, 200, `route 200, got ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.promoted, true, 'the targeted row promotes');
  const ids = res.body.outcome.promoted_ids || [];
  ok(
    !ids.includes('aaaaaaaa002'),
    `the REWORDED sibling must NOT fan out: ${JSON.stringify(res.body.outcome)}`,
  );
  const rows = await s.listRows(USER_A, {});
  eq(
    rows.find((r) => r.id === 'aaaaaaaa001').lifecycle,
    'confirmed',
    'the targeted row is confirmed',
  );
  eq(
    rows.find((r) => r.id === 'aaaaaaaa002').lifecycle,
    'assumption',
    'the reworded sibling row stays an assumption',
  );
});

test('case 4b: confirm fan-out UNCHANGED — identical statements still fan out to both rows', async () => {
  const res = await callResolve({ id: 'aaaaaaaa003', decision: 'confirm' }, { id: USER_A });
  eq(res.statusCode, 200, `route 200, got ${JSON.stringify(res.body)}`);
  const ids = res.body.outcome.promoted_ids || [];
  eq(ids.length, 2, `identical-statement fan-out promotes both rows: ${JSON.stringify(ids)}`);
  ok(ids.includes('aaaaaaaa003') && ids.includes('aaaaaaaa004'), 'both identical rows');
  const rows = await s.listRows(USER_A, {});
  eq(rows.find((r) => r.id === 'aaaaaaaa004').lifecycle, 'confirmed', 'sibling confirmed');
});

test('teardown: drop mm_mm141_eval and assert the db list is unchanged', async () => {
  await db.dropDatabase();
  await s.close();
  await client.close();
  const probe = new _MC(URI, { serverSelectionTimeoutMS: 5000 });
  await probe.connect();
  const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await probe.close();
  eq(dbsAfter, dbsBefore, 'db list unchanged after teardown');
  console.log('DROP CONFIRMED:', DB_NAME, 'dropped.');
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL  ${name}\n      ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
})();
