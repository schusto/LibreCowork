#!/usr/bin/env node
'use strict';
// test-browse-routes.js — acceptance tests for the MM browse endpoints
// (server half of card B5): GET /pages, GET /page, GET /state.
//
// The route file requires express + ~/server/middleware, which are not
// installable in the test tree. So the test registers a stub for BOTH
// module ids in require.cache before loading routes/mm-memory.js, and the
// route module's minimal refactor (express.Router() guarded with a stub
// fallback + `module.exports = router; module.exports.router = router;`)
// lets us grab the router and invoke the registered handlers directly,
// supertest-free.
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b5_eval. The db is dropped in the teardown test and the database list
// is printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-browse-routes.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { _createCoexistenceSwitch } = require(path.join(PRODUCT_B_DIR, 'coexistence.js'));

const DB_NAME = 'mm_b5_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b5_eval/;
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
  // require.cache is keyed by RESOLVED filename; for bare ids that key only
  // exists after a successful resolve, which we cannot force. So also
  // intercept at the resolver level (the stub is only ever hit for these
  // exact ids; everything else resolves normally).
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
function fakeRequireJwtAuth(req, res, next) {
  next();
}
stubModule('express', fakeExpress());
// The route file resolves the middleware through module-alias ("~/server/...").
// Stub both the resolved absolute path and the literal alias id so the
// require succeeds whether or not module-alias is active.
const MIDDLEWARE_STUB = { requireJwtAuth: fakeRequireJwtAuth };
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

// Layout-aware route resolution: base/ keeps routes at api/server/routes/,
// the canonical tree has no routes (they are host integration). Skip with a
// clear message when running from a tree that does not carry them.
const ROUTE_CANDIDATES = [
  path.resolve(MM_DIR, '..', 'routes', 'mm-memory.js'), // base layout
  path.resolve(MM_DIR, '..', '..', '..', 'api', 'server', 'routes', 'mm-memory.js'),
];
const ROUTE_FILE = ROUTE_CANDIDATES.find((p) => require('fs').existsSync(p));
if (!ROUTE_FILE) {
  console.log(
    'SKIP: routes/mm-memory.js not present in this tree (canonical carries no host routes). Run from base/ to execute.',
  );
  process.exit(0);
}
const routeMod = require(ROUTE_FILE);
const router = routeMod.router || routeMod;
const handlers = {};
for (const entry of router.routes || []) {
  // The stub records router.get(path, mw..., handler) call args; the method
  // is not in the tuple. Both the POST and GET routes are captured; the
  // browse tests only invoke the three paths they assert on.
  const [routePath, ...fns] = entry;
  const fn = fns[fns.length - 1];
  if (typeof fn === 'function') handlers[routePath] = fn;
}

// ── fixtures (synthetic, contract-shaped) ───────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      id: 'aabbccddeeff',
      conv: 'conv-2026-0002',
      date: '2026-12-05',
      entity: {
        name: 'example-method',
        type: 'task-type',
        slug: 'example-method',
        scope: 'collaboration',
      },
      lesson: 'Example lesson text for synthetic testing.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
}

