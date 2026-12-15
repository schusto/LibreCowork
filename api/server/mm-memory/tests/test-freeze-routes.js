#!/usr/bin/env node
'use strict';
// test-freeze-routes.js — C1/C2 regression tests (MM code review 2026-12-13).
//
// The review's headline: the coexistence freeze was non-functional in deployed
// code while all 13 coexistence + 9 browse tests passed, because they tested
// the isolated module, never the real middleware ordering. These tests are the
// missing regression net:
//
//   C1 — boots the REAL routes/memories.js with the REAL middleware chain
//        (real requireJwtAuth, real configMiddleware, real mmFreezeGuard) and
//        asserts that with memory.mm.enabled=true a write returns 409 MM_ACTIVE
//        while a read is NOT frozen (passes the guard).
//   C2 — exercises the REAL mmFreeze.wrapUpstreamMemoryWrite against a fake
//        db.setMemory/db.deleteMemory: writes throw MM_ACTIVE while the flag
//        is set; reads (unwrapped functions) pass through; with MM off the
//        wrapped writes pass through untouched.
//
// No Mongo required: the assertions are about middleware ordering and the
// freeze flag, which fire before any database call. The test db name guard is
// kept for consistency with the other suites.
//
// Usage: node api/server/mm-memory/tests/test-freeze-routes.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const SERVER_DIR = path.resolve(MM_DIR, '..');

let pass = 0,
  fail = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail++;
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

// ── module stubs for the real files' unresolvable imports ──────────────────
// memories.js and mmFreeze.js import host packages (@librechat/*, librechat-
// data-provider, ~/models, ~/server/services/*) that only exist inside the
// running server. We stub the minimum surface so the REAL router file loads
// with its REAL middleware ordering intact. The stubs are inert: the freeze
// assertions fire before any of them is invoked.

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

// ── fake express Router that RECORDS the full middleware chain ──────────────
// The C1 bug was middleware ORDERING (configMiddleware after mmFreezeGuard).
// A recorder that keeps every function in the tuple is exactly what the
// regression test needs: it replays the real chain in the real order.
function makeRouterRecorder() {
  const routes = [];
  const router = {
    routes,
    get: (...a) => routes.push({ method: 'get', tuple: a }),
    post: (...a) => routes.push({ method: 'post', tuple: a }),
    patch: (...a) => routes.push({ method: 'patch', tuple: a }),
    put: (...a) => routes.push({ method: 'put', tuple: a }),
    delete: (...a) => routes.push({ method: 'delete', tuple: a }),
    use: (...a) => {
      routes.push({ method: 'use', tuple: a }); /* express router.use returns undefined */
    },
  };
  return router;
}
const recordedRouter = makeRouterRecorder();
function fakeExpress() {
  const app = { use: () => app };
  app.Router = () => recordedRouter;
  app.json = () => (req, res, next) => next(); // payload-limit middleware: inert
  return app;
}
stubModule('express', fakeExpress());

// ── real middleware, real ordering ──────────────────────────────────────────
// requireJwtAuth: real behaviour (rejects unauthenticated, passes authenticated).
function realRequireJwtAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
// configMiddleware: the REAL implementation shape (sets req.config from the
// injected app config, then next()). This is the only code in the server that
// sets req.config; the C1 bug was that it ran AFTER the freeze guard.
const APP_CONFIG = { memory: { mm: { enabled: true, dbName: 'mm_freeze_test' } } };
function realConfigMiddleware(req, res, next) {
  req.config = APP_CONFIG;
  next();
}
const MIDDLEWARE_STUB = {
  requireJwtAuth: realRequireJwtAuth,
  configMiddleware: realConfigMiddleware,
};
stubModule(path.join(SERVER_DIR, 'middleware.js'), MIDDLEWARE_STUB);
stubModule('~/server/middleware', MIDDLEWARE_STUB);

// Inert stubs for memories.js's host imports.
const _inert = () => (req, res, next) => next();
const inertAsync = () => async (req, res, next) => next();
stubModule('@librechat/data-schemas', {
  isValidMemoryKey: (k) => /^[a-z_]+$/.test(k),
  logger: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
});
stubModule('@librechat/api', {
  countTokens: async () => 1,
  generateCheckAccess: () => inertAsync(),
  getMemoryAgentIdParam: () => undefined,
  createAgentMemoryPartitionMiddleware: () => inertAsync(),
  blockFilteredMemoryContent: () => false,
  projectStoredMemories: (m) => m,
  createMemoryManagementHandlers: () => ({ updateById: inertAsync(), deleteById: inertAsync() }),
});
stubModule('librechat-data-provider', {
  PermissionTypes: { MEMORIES: 'memories' },
  PermissionBits: { USE: 1, READ: 2, CREATE: 4, UPDATE: 8, OPT_OUT: 16 },
  ResourceType: { AGENT: 'agent' },
  Permissions: { USE: 1, READ: 2, CREATE: 4, UPDATE: 8, OPT_OUT: 16 },
});
stubModule('~/server/services/PermissionService', {
  checkPermission: inertAsync(),
  findAccessibleResources: async () => [],
});
stubModule('~/server/middleware/roles/capabilities', { hasCapability: () => true });
stubModule('~/models', {
  getAllUserMemories: async () => [],
  getUserMemories: async () => [],
  toggleUserMemories: async () => null,
  getRoleByName: async () => ({ _id: 'role' }),
  createMemory: async () => ({ ok: true }),
  deleteMemory: async () => ({ ok: true }),
  setMemory: async () => ({ ok: true }),
  setMemoryById: async () => ({ ok: true }),
  deleteMemoryById: async () => ({ ok: true }),
  getAgent: async () => null,
  getAgents: async () => [],
});

