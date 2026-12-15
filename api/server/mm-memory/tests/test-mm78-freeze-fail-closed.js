#!/usr/bin/env node
'use strict';
// test-mm78-freeze-fail-closed.js — MM-78: the memories-route freeze guard
// must fail CLOSED. Before the fix, mmFreezeGuard read only req.config.memory.mm
// and ignored the process-global freeze flag (mmFreeze.js), so a request whose
// config was missing/empty was ALLOWED upstream writes while MM was frozen —
// the route guard and the agent-chat wrapper (same mmFreeze module) could
// disagree. Required cases:
//   (i)  req.config undefined BUT process freeze flag set => 409 MM_ACTIVE (the RED)
//   (ii) req.config says mm enabled, process flag NOT set => 409 MM_ACTIVE (existing behavior)
//   (iii) neither source says frozen => write passes the guard (no 409)
//
// No Mongo required: pure middleware unit test with a stub req/res, following
// the harness style of tests/test-freeze-routes.js.
//
// Usage: node api/server/mm-memory/tests/test-mm78-freeze-fail-closed.js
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

// ── module stubs for the real router file's unresolvable imports ───────────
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

// ── fake express Router that RECORDS the middleware chain ──────────────────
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
      routes.push({ method: 'use', tuple: a });
    },
  };
  return router;
}
const recordedRouter = makeRouterRecorder();
function fakeExpress() {
  const app = { use: () => app };
  app.Router = () => recordedRouter;
  app.json = () => (req, res, next) => next();
  return app;
}
stubModule('express', fakeExpress());

// Inert middleware: the freeze assertions fire before any of them matter.
const inert = (req, res, next) => next();
const inertAsync = () => async (req, res, next) => next();

// configMiddleware stub: leaves req.config as the test set it (may be undefined).
function configMiddlewareStub(req, res, next) {
  next();
}
const MIDDLEWARE_STUB = { requireJwtAuth: inert, configMiddleware: configMiddlewareStub };
stubModule(path.join(SERVER_DIR, 'middleware.js'), MIDDLEWARE_STUB);
stubModule('~/server/middleware', MIDDLEWARE_STUB);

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
const MEMORIES_ROUTE = path.resolve(SERVER_DIR, 'routes', 'memories.js');
if (!require('fs').existsSync(MEMORIES_ROUTE)) {
  console.log(
    'SKIP: routes/memories.js not present in this tree (canonical carries no host routes).',
  );
  process.exit(0);
}
require(MEMORIES_ROUTE); // presence check only: loading the route module is the assertion
const mmFreeze = require(path.resolve(MM_DIR, 'product-b', 'mmFreeze.js'));

// ── helpers ─────────────────────────────────────────────────────────────────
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
function findRoute(method, pathPattern) {
  return recordedRouter.routes.find((r) => r.method === method && r.tuple[0] === pathPattern);
}
// Run ONLY the router-level use-middleware + the route tuple's own functions,
// stopping as soon as a response is sent. Enough to prove guard behaviour
// without executing the full handler chain.
async function runChain(tuple, req) {
  const res = makeRes();
  const useFns = recordedRouter.routes
    .filter((r) => r.method === 'use')
    .flatMap((r) => (typeof r.tuple[0] === 'string' ? r.tuple.slice(1) : r.tuple));
  const routeFns = typeof tuple[0] === 'string' ? tuple.slice(1) : tuple;
  // Flatten: some route tuples embed middleware arrays (e.g. [payloadLimit, guard, ...middlewares]).
  const flat = (arr) => arr.flatMap((x) => (Array.isArray(x) ? flat(x) : [x]));
  const fns = [...flat(useFns), ...flat(routeFns)];
  let i = 0;
  const next = (err) => {
    if (err) {
      res.statusCode = 500;
      res.body = { error: String(err) };
      res.headersSent = true;
      return;
    }
    if (i >= fns.length || res.headersSent) return;
    const fn = fns[i++];
    return fn(req, res, next);
  };
  let p = next();
  while (p && typeof p.then === 'function') {
    await p;
    if (res.headersSent) break;
    p = next();
  }
  for (let t = 0; t < 10 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}

async function main() {
  console.log('MM-78: memories-route freeze guard must fail CLOSED (check both sources)');

  const route = findRoute('post', '/');
  assert(route, 'POST / route must exist');

  await test('(i) req.config undefined BUT process freeze flag set => 409 MM_ACTIVE', async () => {
    mmFreeze.setMmFreezeForTests(true);
    try {
      const req = { user: { id: 'u1' }, body: { key: 'test_key', value: 'v' }, query: {} }; // no config at all
      const res = await runChain(route.tuple, req);
      assert.strictEqual(
        res.statusCode,
        409,
        `expected 409 MM_ACTIVE when process freeze is set and req.config is missing, got ${res.statusCode}: ${JSON.stringify(res.body)}`,
      );
      assert.strictEqual(res.body && res.body.error, 'MM_ACTIVE');
    } finally {
      mmFreeze.setMmFreezeForTests(false);
    }
  });

  await test('(ii) req.config mm enabled, process flag NOT set => 409 MM_ACTIVE', async () => {
    mmFreeze.setMmFreezeForTests(false);
    const req = {
      user: { id: 'u1' },
      body: { key: 'test_key', value: 'v' },
      query: {},
      config: { memory: { mm: { enabled: true } } },
    };
    const res = await runChain(route.tuple, req);
    assert.strictEqual(
      res.statusCode,
      409,
      `expected 409, got ${res.statusCode}: ${JSON.stringify(res.body)}`,
    );
    assert.strictEqual(res.body && res.body.error, 'MM_ACTIVE');
  });

  await test('(iii) neither source frozen => write passes the guard (no 409)', async () => {
    mmFreeze.setMmFreezeForTests(false);
    const req = {
      user: { id: 'u1' },
      body: { key: 'test_key', value: 'v' },
      query: {},
      config: {},
    };
    const res = await runChain(route.tuple, req);
    assert.notStrictEqual(
      res.statusCode,
      409,
      `guard must pass through when MM is off, got 409: ${JSON.stringify(res.body)}`,
    );
    assert(!res.body || res.body.error !== 'MM_ACTIVE');
  });

  await test('(iv) DELETE /:key with req.config undefined + process freeze set => 409 MM_ACTIVE', async () => {
    const delRoute = findRoute('delete', '/:key');
    assert(delRoute, 'DELETE /:key route must exist');
    mmFreeze.setMmFreezeForTests(true);
    try {
      const req = { user: { id: 'u1' }, params: { key: 'test_key' }, query: {} }; // no config
      const res = await runChain(delRoute.tuple, req);
      assert.strictEqual(
        res.statusCode,
        409,
        `expected 409, got ${res.statusCode}: ${JSON.stringify(res.body)}`,
      );
      assert.strictEqual(res.body && res.body.error, 'MM_ACTIVE');
    } finally {
      mmFreeze.setMmFreezeForTests(false);
    }
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) {
    console.log('Failures:\n  ' + failures.join('\n  '));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('SUITE ERROR:', e);
  process.exit(1);
});
