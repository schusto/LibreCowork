#!/usr/bin/env node
'use strict';
// test-mm116-confirm-path.js — MM-116: the route-level confirm regression gate.
//
// DEFECT (this suite is the regression gate): the HOST route
// (api/server/routes/mm-memory.js) built its resolve tools WITHOUT the libDb
// factory. The MCP server passes libDb; the route did not. Consequence:
// verifyResolveQuote always failed (no conversation reader), no confirm could
// ever attest, and single-source confirms returned promoted:false while the
// UI showed "confirm applied" as a success. Confirmed assumptions stayed
// assumptions forever (Erik 2026-12-16).
//
// FIX under test: the route wires libDb: () => getConvDb(store) into
// createResolveTools. This suite drives the REAL route handler (POST /resolve
// through the recorded middleware tuple, the test-assumptions-quote.js
// pattern) and asserts:
//   1. A quoted confirm whose quote VERBATIM-matches the source conversation
//      PROMOTES (lifecycle=confirmed, attested=true) through the route.
//   2. A quoted confirm whose quote does NOT match stays an assumption and
//      returns promoted:false (never a false success, never a throw).
//   3. A single-source confirm WITHOUT a quote returns promoted:false with the
//      core's reason (the UI now surfaces this instead of "applied").
//
// DATA SAFETY (binding): isolated db mm_mm116_eval only, dropped in teardown,
// db list asserted before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb> MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_HOST_DB_NAME=mm_mm116_eval node api/server/mm-memory/tests/test-mm116-confirm-path.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { MongoClient: _MC } = require(storeMod.resolveDriverPath());

const DB_NAME = 'mm_mm116_eval';
assert(/^mm_mm116_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
// MM_HOST_DB_NAME points the route's getConvDb at the SAME isolated db: the
// conversation collections live in the host db, here the eval db doubles as
// both (the route store and the conv reader read different collections).
// MUST be set before the route module is required: getConvDb reads it lazily
// but resolveLibDbName reads it at call time, and the client promise is
// cached at module level.
process.env.MM_HOST_DB_NAME = DB_NAME;

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'aaaaaaaaaaaaaaaa';
const CONV_ID = 'conv-mm116-0001';
const TRUE_QUOTE = 'please always verify the build before you claim it is fixed';
const WRONG_QUOTE = 'the build was verified and released on friday';

// ── stubs for the route file's unresolvable imports (test-assumptions-quote pattern) ──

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

const ROUTE_FILE = path.resolve(MM_DIR, '..', '..', '..', 'api', 'server', 'routes', 'mm-memory.js');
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

function assumptionRow(over) {
  return Object.assign(
    {
      id: 'aaaaaa0000b1',
      conv: CONV_ID,
      date: '2026-12-16',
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
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  // The host conversation collections, in the SAME eval db (MM_HOST_DB_NAME).
  const now = new Date();
  await db.collection('conversations').insertOne({
    _id: 'c1',
    conversationId: CONV_ID,
    title: 'Synthetic chat for MM-116',
    user: USER_A,
    isArchived: false,
    updatedAt: now,
  });
  await db.collection('messages').insertOne({
    conversationId: CONV_ID,
    sender: 'user',
    isCreatedByUser: true,
    createdAt: now,
    text: TRUE_QUOTE,
  });
  await s.appendRow(USER_A, assumptionRow({ id: 'aaaaaa0000b1' }));
  await s.appendRow(
    USER_A,
    assumptionRow({ id: 'aaaaaa0000b2', lesson: 'Example Person owns a blue bicycle.', conv: 'conv-mm116-0002' }),
  );
});

test('case 1: quoted confirm with a VERBATIM match PROMOTES through the route', async () => {
  const res = await callResolve(
    { id: 'aaaaaa0000b1', decision: 'confirm', quote: TRUE_QUOTE },
    { id: USER_A },
  );
  eq(res.statusCode, 200, 'route returns 200');
  ok(
    res.body.outcome.promoted === true,
    'verbatim quote attests and promotes (reason: ' + JSON.stringify(res.body.outcome) + ')',
  );
  const row = await s.getRow(USER_A, { id: 'aaaaaa0000b1' });
  eq(row.lifecycle, 'confirmed', 'row is confirmed');
  eq(row.attested, true, 'row carries the attested flag');
});

test('case 2: quoted confirm with a WRONG quote stays an assumption, promoted:false, no throw', async () => {
  const res = await callResolve(
    { id: 'aaaaaa0000b2', decision: 'confirm', quote: WRONG_QUOTE },
    { id: USER_A },
  );
  eq(res.statusCode, 200, 'route returns 200 (never throws on a mismatch)');
  eq(res.body.outcome.promoted, false, 'mismatch does not promote');
  const row = await s.getRow(USER_A, { id: 'aaaaaa0000b2' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
  ok(row.attested !== true, 'no attested flag on a mismatch');
});

test('case 3: single-source confirm WITHOUT a quote returns promoted:false with the core reason', async () => {
  await s.appendRow(
    USER_A,
    assumptionRow({ id: 'aaaaaa0000b3', lesson: 'Example Person likes green tea.', conv: 'conv-mm116-0003' }),
  );
  const res = await callResolve({ id: 'aaaaaa0000b3', decision: 'confirm' }, { id: USER_A });
  eq(res.statusCode, 200, 'route returns 200');
  eq(res.body.outcome.promoted, false, 'single source does not promote');
  ok(
    typeof res.body.outcome.reason === 'string' && res.body.outcome.reason.length > 0,
    'the core reason travels to the client (the UI surfaces it)',
  );
  const row = await s.getRow(USER_A, { id: 'aaaaaa0000b3' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
});

test('teardown: drop mm_mm116_eval and assert the db list is unchanged', async () => {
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
