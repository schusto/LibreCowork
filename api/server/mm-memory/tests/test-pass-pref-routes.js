#!/usr/bin/env node
'use strict';
// test-pass-pref-routes.js — acceptance tests for the MM per-user pass
// preference endpoints (card MM-48): GET /pass-prefs, PUT /pass-prefs.
//
// Harness: exactly tests/test-prompt-routes.js — stub express + middleware in
// require.cache, load routes/mm-memory.js, grab the router, invoke the
// registered handlers directly (supertest-free). The stub router records
// get/post only; the PUT handler is recovered from the recorded tuple whose
// path is '/pass-prefs' and whose handler is NOT the GET one (the GET
// handler is the first registered for that path).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b48_prefs. The db is dropped in the teardown test and the database list
// is printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-pass-pref-routes.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b48_prefs'; // isolated test db, never anything else
const DB_GUARD = /^mm_b48_prefs/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── stubs for the route file's unresolvable imports (prompt-routes pattern) ──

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
  // Express signature: router.get(path, ...middleware, handler).
  const router = {
    routes: [],
    get: (...a) => router.routes.push(a),
    post: (...a) => router.routes.push(a),
  };
  const app = { use: () => app };
  app.Router = () => router;
  return app;
}
stubModule('express', fakeExpress());
// Auth stub with a toggle: the unauthenticated test flips it off.
const AUTH_STATE = { authed: true };
function fakeRequireJwtAuth(req, res, next) {
  if (!AUTH_STATE.authed) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}
const MIDDLEWARE_STUB = {
  requireJwtAuth: fakeRequireJwtAuth,
  configMiddleware: fakeRequireJwtAuth,
};
stubModule(path.join(MM_DIR, '..', 'middleware.js'), MIDDLEWARE_STUB);
stubModule('~/server/middleware', MIDDLEWARE_STUB);
// MM-96: the route loads the capability system at require time; these tests
// never exercise the admin gate, so a permissive stub keeps the route loadable.
stubModule('~/server/middleware/roles/capabilities', {
  hasCapability: async () => true,
});
stubModule('@librechat/data-schemas', {
  SystemCapabilities: { ACCESS_ADMIN: 'access:admin' },
});

// Layout-aware route resolution (same candidates as test-prompt-routes.js).
const ROUTE_CANDIDATES = [
  path.resolve(MM_DIR, '..', 'routes', 'mm-memory.js'), // base layout
  path.resolve(MM_DIR, '..', '..', '..', 'api', 'server', 'routes', 'mm-memory.js'),
];
const ROUTE_FILE = ROUTE_CANDIDATES.find((p) => fs.existsSync(p));
if (!ROUTE_FILE) {
  console.log(
    'SKIP: routes/mm-memory.js not present in this tree (canonical carries no host routes). Run from base/ to execute.',
  );
  process.exit(0);
}
const routeMod = require(ROUTE_FILE);
const router = routeMod.router || routeMod;
// The stub records get/post tuples without the method. '/pass-prefs' is
// registered TWICE (GET then PUT/POST-fallback): the GET handler is the
// first tuple for the path, the write handler the second. Method identity
// comes from registration order, same recovery trick as test-prompt-routes.
const handlers = {};
for (const entry of router.routes || []) {
  const [routePath, ...fns] = entry;
  const fn = fns[fns.length - 1];
  if (typeof fn !== 'function') continue;
  handlers[routePath] = handlers[routePath] || [];
  handlers[routePath].push(fn);
}
function firstHandler(routePath) {
  return handlers[routePath] && handlers[routePath].length ? handlers[routePath][0] : null;
}
function writeHandler(routePath) {
  return handlers[routePath] && handlers[routePath].length > 1 ? handlers[routePath][1] : null;
}

