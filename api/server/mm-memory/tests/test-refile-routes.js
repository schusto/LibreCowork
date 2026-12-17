#!/usr/bin/env node
'use strict';
// test-refile-routes.js — MM-42 / card BE-4: refile over the resolve surface.
//
// Freeze-regression pattern (same as test-browse-routes.js): the REAL
// routes/mm-memory.js file is loaded with stubbed express + middleware, the
// registered POST /resolve handler is invoked with the full recorded
// middleware tuple (authed = [requireJwtAuth, configMiddleware]), and the
// assertions run against the isolated database mm_b42_eval, dropped in the
// teardown test with the database list printed before/after.
//
// Choice under test (documented on the card): refile EXTENDS POST /resolve
// (decision: confirm|reject|correct|refile) instead of a dedicated route.
// It is the smaller diff and it matches the contract: LifecycleAction
// already enumerates "refile" with title required, and resolve_assumption
// is the single decision surface.
//
// DATA SAFETY (binding): isolated db mm_b42_eval only. Synthetic data only
// (contract §3.3): no personal content anywhere.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-refile-routes.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const lifecycle = require(path.join(MM_DIR, 'core', 'lifecycle.js'));

const DB_NAME = 'mm_b42_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b42_eval/;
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

function page(over) {
  return Object.assign(
    {
      slug: 'example-person',
      name: 'Example Person',
      scope: 'person',
      status: 'active',
      lifecycle: 'assumption',
      facts: [
        { text: 'Example Person prefers morning standups.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Example Person', scope: 'person', links: [] },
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
  await s.appendRow('user-a', assumptionRow());
  await s.upsertPage('user-a', page());

  // MM-77: the host (LibreChat-shaped) conversation the confirm quote is
  // verified against. The route builds the resolve tools WITHOUT a
  // conversation-db factory, so the quote can never verify here: the
  // confirm below must therefore stay on the two-source rule, not attest.
  const now = new Date();
  await db.collection('conversations').insertOne({
    _id: 'c-b2',
    conversationId: 'conv-2026-0003',
    title: 'Synthetic bicycle chat',
    user: 'user-a',
    isArchived: false,
    updatedAt: now,
  });
  await db.collection('messages').insertOne({
    conversationId: 'conv-2026-0003',
    sender: 'user',
    isCreatedByUser: true,
    createdAt: now,
    text: 'Yes, the blue bicycle is mine.',
  });
});

// ── the refile surface ──────────────────────────────────────────────────────

test('refile via the real route: same ledger effect as calling doRefile directly', async () => {
  const res = await callResolve(
    { id: 'aaaaaa0000a1', decision: 'refile', title: 'Example Club' },
    { id: 'user-a' },
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.refiled, 'aaaaaa0000a1', 'decision names the refiled row');
  eq(res.body.outcome.to, 'Example Club', 'decision names the target subject');

  // The store state must equal what core/lifecycle.js produces directly.
  const rows = await s.listRows('user-a', {});
  const direct = lifecycle.applyAction(
    { id: 'aaaaaa0000a1', action: 'refile', title: 'Example Club', attestation: { type: 'user' } },
    { rows: [assumptionRow()] },
  );
  const directNew = direct.rows.find((r) => r.id !== 'aaaaaa0000a1');
  ok(directNew, 'core produces a moved row');

  const storedOld = rows.find((r) => r.id === 'aaaaaa0000a1');
  ok(storedOld, 'old row still stored (append-only ledger)');
  eq(storedOld.lifecycle, 'tombstone', 'old row tombstoned');
  ok(
    String(storedOld.reason || '').startsWith('moved to:'),
    `relocation marker on reason: ${storedOld.reason}`,
  );
  ok(storedOld.invalid_at, 'invalid_at stamped on the tombstone');

  const storedNew = rows.find((r) => r.id === directNew.id);
  ok(storedNew, `moved row persisted under the core-derived id ${directNew.id}`);
  eq(storedNew.entity.subject, 'Example Club', 'subject moved');
  eq(storedNew.lesson, directNew.lesson, 'statement unchanged by a move');
  eq(storedNew.lifecycle, 'assumption', 'a move revives the fact, it does not kill it');
  ok(!storedNew.invalid_at && !storedNew.reason, 'moved row carries no tombstone fields');

  // A relocation tombstone keeps no eternal veto (the refile guarantee).
  const gate = lifecycle.tombstoneNeverResurrects([storedOld], storedNew.lesson);
  eq(gate.blocked, false, 'relocation is not a refutation: no veto');
});

test('refile republishes the page projection (MM-41 updated stamp present)', async () => {
  const p = await s.getPage('user-a', { slug: 'example-person' });
  ok(p, 'page still present');
  const live = (p.facts || []).filter((f) => f.lifecycle !== 'tombstone');
  ok(live.length >= 1, 'live fact survives the move');
  // The republish mirrors the ledger; the moved row now carries the target subject.
  ok(p.updated, 'republish stamped `updated` (MM-41 discipline)');
});

test('unauthenticated refile is rejected 401 by the real middleware chain', async () => {
  const res = await callResolve(
    { id: 'aaaaaa0000a1', decision: 'refile', title: 'Example Club' },
    undefined,
  );
  eq(res.statusCode, 401, 'no session -> 401, same as sibling actions');
});

test('refile without title is rejected 400 (title is required, like new_text for correct)', async () => {
  const res = await callResolve({ id: 'aaaaaa0000a1', decision: 'refile' }, { id: 'user-a' });
  eq(res.statusCode, 400, 'missing title -> 400');
  ok(/title/i.test(res.body.error || ''), `error names the missing field: ${res.body.error}`);
});

test('unknown/invalid decision still rejected 400 (sibling discipline unchanged)', async () => {
  const res = await callResolve({ id: 'aaaaaa0000a1', decision: 'explode' }, { id: 'user-a' });
  eq(res.statusCode, 400, 'unknown decision -> 400');
  const missingId = await callResolve(
    { decision: 'refile', title: 'Example Club' },
    { id: 'user-a' },
  );
  eq(missingId.statusCode, 400, 'missing id -> 400');
});

test('foreign row: user-b refile of user-a row is 404 not found (userId scoping)', async () => {
  const res = await callResolve(
    { id: 'aaaaaa0000a1', decision: 'refile', title: 'Example Club' },
    { id: 'user-b' },
  );
  eq(res.statusCode, 404, 'foreign id refused with the sibling not-found code');
});

test('sibling actions unchanged: confirm still works through the same route', async () => {
  // MM-77: the route builds the resolve tools without a conversation-db
  // factory, so a supplied quote can never verify there: promotion rides the
  // two-source rule (a recurrence sibling in a second conversation), not
  // attestation. An unverifiable quote must not block a legitimate
  // recurrence promotion.
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'aaaaaa0000b2',
      lesson: 'Example Person owns a blue bicycle.',
      conv: 'conv-2026-0003',
    }),
  );
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'aaaaaa0000b3',
      lesson: 'Example Person owns a blue bicycle.',
      conv: 'conv-2026-0004',
    }),
  );
  const res = await callResolve(
    { id: 'aaaaaa0000b2', decision: 'confirm', quote: 'Yes, the blue bicycle is mine.' },
    { id: 'user-a' },
  );
  eq(res.statusCode, 200, `confirm still 200: ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.promoted, true, 'two-source confirm promotes');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b42_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b42_eval is gone');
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
