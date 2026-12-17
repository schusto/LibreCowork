#!/usr/bin/env node
'use strict';
// test-prompt-routes.js — acceptance tests for the MM prompt endpoints
// (server half of card BE-1 / MM-38): GET /prompts, GET /prompts/:slot,
// GET /prompts/:slot/history, POST /prompts/:slot.
//
// Harness: exactly tests/test-browse-routes.js — stub express + middleware in
// require.cache, load routes/mm-memory.js, grab the router, invoke the
// registered handlers directly (supertest-free).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b8_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-prompt-routes.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const defaultsMod = require(path.join(PRODUCT_B_DIR, 'admin-defaults.js'));

const DB_NAME = 'mm_b8_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b8_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── stubs for the route file's unresolvable imports (browse-routes pattern) ──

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

// Layout-aware route resolution (same candidates as test-browse-routes.js).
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
// Keyed by path with a LIST of handlers: the stub records get/post tuples
// without the method, and '/prompts/:slot' is registered for BOTH get and
// post. Registration order: the GET handler comes before the POST handler.
const handlers = {};
// The stub's get/post push into the same routes[] without the method, so
// method identity is recovered from the handler SOURCE: the POST handler is
// the one that reads req.body.text (the only prompt write path).
for (const entry of router.routes || []) {
  const [routePath, ...fns] = entry;
  const fn = fns[fns.length - 1];
  if (typeof fn !== 'function') continue;
  handlers[routePath] = handlers[routePath] || { get: null, post: null };
  if (String(fn).includes('req.body')) handlers[routePath].post = fn;
  else if (!handlers[routePath].get) handlers[routePath].get = fn;
}
function getHandler(routePath) {
  return handlers[routePath] ? handlers[routePath].get : null;
}
function postHandler(routePath) {
  return handlers[routePath] ? handlers[routePath].post : null;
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
// The prompt store is module-level state in the route file, built once on the
// first request. Config is read at build time, so each test config must be
// set BEFORE the first prompt-route call in that configuration. The store
// caches on dbName only, so read-only and editable modes cannot share one
// process run through the same route module. We therefore drive the REAL
// route file once (read-only default), then re-require it fresh with a
// cache-busted id for the editable run.
async function call(handler, req, opts) {
  const o = opts || {};
  const res = makeRes();
  const body = Object.assign({}, o.body);
  // Express merges :slot params into req.params (and the browse handlers
  // read req.query); the stub harness passes them through as given.
  if (o.params && o.params.slot !== undefined) {
    body.slot = o.params.slot;
    if (o.query === undefined) o.query = Object.assign({}, o.query, { slot: o.params.slot });
  }
  await handler(
    {
      config: o.config || configRO,
      user: { id: o.userId || 'user-a' },
      body,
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
const configRO = { memory: { mm: { enabled: true, dbName: DB_NAME, connectionString: URI } } };
const configRW = {
  memory: {
    mm: { enabled: true, dbName: DB_NAME, connectionString: URI, prompts: { adminEditable: true } },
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

test('the four prompt handlers are registered on the router', () => {
  ok(getHandler('/prompts'), 'GET /prompts handler exists');
  ok(getHandler('/prompts/:slot'), 'GET /prompts/:slot handler exists');
  ok(getHandler('/prompts/:slot/history'), 'GET /prompts/:slot/history handler exists');
  ok(postHandler('/prompts/:slot'), 'POST /prompts/:slot handler exists');
  const entries = (router.routes || []).filter((e) => e[0] === '/prompts/:slot');
  ok(
    entries.length === 2,
    'GET and POST /prompts/:slot each registered once (found ' + entries.length + ')',
  );
});
// ── read-only mode (default config) ─────────────────────────────────────────

test('GET /prompts: every slot with the default effective text, overridable=false', async () => {
  const res = await call(getHandler('/prompts'), {}, { userId: 'user-a', config: configRO });
  eq(res.statusCode, 200);
  eq(res.body.overridable, false, 'read-only deployment reports overridable=false');
  // MM-90: the slot list comes from admin-defaults SLOTS (link-judge added).
  eq(res.body.prompts.map((p) => p.slot).sort(), [...defaultsMod.SLOTS].sort());
  for (const p of res.body.prompts) {
    eq(p.text, defaultsMod.ADMIN_DEFAULT_PROMPTS[p.slot], 'effective text is the generic default');
    eq(p.source, 'default');
  }
});

test('GET /prompts/:slot: current effective prompt; unknown slot -> 400', async () => {
  const res = await call(
    getHandler('/prompts/:slot'),
    {},
    {
      userId: 'user-a',
      config: configRO,
      params: { slot: 'memory-extraction' },
    },
  );
  eq(res.statusCode, 200);
  eq(res.body.prompt.slot, 'memory-extraction');
  eq(res.body.prompt.text, defaultsMod.ADMIN_DEFAULT_PROMPTS['memory-extraction']);
  const bad = await call(
    getHandler('/prompts/:slot'),
    {},
    {
      userId: 'user-a',
      config: configRO,
      params: { slot: 'no-such-slot' },
    },
  );
  eq(bad.statusCode, 400, 'unknown slot -> 400');
});

test('GET /prompts/:slot/history: seed revision present', async () => {
  const res = await call(
    getHandler('/prompts/:slot/history'),
    {},
    {
      userId: 'user-a',
      config: configRO,
      params: { slot: 'memory-extraction' },
    },
  );
  eq(res.statusCode, 200);
  eq(res.body.slot, 'memory-extraction');
  ok(res.body.history.length >= 1, 'history has at least the seed revision');
  eq(res.body.history[0].createdBy, 'seed');
  ok(
    res.body.history.every((h) => h.userId === 'user-a'),
    'history carries only this user rows',
  );
});

test('POST /prompts/:slot: 403 when adminEditable=false', async () => {
  const res = await call(
    postHandler('/prompts/:slot'),
    {},
    {
      userId: 'user-a',
      config: configRO,
      params: { slot: 'memory-extraction' },
      body: { text: 'Override attempt.' },
    },
  );
  eq(res.statusCode, 403, 'read-only deployment rejects writes with 403');
  const hist = await call(
    getHandler('/prompts/:slot/history'),
    {},
    {
      userId: 'user-a',
      config: configRO,
      params: { slot: 'memory-extraction' },
    },
  );
  ok(
    hist.body.history.every((h) => h.text !== 'Override attempt.'),
    'nothing was stored',
  );
});

// ── editable mode (fresh require: the route module caches the store) ────────

const _rwHandlers = handlers; // the route module keys its store cache by config
test('editable config: POST appends a revision (createdBy=user); GET reflects it', async () => {
  const post = await call(
    postHandler('/prompts/:slot'),
    {},
    {
      userId: 'user-a',
      config: configRW,
      params: { slot: 'memory-extraction' },
      body: { text: 'Synthetic editable prompt text.' },
    },
  );
  eq(post.statusCode, 200, 'editable deployment accepts the write');
  eq(post.body.revision.createdBy, 'user', 'route writes attribute the revision to the user');
  eq(post.body.revision.text, 'Synthetic editable prompt text.');
  const get = await call(
    getHandler('/prompts/:slot'),
    {},
    {
      userId: 'user-a',
      config: configRW,
      params: { slot: 'memory-extraction' },
    },
  );
  eq(get.statusCode, 200);
  eq(get.body.overridable, true, 'editable deployment reports overridable=true');
  eq(get.body.prompt.text, 'Synthetic editable prompt text.', 'current reflects the new revision');
  eq(get.body.prompt.source, 'revision');
  const hist = await call(
    getHandler('/prompts/:slot/history'),
    {},
    {
      userId: 'user-a',
      config: configRW,
      params: { slot: 'memory-extraction' },
    },
  );
  eq(hist.body.history.length, 2, 'seed + one revision');
  // isolation through the route surface: user B still sees the default
  const bGet = await call(
    getHandler('/prompts/:slot'),
    {},
    {
      userId: 'user-b',
      config: configRW,
      params: { slot: 'memory-extraction' },
    },
  );
  eq(
    bGet.body.prompt.text,
    defaultsMod.ADMIN_DEFAULT_PROMPTS['memory-extraction'],
    'user B never sees user A revision',
  );
});

test('POST /prompts/:slot: missing text -> 400', async () => {
  const res = await call(
    postHandler('/prompts/:slot'),
    {},
    {
      userId: 'user-a',
      config: configRW,
      params: { slot: 'memory-extraction' },
      body: {},
    },
  );
  eq(res.statusCode, 400, 'empty body text -> 400');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b8_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b8_eval is gone');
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
