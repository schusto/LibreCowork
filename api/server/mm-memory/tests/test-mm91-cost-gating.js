#!/usr/bin/env node
'use strict';
// test-mm91-cost-gating.js — MM-91: GET /cost must be admin-gated.
//
// The defect: routes/mm-memory.js registered router.get('/cost', ...authed, ...)
// returning modelLayer.meter.snapshot() — a GLOBAL meter whose byUser buckets
// carry every user's token spend. Any authenticated user could read every
// other user's usage. The fix mirrors the /rebuild admin gate exactly: one
// isAdmin check, non-admin authenticated request => 403.
//
// Pattern: test-mm89-tier-wiring.js (route-level, stubbed express +
// middleware, full-chain handler replay).
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_costgate_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only: no personal content.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb> \
//        MM_AJV_PATH=<path-to-ajv> \
//        node api/server/mm-memory/tests/test-mm91-cost-gating.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const fs = require('fs');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_costgate_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_costgate_eval/;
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
// This mirrors how the real gate behaves for a user whose role holds no
// access:admin system grant.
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
// measured, not narrated.
const transportStub = {
  calls: [],
  async call(req) {
    transportStub.calls.push({ tier: req.tier, model: req.model, input: String(req.input || '') });
    return {
      verdict: { verdict: 'ok', proposals: [] },
      usage: { input_tokens: 111, output_tokens: 22 },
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

// ── minimal req/res + full-chain replay (test-mm89 pattern) ─────────────────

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
async function callRoute(routePath, user) {
  const route = handlers[routePath];
  ok(route, `${routePath} handler is registered`);
  const res = makeRes();
  const req = { config: null, user, body: {}, query: {}, params: {} };
  let i = 0;
  const fns = route.fns;
  const step = () => {
    if (res.headersSent || i >= fns.length) return;
    const r = fns[i++](req, res, step);
    if (r && typeof r.then === 'function') return r.then(step);
    return step();
  };
  await step();
  for (let t = 0; t < 800 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}

const USER_A = 'mm91-synthetic-user-a';
const USER_B = 'mm91-synthetic-user-b';
const NON_ADMIN = { id: USER_A };
// MM-96: the real user doc carries role as a string (or an unpopulated ref);
// the gate is the capability system, NOT req.user.roles. Admin = a user whose
// role holds the access:admin system grant (seedSystemGrants seeds ADMIN).
const ADMIN = { id: USER_B, role: 'ADMIN' };
const ADMIN_ALT = { id: 'mm91-synthetic-admin-alt', role: 'ADMIN' };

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
  process.env.MM_LIBRECHAT_DB = DB_NAME;
  capVerdicts.set(USER_B, true);
  capVerdicts.set('mm91-synthetic-admin-alt', true);
  config = {
    memory: {
      mm: {
        enabled: true,
        dbName: DB_NAME,
        connectionString: URI,
        extractionBaseUrl: 'http://127.0.0.1:1', // never dialled: transport is stubbed
        extractionModel: 'synthetic-extraction-model',
        prompts: { adminEditable: true },
      },
    },
  };
});

// ── 1. observe the CURRENT behaviour of /cost for a non-admin ──────────────

test('observe: non-admin GET /cost — defect returns 200 + global snapshot', async () => {
  const res = await callRoute('/cost', NON_ADMIN);
  console.log(`NON-ADMIN RESPONSE: ${res.statusCode} ${JSON.stringify(res.body).slice(0, 300)}`);
  // This test only OBSERVES; the gating assertions are below.
  ok(res.statusCode === 200 || res.statusCode === 403, `unexpected status ${res.statusCode}`);
});

// ── 2. THE DEFECT / THE FIX: non-admin gets 403, never the snapshot ────────

test('RED->GREEN: non-admin authenticated GET /cost gets 403, no meter payload', async () => {
  const res = await callRoute('/cost', NON_ADMIN);
  eq(
    res.statusCode,
    403,
    `non-admin must get 403 (the defect returns 200 + global snapshot), got ${res.statusCode}: ${JSON.stringify(res.body)}`,
  );
  ok(!res.body || !res.body.meter, 'the 403 body must NOT carry the meter snapshot');
});

test('MM-96: a user doc carrying roles:[{key:ADMIN}] but NO capability still gets 403', async () => {
  // The old broken predicate passed on this shape; the capability gate must not.
  const res = await callRoute('/cost', { id: 'mm91-fake-roles-admin', roles: [{ key: 'ADMIN' }] });
  eq(
    res.statusCode,
    403,
    `a roles-shaped user without the capability must get 403, got ${res.statusCode}`,
  );
});

test('non-admin with a non-ADMIN role string still gets 403', async () => {
  const res = await callRoute('/cost', { id: USER_A, role: 'USER' });
  eq(res.statusCode, 403, `non-ADMIN role must not pass the gate, got ${res.statusCode}`);
});

test('unauthenticated request still gets 401 (auth chain untouched)', async () => {
  const res = await callRoute('/cost', undefined);
  eq(res.statusCode, 401, `unauthenticated must get 401, got ${res.statusCode}`);
});

// ── 3. admin path still works: 200 + snapshot ───────────────────────────────

test('admin (roles key ADMIN) GET /cost gets 200 with the meter snapshot', async () => {
  const res = await callRoute('/cost', ADMIN);
  eq(res.statusCode, 200, `admin must get 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  ok(res.body && res.body.meter, 'admin response carries the meter');
  ok(typeof res.body.meter.llmCalls === 'number', 'meter carries llmCalls');
  ok(res.body.meter.byUser && typeof res.body.meter.byUser === 'object', 'meter carries byUser');
  console.log(`ADMIN RESPONSE: ${JSON.stringify(res.body).slice(0, 300)}`);
});

test('admin via the role string (the real user-doc shape) also passes', async () => {
  const res = await callRoute('/cost', ADMIN_ALT);
  eq(res.statusCode, 200, `roles:[{role:'ADMIN'}] must pass, got ${res.statusCode}`);
});

// ── 4. gate parity with /rebuild: same predicate, same status ───────────────

test('gate parity: /rebuild and /cost reject the same non-admin user the same way', async () => {
  const costRes = await callRoute('/cost', NON_ADMIN);
  const rebuildRes = await callRoute('/rebuild', NON_ADMIN);
  eq(costRes.statusCode, 403, '/cost non-admin status');
  eq(rebuildRes.statusCode, 403, '/rebuild non-admin status (reference gate)');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_costgate_eval and print db list AFTER', async () => {
  await evalDb.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_costgate_eval is gone');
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