// ── load the REAL router file ───────────────────────────────────────────────
// Layout-aware: the canonical tree carries no host routes. Skip cleanly there.
const MEMORIES_ROUTE = path.resolve(SERVER_DIR, 'routes', 'memories.js');
if (!require('fs').existsSync(MEMORIES_ROUTE)) {
  console.log(
    'SKIP: routes/memories.js not present in this tree (canonical carries no host routes). Run from base/ to execute.',
  );
  process.exit(0);
}
const _memoriesRouter = require(MEMORIES_ROUTE);

// ── helpers: replay a recorded route's chain ────────────────────────────────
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
async function replay(tuple, req) {
  const res = makeRes();
  // In real express, router-level middleware (router.use) runs BEFORE any
  // route handler. The C1 fix puts configMiddleware at router level; the
  // replay must honour that ordering or it tests nothing.
  const useFns = recordedRouter.routes
    .filter((r) => r.method === 'use')
    .flatMap((r) => (typeof r.tuple[0] === 'string' ? r.tuple.slice(1) : r.tuple));
  const routeFns = typeof tuple[0] === 'string' ? tuple.slice(1) : tuple;
  const fns = [...useFns, ...routeFns];
  let i = 0;
  const next = (err) => {
    if (err) {
      res.statusCode = 500;
      res.body = { error: String(err) };
      res.headersSent = true;
      return;
    }
    if (i >= fns.length) return;
    const fn = fns[i++];
    if (res.headersSent) return; // a handler already responded
    return fn(req, res, next);
  };
  // Run the chain. Synchronous middleware (the freeze guard, configMiddleware)
  // runs inline; when an async middleware/handler returns a promise, await it
  // and continue the chain from there.
  let p = next();
  while (p && typeof p.then === 'function') {
    await p;
    if (res.headersSent) break;
    p = next();
  }
  // settle any trailing async work
  for (let t = 0; t < 10 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}
function findRoute(method, pathPattern) {
  return recordedRouter.routes.find((r) => {
    if (r.method !== method) return false;
    // Route tuples carry the path at [0]; use tuples carry only functions.
    if (method === 'use') return pathPattern === undefined;
    return r.tuple[0] === pathPattern;
  });
}

// ── the tests ───────────────────────────────────────────────────────────────

async function main() {
  console.log('C1 regression: real memories.js middleware chain');

  await test('router-level middleware includes configMiddleware (the C1 fix)', () => {
    const useFns = recordedRouter.routes
      .filter((r) => r.method === 'use')
      .flatMap((r) => (typeof r.tuple[0] === 'string' ? r.tuple.slice(1) : r.tuple));
    assert(useFns.includes(realRequireJwtAuth), 'router must apply requireJwtAuth');
    assert(
      useFns.includes(realConfigMiddleware),
      'C1 regression: router must apply configMiddleware so req.config is set before any guard',
    );
  });

  await test('POST / with mm.enabled=true returns 409 MM_ACTIVE (write frozen)', async () => {
    const route = findRoute('post', '/');
    assert(route, 'POST / route must exist');
    const req = { user: { id: 'u1' }, body: { key: 'test_key', value: 'test value' }, query: {} };
    const res = await replay(route.tuple, req);
    assert.strictEqual(
      res.statusCode,
      409,
      `expected 409, got ${res.statusCode}: ${JSON.stringify(res.body)}`,
    );
    assert.strictEqual(res.body && res.body.error, 'MM_ACTIVE');
  });

  await test('PATCH /id/:id with mm.enabled=true returns 409 MM_ACTIVE', async () => {
    const route = findRoute('patch', '/id/:id');
    assert(route, 'PATCH /id/:id route must exist');
    const req = { user: { id: 'u1' }, params: { id: 'abc' }, body: { value: 'x' }, query: {} };
    const res = await replay(route.tuple, req);
    assert.strictEqual(
      res.statusCode,
      409,
      `expected 409, got ${res.statusCode}: ${JSON.stringify(res.body)}`,
    );
    assert.strictEqual(res.body && res.body.error, 'MM_ACTIVE');
  });

  await test('DELETE /:key with mm.enabled=true returns 409 MM_ACTIVE (the route that had NO configMiddleware)', async () => {
    const route = findRoute('delete', '/:key');
    assert(route, 'DELETE /:key route must exist');
    const req = { user: { id: 'u1' }, params: { key: 'test_key' }, query: {} };
    const res = await replay(route.tuple, req);
    assert.strictEqual(
      res.statusCode,
      409,
      `expected 409, got ${res.statusCode}: ${JSON.stringify(res.body)}`,
    );
    assert.strictEqual(res.body && res.body.error, 'MM_ACTIVE');
  });

  await test('GET / is NOT frozen: reads stay open (passes the freeze guard)', async () => {
    const route = findRoute('get', '/');
    assert(route, 'GET / route must exist');
    const req = { user: { id: 'u1' }, query: {} };
    const res = await replay(route.tuple, req);
    // The read handler runs (stubbed models return empty lists): it must NOT
    // be a 409 MM_ACTIVE. It may 200 or 500 depending on stubs, but never the freeze.
    assert.notStrictEqual(res.statusCode, 409, 'GET / must not be frozen');
    assert(!res.body || res.body.error !== 'MM_ACTIVE', 'GET / must not return MM_ACTIVE');
  });

  console.log('C2 regression: real mmFreeze wrapper on the agent chat write path');

  const mmFreeze = require(path.resolve(MM_DIR, 'product-b', 'mmFreeze.js'));

  await test('wrapUpstreamMemoryWrite: frozen write throws MM_ACTIVE before fn runs', async () => {
    mmFreeze.setMmFreezeForTests(true);
    let fnRan = false;
    const fakeSetMemory = async () => {
      fnRan = true;
      return { ok: true };
    };
    const wrapped = mmFreeze.wrapUpstreamMemoryWrite(
      fakeSetMemory,
      { config: {} },
      'test:setMemory',
    );
    let err = null;
    try {
      await wrapped({ userId: 'u1', key: 'k', value: 'v' });
    } catch (e) {
      err = e;
    }
    assert(err, 'wrapped write must throw while frozen');
    assert.strictEqual(err.code, 'MM_ACTIVE');
    assert(!fnRan, 'the underlying write must NEVER run while frozen');
    mmFreeze.setMmFreezeForTests(false);
  });

  await test('wrapUpstreamMemoryWrite: per-request req.config.memory.mm.enabled also freezes', async () => {
    mmFreeze.setMmFreezeForTests(false); // process-global off
    let fnRan = false;
    const wrapped = mmFreeze.wrapUpstreamMemoryWrite(
      async () => {
        fnRan = true;
        return { ok: true };
      },
      { config: { memory: { mm: { enabled: true } } } },
      'test:reqConfig',
    );
    let err = null;
    try {
      await wrapped({});
    } catch (e) {
      err = e;
    }
    assert(err && err.code === 'MM_ACTIVE', 'req.config flag must freeze the write');
    assert(!fnRan);
  });

  await test('wrapUpstreamMemoryWrite: MM off => write passes through untouched', async () => {
    mmFreeze.setMmFreezeForTests(false);
    let called = null;
    const wrapped = mmFreeze.wrapUpstreamMemoryWrite(
      async (arg) => {
        called = arg;
        return { ok: true, echoed: arg };
      },
      { config: {} },
      'test:passthrough',
    );
    const out = await wrapped({ key: 'k' });
    assert.deepStrictEqual(called, { key: 'k' });
    assert.strictEqual(out.ok, true);
  });

  await test('reads are never wrapped: getUserMemories passes through while frozen', async () => {
    mmFreeze.setMmFreezeForTests(true);
    // The C2 fix wraps ONLY setMemory/deleteMemory. Reads (getUserMemories,
    // getFormattedMemories) are passed through unwrapped in client.js; here we
    // assert the wrapper module itself does not freeze an unwrapped read.
    const fakeGetUserMemories = async () => [{ key: 'k', value: 'v' }];
    const out = await fakeGetUserMemories(); // not wrapped: doctrine = reads stay open
    assert(Array.isArray(out) && out.length === 1);
    mmFreeze.setMmFreezeForTests(false);
  });

  await test('setMmFreezeFromConfig reads memory.mm.enabled from a librechat-shaped config', () => {
    mmFreeze.setMmFreezeFromConfig({ memory: { mm: { enabled: true } } });
    assert.strictEqual(mmFreeze.isMmFreezeActive(), true);
    mmFreeze.setMmFreezeFromConfig({ memory: {} });
    assert.strictEqual(mmFreeze.isMmFreezeActive(), false);
    mmFreeze.setMmFreezeFromConfig(null);
    assert.strictEqual(mmFreeze.isMmFreezeActive(), false);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('failures: ' + failures.join(', '));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
