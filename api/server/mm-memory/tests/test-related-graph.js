#!/usr/bin/env node
'use strict';
// test-related-graph.js — acceptance tests for MM-64 (card UI-14): the bulk
// related-graph endpoint GET /api/mm-memory/related-graph.
//
// Surface under test:
//   routes/mm-memory.js GET /related-graph — one store.listPages scan, every
//   page's see_also edges projected off the page documents (MM-65), slug
//   order preserved, userId isolation enforced by the store.
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b64_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-related-graph.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b64_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b64_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── stubs for the route file's unresolvable imports (test-link-layer.js pattern) ──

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
function fakeRequireJwtAuth(req, res, next) {
  next();
}
stubModule('express', fakeExpress());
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

const ROUTE_CANDIDATES = [
  path.resolve(MM_DIR, '..', 'routes', 'mm-memory.js'),
  path.resolve(MM_DIR, '..', '..', '..', 'api', 'server', 'routes', 'mm-memory.js'),
];
const ROUTE_FILE = ROUTE_CANDIDATES.find((p) => fs.existsSync(p));
if (!ROUTE_FILE) {
  console.log('SKIP: routes/mm-memory.js not present in this tree.');
  process.exit(0);
}
const routeMod = require(ROUTE_FILE);
const router = routeMod.router || routeMod;
const handlers = {};
for (const entry of router.routes || []) {
  const [routePath, ...fns] = entry;
  const fn = fns[fns.length - 1];
  if (typeof fn === 'function') handlers[routePath] = fn;
}

// ── fixtures (synthetic, contract-shaped; same page shape as test-link-layer) ──

function page(over) {
  return Object.assign(
    {
      slug: 'alpha-team',
      name: 'Alpha Team',
      scope: 'collaboration',
      status: 'active',
      facts: [
        { text: 'Alpha team prefers short planning sessions.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

const U1 = 'aaaaaaaaaaaaaaaa';
const U2 = 'bbbbbbbbbbbbbbbb';

// ── tiny test harness (same shape as the other suites) ──────────────────────

const results = [];
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, msg);
}

// ── minimal req/res ─────────────────────────────────────────────────────────

const config = { memory: { mm: { enabled: true, dbName: DB_NAME } } };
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

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
});

test('seed: three U1 pages with see_also edges + one U2 page', async () => {
  await s.upsertPage(
    U1,
    page({
      slug: 'alpha-team',
      see_also: [
        { type: 'related', to: 'beta-project', why: 'token-overlap: planning' },
        { type: 'cooccur', to: 'gamma-notes', why: '3 shared conversations' },
      ],
    }),
  );
  await s.upsertPage(
    U1,
    page({ slug: 'beta-project', see_also: [{ type: 'related', to: 'alpha-team' }] }),
  );
  await s.upsertPage(U1, page({ slug: 'gamma-notes', see_also: [] }));
  await s.upsertPage(
    U2,
    page({ slug: 'alpha-team', see_also: [{ type: 'related', to: 'u2-only' }] }),
  );
});

// ── tests ───────────────────────────────────────────────────────────────────

test('GET /related-graph: route is registered', () => {
  ok(typeof handlers['/related-graph'] === 'function', 'route GET /related-graph is registered');
});

test('GET /related-graph: returns every U1 page with its see_also edges, slug order', async () => {
  const handler = handlers['/related-graph'];
  const res = makeRes();
  await handler({ config, user: { id: U1 }, params: {}, body: {}, query: {} }, res);
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  ok(Array.isArray(res.body.nodes), 'nodes is an array');
  eq(res.body.total, 3, 'total counts U1 pages only');
  eq(
    res.body.nodes.map((n) => n.slug),
    ['alpha-team', 'beta-project', 'gamma-notes'],
    'slug-sorted, one node per page',
  );
  const alpha = res.body.nodes.find((n) => n.slug === 'alpha-team');
  // Carried VERBATIM from the projection (the endpoint does not re-sort;
  // buildSeeAlso's own ordering is covered in test-link-layer.js).
  eq(
    alpha.see_also.map((e) => `${e.type}:${e.to}`),
    ['related:beta-project', 'cooccur:gamma-notes'],
    'alpha-team edges carried verbatim from the projection',
  );
  const gamma = res.body.nodes.find((n) => n.slug === 'gamma-notes');
  eq(gamma.see_also, [], 'a page without edges carries an empty array, never null');
});

test('GET /related-graph: userId isolation — U2 sees only its own page', async () => {
  const handler = handlers['/related-graph'];
  const res = makeRes();
  await handler({ config, user: { id: U2 }, params: {}, body: {}, query: {} }, res);
  eq(res.statusCode, 200, 'U2 request succeeds');
  eq(
    res.body.nodes.map((n) => n.slug),
    ['alpha-team'],
    'only the U2 page',
  );
  eq(
    res.body.nodes[0].see_also.map((e) => e.to),
    ['u2-only'],
    'U2 edges are U2 own',
  );
});

test('GET /related-graph: MM disabled -> 404 (ensureReady gate)', async () => {
  const handler = handlers['/related-graph'];
  const res = makeRes();
  await handler({ config: { memory: {} }, user: { id: U1 }, params: {}, body: {}, query: {} }, res);
  eq(res.statusCode, 404, 'disabled module answers 404, never 500');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b64_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  // This test's footprint, not exact-list identity: unrelated _eval dbs
  // left by other tests between the snapshots must not fail teardown
  // (same race as MM-100 in test-pass-pref-routes.js).
  ok(!dbsAfter.includes(DB_NAME), 'mm_b64_eval is gone');
  const created = dbsAfter.filter((n) => !dbsBefore.includes(n));
  eq(created, [], 'no new database appeared that this test did not drop');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  let failures = 0;
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}\n     ${e.message}`);
    }
  }
  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})();
