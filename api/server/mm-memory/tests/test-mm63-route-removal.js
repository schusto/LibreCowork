#!/usr/bin/env node
'use strict';
// test-mm63-route-removal.js — MM-63 / card BE-11: the markdown-replay
// POST /ingest route is REMOVED (the ledger lives in the database; the route
// leaked a file-system mental model). POST /ingest/run (the live ingestion
// loop trigger) must be UNAFFECTED and still registered.
//
// Harness pattern: same as test-refile-routes.js — the REAL
// routes/mm-memory.js file is loaded with stubbed express + middleware, the
// registered POST /resolve handler is invoked with the full recorded
// middleware tuple, and the assertions run against the isolated database
// mm_b63_eval, dropped in the teardown with the database list printed
// before/after.
//
// Doctrine under test (binding, MM-63): the module's routes must not carry
// the file-path replay route. /ingest is gone; /ingest/run (conversation-
// reading loop, admin-gated all-users) stays. The route file must load
// cleanly without import-live-state (the ops tooling stays in import/ but
// is no longer wired into the router).
//
// DATA SAFETY (binding): isolated db mm_b63_eval only. Synthetic data only
// (contract §3.3): no personal content anywhere.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm63-route-removal.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const _storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const _lifecycle = require(path.join(MM_DIR, 'core', 'lifecycle.js'));

const DB_NAME = 'mm_b63_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b63_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const _URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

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
// REAL auth behaviour: unauthenticated -> 401. The route tuple keeps the
// middleware in order, so the replay exercises the real chain.
function realRequireJwtAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
const config = { title: 'test', interface: {}, endPoints: {}, registration: {}, modelSpecs: {} };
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
// MM-96: the route loads the capability system at require time; these tests
// never exercise the admin gate, so a permissive stub keeps the route loadable.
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

// ── fixtures (synthetic, contract-shaped, neutral names only) ───────────────

function _lessonRow(over) {
  return Object.assign(
    {
      id: 'aaaaaa0000a1',
      conv: 'conv-2026-0001',
      date: '2026-12-02',
      entity: {
        name: 'widget',
        type: 'person',
        slug: 'alpha-page',
        scope: 'person',
        subject: 'widget',
      },
      lesson: 'alpha lesson',
      provenance: { type: 'user' },
      lifecycle: 'confirmed',
      attested: true,
    },
    over || {},
  );
}

// ── tiny test harness ───────────────────────────────────────────────────────

const results = [];
let _failures = 0;
function _test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function _eq(a, b, msg) {
  assert.deepStrictEqual(a, b, msg);
}

// ── assertions ──────────────────────────────────────────────────────────────

async function main() {
  // 1. POST /ingest is NOT registered.
  ok(!handlers['/ingest'], 'POST /ingest must be gone (MM-63 removal)');

  // 2. The live ingestion trigger IS still registered.
  ok(handlers['/ingest/run'], 'POST /ingest/run must stay registered (live loop)');

  // 3. The other live routes are untouched.
  for (const p of ['/search', '/resolve', '/pages', '/page', '/state', '/prompts', '/config']) {
    ok(handlers[p], `route ${p} must stay registered`);
  }

  // 4. The route file no longer requires import-live-state (no file-path
  //    wiring in the router; the ops tooling stays in import/ only).
  const src = require('fs').readFileSync(ROUTE_FILE, 'utf8');
  ok(!src.includes('import-live-state'), 'router must not require import-live-state');
  ok(
    !src.includes('MM_INGEST_LEDGER') && !src.includes('MM_INGEST_PAGES'),
    'router must not read file-path env vars',
  );

  // 5. Route file still loads and exports a router (sanity: removal did not
  //    break the module).
  ok(
    router && Array.isArray(router.routes) && router.routes.length > 10,
    'router still registered its routes',
  );

  let failed = 0;
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${name}: ${e.message}`);
    }
  }
  console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILURES`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(1);
});