function page(over) {
  return Object.assign(
    {
      slug: 'example-method',
      name: 'Example Method',
      scope: 'collaboration',
      status: 'active',
      lifecycle: 'confirmed',
      facts: [
        { text: 'Example lesson text for synthetic testing.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Example Method', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

// ── tiny test harness (same shape as product-b/tests) ───────────────────────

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
async function call(handler, req, query) {
  const res = makeRes();
  await handler({ config, user: { id: req.userId }, body: {}, query: query || {} }, res);
  if (res.statusCode !== 200) {
    throw new Error(`expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed store', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();

  // user-a: two pages + rows; user-b: one page.
  await s.upsertPage('user-a', page());
  await s.upsertPage(
    'user-a',
    page({
      slug: 'other-method',
      name: 'Other Method',
      lifecycle: 'assumption',
      facts: [{ text: 'Second synthetic fact.', provenance: { type: 'inferred' } }],
    }),
  );
  await s.upsertPage('user-b', page({ slug: 'beta-secret-page', name: 'Beta Secret Page' }));
  await s.appendRow('user-a', lessonRow());
  await s.appendRow(
    'user-a',
    lessonRow({
      id: '112233445566',
      entity: {
        name: 'other-method',
        type: 'task-type',
        slug: 'other-method',
        scope: 'collaboration',
      },
      lesson: 'Second synthetic lesson.',
    }),
  );
  await s.appendRow('user-b', lessonRow({ lesson: 'User B own lesson.' }));
});

test('all three GET handlers are registered on the router', () => {
  ok(handlers['/pages'], 'GET /pages handler exists');
  ok(handlers['/page'], 'GET /page handler exists');
  ok(handlers['/state'], 'GET /state handler exists');
});

// ── GET /pages ──────────────────────────────────────────────────────────────

test('pages: lists user A pages with total; filters by lifecycle', async () => {
  const all = await call(handlers['/pages'], { userId: 'user-a' });
  eq(all.total, 2, 'user A has two pages');
  eq(
    all.pages.map((p) => p.slug),
    ['example-method', 'other-method'],
  );
  const filtered = await call(
    handlers['/pages'],
    { userId: 'user-a' },
    { lifecycle: 'assumption' },
  );
  eq(filtered.total, 1, 'one assumption-lifecycle page');
  eq(filtered.pages[0].slug, 'other-method');
});

test('pages: limit/offset paging (default 50, max 200)', async () => {
  const paged = await call(handlers['/pages'], { userId: 'user-a' }, { limit: '1', offset: '1' });
  eq(paged.total, 2, 'total is the FULL count, not the page size');
  eq(paged.pages.length, 1, 'limit applied');
  eq(paged.pages[0].slug, 'other-method', 'offset applied');
  const clamped = await call(handlers['/pages'], { userId: 'user-a' }, { limit: '9999' });
  ok(clamped.pages.length <= 200, 'limit clamped to 200');
});

test('pages: userId scoping — user B sees only its own pages', async () => {
  const b = await call(handlers['/pages'], { userId: 'user-b' });
  eq(b.total, 1, 'user B sees exactly one page');
  eq(b.pages[0].slug, 'beta-secret-page');
  ok(
    b.pages.every((p) => p.slug !== 'example-method'),
    'B never sees A pages',
  );
});

// ── GET /page ───────────────────────────────────────────────────────────────

test('page: returns the page plus its ledger rows (entity.slug match)', async () => {
  const out = await call(handlers['/page'], { userId: 'user-a' }, { slug: 'example-method' });
  ok(out.page, 'page present');
  eq(out.page.slug, 'example-method');
  eq(
    out.rows.map((r) => r.id),
    ['aabbccddeeff'],
    'only the rows linked to this page',
  );
  ok(
    out.rows.every((r) => r.lesson !== 'Second synthetic lesson.'),
    'no foreign rows',
  );
});

test('page: 404 for a missing slug; 404 for a foreign slug (userId scoping)', async () => {
  const missing = makeRes();
  await handlers['/page'](
    { config, user: { id: 'user-a' }, body: {}, query: { slug: 'nope' } },
    missing,
  );
  eq(missing.statusCode, 404, 'missing slug -> 404');
  const foreign = makeRes();
  await handlers['/page'](
    { config, user: { id: 'user-b' }, body: {}, query: { slug: 'example-method' } },
    foreign,
  );
  eq(foreign.statusCode, 404, "user B asking for A's slug -> 404");
  const noSlug = makeRes();
  await handlers['/page']({ config, user: { id: 'user-a' }, body: {}, query: {} }, noSlug);
  eq(noSlug.statusCode, 400, 'missing slug -> 400');
});

// ── GET /state ──────────────────────────────────────────────────────────────

test('state: returns mmEnabled from the coexistence switch', async () => {
  const st = await call(handlers['/state'], { userId: 'user-a' });
  eq(typeof st.mmEnabled, 'boolean', 'mmEnabled is a boolean');
  eq(st.upstreamReadable, true, 'upstream stays readable');
  if (st.mmEnabled) {
    ok(st.frozenAt, 'frozenAt present while enabled');
  }
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b5_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b5_eval is gone');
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