// ── tiny test harness (same shape as the other suites) ───────────────────────

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(
    a,
    b,
    msg || 'values differ: ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b),
  );
}
function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(c) {
      res.statusCode = c;
      return res;
    },
    json(b) {
      res.body = b;
      return res;
    },
  };
  return res;
}
async function call(handler, req, opts) {
  const o = opts || {};
  const res = makeRes();
  await handler(
    {
      config: o.config || configDefault,
      user: o.noUser ? undefined : { id: o.userId || 'user-a' },
      body: o.body || {},
      query: o.query || {},
      params: o.params || {},
    },
    res,
  );
  return res;
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db;
let dbsBefore = [];
// Distinct dbNames per ceiling configuration: the route file caches one
// pass-prefs store per (connection, dbName) with the ceiling frozen at
// construction (same caching discipline as the prompt stores), so a capped
// ceiling needs its own db key.
const configDefault = { memory: { mm: { enabled: true, dbName: DB_NAME, connectionString: URI } } };
const configCapped = {
  memory: {
    mm: {
      enabled: true,
      dbName: `${DB_NAME}_capped`,
      connectionString: URI,
      ingest: { passes: { extraction: false } },
    },
  },
};

test('connect to live Mongo, record db list BEFORE', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
});

// ── GET /pass-prefs ─────────────────────────────────────────────────────────

test('GET /pass-prefs: ceiling + effective user booleans (doc-less user = ceiling)', async () => {
  const res = await call(
    firstHandler('/pass-prefs'),
    {},
    { userId: 'user-a', config: configDefault },
  );
  eq(res.statusCode, 200);
  eq(res.body.ceiling, {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
    linkJudge: true,
  });
  eq(res.body.user, {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
    linkJudge: true,
  });
  eq(await db.collection('mm_user_pass_prefs').countDocuments({}), 0, 'GET wrote nothing');
});

test('GET /pass-prefs: reflects the stored preference; user isolation holds', async () => {
  await db.collection('mm_user_pass_prefs').insertOne({
    userId: 'user-a',
    passes: { extraction: false, agentImprovement: true, personalLearning: true },
    updatedAt: new Date().toISOString(),
  });
  const a = await call(
    firstHandler('/pass-prefs'),
    {},
    { userId: 'user-a', config: configDefault },
  );
  eq(a.body.user, {
    extraction: false,
    agentImprovement: true,
    personalLearning: true,
    linkJudge: true,
  });
  const b = await call(
    firstHandler('/pass-prefs'),
    {},
    { userId: 'user-b', config: configDefault },
  );
  eq(
    b.body.user,
    { extraction: true, agentImprovement: true, personalLearning: true, linkJudge: true },
    'user B never sees user A preference',
  );
});

// ── PUT /pass-prefs (clamped to ceiling) ────────────────────────────────────

test('PUT /pass-prefs: stores the choice, clamps to the ceiling, reports clamped', async () => {
  // configCapped: extraction disabled by config.
  const res = await call(
    writeHandler('/pass-prefs'),
    {},
    {
      userId: 'user-c',
      config: configCapped,
      body: { passes: { extraction: true, agentImprovement: false } },
    },
  );
  eq(res.statusCode, 200);
  eq(res.body.ceiling, {
    extraction: false,
    agentImprovement: true,
    personalLearning: true,
    linkJudge: true,
  });
  eq(
    res.body.user,
    { extraction: false, agentImprovement: false, personalLearning: true, linkJudge: true },
    'extraction forced off (ceiling), agentImprovement off (user choice), personalLearning at ceiling',
  );
  eq(res.body.clamped, ['extraction'], 'the forced pass is reported');
  const doc = await client
    .db(`${DB_NAME}_capped`)
    .collection('mm_user_pass_prefs')
    .findOne({ userId: 'user-c' });
  eq(doc.passes.extraction, false, 'a config-disabled pass is never STORED as true');
  // last-write-wins: a second PUT replaces, one doc only
  const res2 = await call(
    writeHandler('/pass-prefs'),
    {},
    {
      userId: 'user-c',
      config: configCapped,
      body: { passes: { personalLearning: false } },
    },
  );
  eq(res2.body.user, {
    extraction: false,
    agentImprovement: true,
    personalLearning: false,
    linkJudge: true,
  });
  eq(
    await client
      .db(`${DB_NAME}_capped`)
      .collection('mm_user_pass_prefs')
      .countDocuments({ userId: 'user-c' }),
    1,
    'one doc: last-write-wins, no revisions',
  );
});

