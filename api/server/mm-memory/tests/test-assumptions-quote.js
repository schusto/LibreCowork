#!/usr/bin/env node
'use strict';
// test-assumptions-quote.js — MM-43 / card BE-5: the quote rides the
// list_assumptions payload.
//
// Freeze-regression pattern (same as test-refile-routes.js): the REAL
// routes/mm-memory.js file is loaded with stubbed express + middleware, the
// registered POST /assumptions handler is invoked with the full recorded
// middleware tuple (authed = [requireJwtAuth, configMiddleware]), and the
// assertions run against the isolated database mm_b43_eval, dropped in the
// teardown test with the database list printed before/after.
//
// Choice under test (documented on the card): `quote` is OMITTED when the
// ledger row does not carry one, never null. That matches the module's
// existing convention for optional fields (see the `...(r.quote ? ...)`
// guards in the page projection and the MMRow client type): absent means
// "never observed", never fabricated.
//
// DATA SAFETY (binding): isolated db mm_b43_eval only. Synthetic data only
// (contract §3.3): no personal content anywhere.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-assumptions-quote.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b43_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b43_eval/;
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
// REAL auth behaviour: unauthenticated -> 401. The route tuple keeps the
// middleware in order, so the replay exercises the real chain.
function realRequireJwtAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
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

// ── fixtures (synthetic, contract-shaped) ───────────────────────────────────

function assumptionRow(over) {
  return Object.assign(
    {
      id: 'aaaaaa0000a1',
      conv: 'conv-2026-0001',
      date: '2026-12-02',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        subject: 'Example Person',
      },
      lesson: 'Example Person prefers morning standups.',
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

// ── minimal req/res + full-chain replay ─────────────────────────────────────

const config = { memory: { mm: { enabled: true, dbName: DB_NAME } } };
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
// Replay the recorded middleware tuple in order (authed = [requireJwtAuth,
// configMiddleware], then the handler). user: undefined simulates no session.
async function callAssumptions(body, user) {
  const route = handlers['/assumptions'];
  ok(route, 'POST /assumptions handler is registered');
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
  // The chain ends in the async route handler: settle it before asserting.
  for (let t = 0; t < 200 && !res.headersSent; t++) {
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
  // Clean slate FIRST: a db left behind by an aborted earlier run must not
  // pollute the before/after comparison (its presence is not this run's doing).
  await db.dropDatabase();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  // Row WITH a quote; row WITHOUT a quote; recurrence row (same statement,
  // second conversation) also carrying the quote.
  const QUOTE = 'Yes, I said the standup should stay at 09:15 sharp.';
  await s.appendRow('user-a', assumptionRow({ id: 'aaaaaa0000a1', quote: QUOTE }));
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'aaaaaa0000a2',
      lesson: 'Example Person owns a blue bicycle.',
      conv: 'conv-2026-0002',
      // MM-141: its own subject so the unquoted-row omission test stays a
      // single-row group (subject grouping would otherwise fold it into the
      // standups group, whose first carrier carries a quote).
      entity: {
        name: 'example-person-bicycle',
        type: 'person',
        slug: 'example-person-bicycle',
        scope: 'person',
        subject: 'Example Person Bicycle',
      },
    }),
  );
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'aaaaaa0000a3',
      lesson: 'Example Person prefers morning standups.',
      conv: 'conv-2026-0003',
      quote: QUOTE,
    }),
  );
});

// ── the quote on the assumptions payload ────────────────────────────────────

test('ledger row WITH a quote: the assumptions payload carries it verbatim', async () => {
  const res = await callAssumptions({}, { id: 'user-a' });
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const quoted = res.body.assumptions.find(
    (a) => a.text === 'Example Person prefers morning standups.',
  );
  ok(quoted, 'the quoted assumption is present');
  eq(quoted.quote, 'Yes, I said the standup should stay at 09:15 sharp.', 'quote carried verbatim');
});

test('ledger row WITHOUT a quote: field omitted cleanly (absent, never null, never fabricated)', async () => {
  const res = await callAssumptions({}, { id: 'user-a' });
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const bare = res.body.assumptions.find((a) =>
    (a.ids || [a.id]).includes('aaaaaa0000a2'),
  );
  ok(bare, 'the unquoted assumption is present');
  ok(!('quote' in bare), `quote omitted entirely, not null: ${JSON.stringify(bare)}`);
});

test('payload shape otherwise unchanged: existing fields intact, recurrence grouping intact', async () => {
  const res = await callAssumptions({}, { id: 'user-a' });
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}`);
  // MM-141: two subject groups (standups recurrence folded into one; the
  // bicycle row on its own subject).
  eq(res.body.total, 2, 'two subject groups (recurrence folded by subject)');
  const entry = res.body.assumptions.find(
    (a) => (a.ids || [a.id]).includes('aaaaaa0000a1'),
  );
  for (const field of [
    'id',
    'ids',
    'text',
    'slug',
    'subject',
    'scope',
    'date',
    'conv',
    'seen_in',
    'sources',
    'ready_to_promote',
    'reason',
    'lifecycle',
  ]) {
    ok(field in entry, `field ${field} still present`);
  }
  eq(entry.lifecycle, 'assumption', 'lifecycle unchanged');
  eq(entry.sources, 2, 'recurrence still counted');
  eq(entry.seen_in, ['conv-2026-0001', 'conv-2026-0003'], 'seen_in unchanged');
  eq(entry.ids, ['aaaaaa0000a1', 'aaaaaa0000a3'], 'both recurrence row ids carried');
});

test('unauthenticated request is rejected 401 by the real middleware chain', async () => {
  const res = await callAssumptions({}, undefined);
  eq(res.statusCode, 401, 'no session -> 401');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b43_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b43_eval is gone');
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