test('MM-70: the judge ceiling is nested (linkGrowth.judgeEnabled); a judge opt-in is clamped', async () => {
  // Same caching discipline: a distinct dbName keys a fresh pass-prefs store
  // with this ceiling frozen at construction.
  const configJudgeCapped = {
    memory: {
      mm: {
        enabled: true,
        dbName: `${DB_NAME}_judge`,
        connectionString: URI,
        ingest: { passes: { linkGrowth: { judgeEnabled: false } } },
      },
    },
  };
  const res = await call(
    writeHandler('/pass-prefs'),
    {},
    {
      userId: 'user-judge',
      config: configJudgeCapped,
      body: { passes: { linkJudge: true } },
    },
  );
  eq(res.statusCode, 200);
  eq(res.body.ceiling.linkJudge, false, 'the nested judgeEnabled:false is the ceiling');
  eq(res.body.user.linkJudge, false, 'the judge opt-in is clamped off');
  ok(
    res.body.clamped.includes('linkJudge'),
    `clamped names linkJudge: ${JSON.stringify(res.body.clamped)}`,
  );
});

test('PUT /pass-prefs: missing passes body -> 400', async () => {
  const res = await call(
    writeHandler('/pass-prefs'),
    {},
    { userId: 'user-d', config: configDefault, body: {} },
  );
  eq(res.statusCode, 400);
});

// ── auth ────────────────────────────────────────────────────────────────────

test('unauthenticated: the auth middleware rejects before the handler runs', async () => {
  // The stub records the middleware chain per route tuple; replay it with
  // auth off and no user: requireJwtAuth must answer 401 and the handler
  // must never run.
  const tuple = (router.routes || []).find((e) => e[0] === '/pass-prefs');
  ok(tuple, 'GET /pass-prefs registered with its middleware chain');
  const chain = tuple.slice(1); // [requireJwtAuth, configMiddleware, handler]
  ok(chain.length >= 2, 'the route carries the authed middleware chain');
  AUTH_STATE.authed = false;
  const res = makeRes();
  let i = 0;
  const next = (err) => {
    if (err || res.statusCode !== 200 || i >= chain.length - 1) return; // handler not reached
    chain[i++](
      Object.assign(
        { config: configDefault, body: {}, query: {}, params: {} },
        { user: undefined },
      ),
      res,
      next,
    );
  };
  chain[0]({ config: configDefault, body: {}, query: {}, params: {} }, res, next);
  eq(res.statusCode, 401, 'unauthenticated request rejected with 401');
  ok(res.body && res.body.error, 'rejection carries an error body');
  AUTH_STATE.authed = true;
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b48_prefs (and the _capped variant) and print db list AFTER', async () => {
  await db.dropDatabase();
  // Drop BEFORE listing: Mongo only materialises a db once it holds data,
  // so the AFTER list must be taken after both drops.
  await client.db(`${DB_NAME}_capped`).dropDatabase();
  await client.db(`${DB_NAME}_judge`).dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  // The safety claim is about THIS test's footprint, not about the shared
  // Mongo staying byte-identical: other tests running between the BEFORE
  // snapshot and this teardown may leave their own _eval dbs behind, and an
  // exact-list comparison made this teardown fail on unrelated drift
  // (reproduced 2026-12-15: mm_b45_eval/mm_b64_eval appeared mid-run).
  // Assert instead: this test's dbs are gone, and no NEW db appeared.
  ok(!dbsAfter.includes(DB_NAME), 'mm_b48_prefs is gone');
  ok(!dbsAfter.includes(`${DB_NAME}_capped`), 'mm_b48_prefs_capped is gone');
  ok(!dbsAfter.includes(`${DB_NAME}_judge`), 'mm_b48_prefs_judge is gone');
  const created = dbsAfter.filter((n) => !dbsBefore.includes(n));
  eq(created, [], 'no new database appeared that this test did not drop');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
});

// ── runner ───────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}\n     ${e && e.stack ? e.stack : e}`);
    }
  }
  console.log(`\n${results.length} tests: ${results.length - failures} ok, ${failures} failed.`);
  process.exit(failures ? 1 : 0);
})();
