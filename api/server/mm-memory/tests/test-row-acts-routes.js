#!/usr/bin/env node
'use strict';
// test-row-acts-routes.js — MM-54 / card BE-5: per-row actions over the
// resolve surface, plus the new "move" decision (refile + slug relocation).
//
// Harness pattern: same as test-refile-routes.js — the REAL
// routes/mm-memory.js file is loaded with stubbed express + middleware, the
// registered POST /resolve handler is invoked with the full recorded
// middleware tuple, and the assertions run against the isolated database
// mm_b54_eval, dropped in the teardown with the database list printed
// before/after.
//
// Doctrine under test (binding, MM-54): per-row actions (reject/correct/
// refile/move) touch EXACTLY the targeted row; recurrence siblings stay
// untouched. Card-level fan-out exists only for confirm of IDENTICAL
// statements (two-source rule). move additionally relocates the moved
// clone's page identity: entity.slug = slugify(title), both pages
// republished when the slug changed.
//
// DATA SAFETY (binding): isolated db mm_b54_eval only. Synthetic data only
// (contract §3.3): no personal content anywhere.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-row-acts-routes.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const _lifecycle = require(path.join(MM_DIR, 'core', 'lifecycle.js'));

const DB_NAME = 'mm_b54_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b54_eval/;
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

// ── fixtures (synthetic, contract-shaped, neutral names only) ───────────────

function lessonRow(over) {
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
// Minimal GET /page replay (same tuple pattern; query carries the slug).
async function callPage(slug, user) {
  const route = handlers['/page'];
  ok(route, 'GET /page handler is registered');
  const res = makeRes();
  const req = { config: null, user, body: {}, query: { slug } };
  let i = 0;
  const fns = route.fns;
  const step = () => {
    if (res.headersSent || i >= fns.length) return;
    const r = fns[i++](req, res, step);
    if (r && typeof r.then === 'function') return r.then(step);
    return step();
  };
  await step();
  for (let t = 0; t < 200 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s;
let dbsBefore = [];

test('setup: connect, drop db, print db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  // Clean slate FIRST: a db left behind by an aborted earlier run must not
  // pollute the before/after comparison (its presence is not this run's doing).
  await db.dropDatabase();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  // U1: confirmed row R1 (alpha lesson, attested) + identical-lesson sibling
  // R2 in another conversation. U2: unrelated row R3.
  await s.appendRow(
    'user-u1',
    lessonRow({
      id: 'aaaaaa00000a1',
      lesson: 'alpha lesson',
      entity: {
        name: 'widget-page',
        type: 'person',
        slug: 'alpha-page',
        scope: 'person',
        subject: 'widget',
      },
    }),
  );
  await s.appendRow(
    'user-u1',
    lessonRow({
      id: 'aaaaaa00000a2',
      lesson: 'alpha lesson',
      conv: 'conv-2026-0002',
      entity: {
        name: 'widget-page',
        type: 'person',
        slug: 'alpha-page',
        scope: 'person',
        subject: 'widget',
      },
    }),
  );
  await s.appendRow(
    'user-u2',
    lessonRow({
      id: 'aaaaaa00000a3',
      lesson: 'beta lesson',
      entity: {
        name: 'gadget',
        type: 'person',
        slug: 'beta-page',
        scope: 'person',
        subject: 'gadget',
      },
    }),
  );
});

// ── move: per-row refile + slug relocation ──────────────────────────────────

let cloneId = null;

test('move: R1 -> "Beta Page" tombstones R1, clone lands on beta-page confirmed, sibling R2 untouched, both pages republish', async () => {
  const res = await callResolve(
    { id: 'aaaaaa00000a1', decision: 'move', title: 'Beta Page' },
    { id: 'user-u1' },
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.refiled, 'aaaaaa00000a1', 'outcome names the refiled (source) row');
  eq(res.body.outcome.moved_to, 'beta-page', 'outcome.moved_to names the target slug');

  const rowsU1 = await s.listRows('user-u1', {});
  const old = rowsU1.find((r) => r.id === 'aaaaaa00000a1');
  ok(old, 'source row still stored (append-only ledger)');
  eq(old.lifecycle, 'tombstone', 'source row tombstoned');
  ok(
    String(old.reason || '').startsWith('moved to:'),
    `relocation marker on reason: ${old.reason}`,
  );
  ok(old.invalid_at, 'invalid_at stamped on the tombstone');

  const clone = rowsU1.find(
    (r) =>
      r.id !== 'aaaaaa00000a1' &&
      r.lesson === 'alpha lesson' &&
      r.lifecycle !== 'tombstone' &&
      r.id !== 'aaaaaa00000a2',
  );
  ok(clone, 'a moved clone exists');
  cloneId = clone.id;
  eq(clone.entity.slug, 'beta-page', 'clone re-slugged to the target page');
  eq(clone.entity.subject, 'Beta Page', 'clone subject is the target title');
  eq(
    clone.lifecycle,
    'confirmed',
    'attestation carried over: the move revives a confirmed fact as confirmed',
  );
  eq(clone.attested, true, 'attestation flag carried');

  // Doctrine: the recurrence sibling with the IDENTICAL lesson is untouched.
  const sib = rowsU1.find((r) => r.id === 'aaaaaa00000a2');
  ok(sib, 'sibling row still stored');
  eq(sib.lifecycle, 'confirmed', 'sibling untouched: still confirmed');
  eq(sib.entity.slug, 'alpha-page', 'sibling untouched: still on the source slug');

  // Page projections: the source page no longer lists the fact as live;
  // the target page lists it.
  const srcPage = await callPage('alpha-page', { id: 'user-u1' });
  eq(srcPage.statusCode, 200, `source page fetch 200: ${JSON.stringify(srcPage.body)}`);
  // Doctrine check: after the move, the ONLY live alpha row on the source
  // slug is the untouched sibling R2 (the moved clone left the slug; R1 is
  // tombstoned). The page projection dedupes facts by statement, so the fact
  // text can still appear live while R2 lives there; the row-level check is
  // the load-bearing one.
  const srcLiveAlphaRows = (srcPage.body.rows || []).filter(
    (r) => r.kind === undefined && r.lesson === 'alpha lesson' && r.lifecycle !== 'tombstone',
  );
  eq(
    srcLiveAlphaRows.map((r) => r.id),
    ['aaaaaa00000a2'],
    'source page keeps only the untouched sibling as a live alpha row',
  );
  const tgtPage = await callPage('beta-page', { id: 'user-u1' });
  eq(tgtPage.statusCode, 200, `target page fetch 200: ${JSON.stringify(tgtPage.body)}`);
  const tgtLive = (tgtPage.body.page.facts || []).filter((f) => f.lifecycle !== 'tombstone');
  ok(
    tgtLive.some((f) => f.text === 'alpha lesson'),
    'target page lists the moved fact',
  );

  // U2 untouched.
  const rowsU2 = await s.listRows('user-u2', {});
  eq(rowsU2.length, 1, 'U2 ledger untouched by U1 move');
  eq(rowsU2[0].lifecycle, 'confirmed', 'U2 row untouched');
});

// ── reject: exactly one row ─────────────────────────────────────────────────

test('reject targets exactly one row: R2 tombstoned with fact_reject audit; clone and U2 row untouched', async () => {
  const res = await callResolve(
    { id: 'aaaaaa00000a2', decision: 'reject', reason: 'wrong' },
    { id: 'user-u1' },
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.tombstoned, 'aaaaaa00000a2', 'decision names the tombstoned row');

  const rowsU1 = await s.listRows('user-u1', {});
  const r2 = rowsU1.find((r) => r.id === 'aaaaaa00000a2');
  eq(r2.lifecycle, 'tombstone', 'R2 tombstoned');
  eq(r2.reason, 'wrong', 'reject reason kept on the tombstone');
  const audit = rowsU1.find((r) => r.kind === 'fact_reject' && r.fact_id === 'aaaaaa00000a2');
  ok(audit, 'fact_reject audit row appended for R2');

  const clone = rowsU1.find((r) => r.id === cloneId);
  ok(clone, 'clone still stored');
  eq(clone.lifecycle, 'confirmed', 'the moved clone is untouched by the sibling reject');

  const rowsU2 = await s.listRows('user-u2', {});
  eq(rowsU2[0].lifecycle, 'confirmed', "U2's row untouched by U1's reject");
});

// ── correct (=supersede wording): attested fresh row ────────────────────────

test('correct (=supersede wording) lands the newer wording: old row tombstoned, fresh row per attestation discipline', async () => {
  ok(cloneId, 'clone id known from the move test');
  const res = await callResolve(
    { id: cloneId, decision: 'correct', new_text: 'alpha lesson v2' },
    { id: 'user-u1' },
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.corrected, cloneId, 'decision names the corrected row');
  ok(res.body.outcome.new_row_id, 'outcome.new_row_id present');
  // resolveAssumption sets attestation.type=attested for correct
  // unconditionally, so the fresh row must land confirmed + attested.

  const rowsU1 = await s.listRows('user-u1', {});
  const oldClone = rowsU1.find((r) => r.id === cloneId);
  eq(oldClone.lifecycle, 'tombstone', 'old clone tombstoned by the correction');
  const fresh = rowsU1.find((r) => r.id === res.body.outcome.new_row_id);
  ok(fresh, 'fresh row persisted under the reported id');
  eq(fresh.lesson, 'alpha lesson v2', 'fresh row carries the new wording');
  // Attestation discipline (contract §4.4): attestation.type=attested
  // requires a VERIFIED verbatim quote; without one the correction lands as
  // an assumption (provenance user), never falsely stamped attested.
  eq(
    fresh.lifecycle,
    'assumption',
    'unquoted correction lands assumption (attestation discipline)',
  );
  ok(fresh.attested !== true, 'no attested flag without a verified quote');
  // The fresh row inherits the source row's provenance (doCorrect clones the
  // row and only overwrites provenance when attested).
  ok(
    fresh.provenance && typeof fresh.provenance.type === 'string',
    'fresh row carries a provenance type',
  );
});

// ── MM-130: supersede over the resolve surface ───────────────────────────────

test('supersede: recorded as supersede (not correct): typed supersede edge lands, sibling R2 untouched, both pages patched', async () => {
  // Seed a distinct winner page for the supersede target.
  await s.upsertPage('user-u1', {
    slug: 'omega-page',
    name: 'omega',
    subject: 'omega',
    scope: 'person',
    facts: [],
    sources: 0,
    fact_count: 0,
    front_matter: {},
  });
  const rowsBefore = await s.listRows('user-u1', {});
  const res = await callResolve(
    {
      id: 'aaaaaa00000a1',
      decision: 'supersede',
      new_text: 'alpha lesson v2',
      target_slug: 'omega-page',
    },
    { id: 'user-u1' },
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.superseded, 'alpha-page', 'outcome names the superseded (loser) page slug');
  eq(res.body.outcome.by, 'omega-page', 'outcome names the winner page slug');

  const rowsU1 = await s.listRows('user-u1', {});
  // The typed supersede ledger edge is the record: kind=supersede, never correct.
  const edge = rowsU1.find((r) => r.kind === 'supersede');
  ok(edge, 'a kind=supersede ledger edge is recorded');
  eq(edge.old, 'alpha-page', 'edge names the loser slug');
  eq(edge.new, 'omega-page', 'edge names the winner slug');
  // No correction machinery ran for THIS decision: the only rows appended by
  // the supersede call are the typed edge itself (no link_invalidate, no
  // replaced row). Earlier tests in this suite left their own rows behind;
  // the before/after delta is this decision's exact ledger footprint.
  const beforeIds = new Set(rowsBefore.map((r) => r.id));
  const newRows = rowsU1.filter((r) => !beforeIds.has(r.id));
  eq(
    newRows.length,
    1,
    `exactly one row appended by supersede, got ${newRows.length}: ${JSON.stringify(newRows.map((r) => r.kind || r.id))}`,
  );
  eq(newRows[0].kind, 'supersede', 'the appended row IS the typed supersede edge');
  // The supersede call did not touch the target row: its state is exactly
  // what it was before the call (append-only: the edge is the record).
  eq(
    rowsU1.find((r) => r.id === 'aaaaaa00000a1').lifecycle,
    rowsBefore.find((r) => r.id === 'aaaaaa00000a1').lifecycle,
    'the superseded row itself is never edited by the supersede call',
  );
  // Per-row: the identical-lesson sibling R2 is not part of the supersede
  // footprint (the delta assertion above already proves exactly one row was
  // appended; R2's own lifecycle belongs to earlier tests in this suite).
  const r2 = rowsU1.find((r) => r.id === 'aaaaaa00000a2');
  ok(r2, 'sibling R2 still stored');
  ok(
    !newRows.some((r) => r.id === 'aaaaaa00000a2'),
    'sibling R2 untouched by the supersede call (per-row)',
  );
  // The loser page gains lifecycle superseded + superseded_by; the winner
  // page survives with the supersedes link (supersedeKeepsBoth).
  const loser = await s.getPage('user-u1', { slug: 'alpha-page' });
  ok(loser, 'loser page survives (supersede keeps both pages)');
  eq(loser.lifecycle, 'superseded', 'loser page marked superseded');
  ok(
    (loser.see_also || []).some((l) => l.type === 'superseded_by' && l.to === 'omega-page'),
    'loser page carries the superseded_by link',
  );
  const winner = await s.getPage('user-u1', { slug: 'omega-page' });
  ok(winner, 'winner page survives');
  ok(
    (winner.see_also || []).some((l) => l.type === 'supersedes' && l.to === 'alpha-page'),
    'winner page carries the supersedes link',
  );
});

test('supersede without new_text is rejected 400 (new_text is required, contract §5.5)', async () => {
  const res = await callResolve({ id: 'aaaaaa00000a2', decision: 'supersede' }, { id: 'user-u1' });
  eq(res.statusCode, 400, 'missing new_text -> 400');
  ok(/new_text/i.test(res.body.error || ''), `error names the missing field: ${res.body.error}`);
});

// ── error mapping ───────────────────────────────────────────────────────────

test('foreign id: U1 rejecting U2 row is 404 not found (userId scoping)', async () => {
  const res = await callResolve({ id: 'aaaaaa00000a3', decision: 'reject' }, { id: 'user-u1' });
  eq(res.statusCode, 404, 'foreign id refused with the sibling not-found code');
});

test('move without title is rejected 400 (title is required, like refile)', async () => {
  const res = await callResolve({ id: 'aaaaaa00000a2', decision: 'move' }, { id: 'user-u1' });
  eq(res.statusCode, 400, 'missing title -> 400');
  ok(/title/i.test(res.body.error || ''), `error names the missing field: ${res.body.error}`);
});

// ── confirm fan-out survives the change ─────────────────────────────────────

test('confirm fan-out for identical statements still works: two assumption rows promote together', async () => {
  await s.appendRow(
    'user-u1',
    lessonRow({
      id: 'aaaaaa00000b1',
      lesson: 'gamma lesson',
      conv: 'conv-2026-0011',
      entity: {
        name: 'widget',
        type: 'person',
        slug: 'gamma-page',
        scope: 'person',
        subject: 'widget',
      },
      lifecycle: 'assumption',
      provenance: { type: 'inferred' },
    }),
  );
  await s.appendRow(
    'user-u1',
    lessonRow({
      id: 'aaaaaa00000b2',
      lesson: 'gamma lesson',
      conv: 'conv-2026-0012',
      entity: {
        name: 'widget',
        type: 'person',
        slug: 'gamma-page',
        scope: 'person',
        subject: 'widget',
      },
      lifecycle: 'assumption',
      provenance: { type: 'inferred' },
    }),
  );
  const res = await callResolve({ id: 'aaaaaa00000b1', decision: 'confirm' }, { id: 'user-u1' });
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.outcome.promoted, true, 'two-source rule promotes');
  ok(
    Array.isArray(res.body.outcome.promoted_ids) && res.body.outcome.promoted_ids.length === 2,
    `promoted_ids has both rows: ${JSON.stringify(res.body.outcome.promoted_ids)}`,
  );
  const rowsU1 = await s.listRows('user-u1', {});
  eq(rowsU1.find((r) => r.id === 'aaaaaa00000b1').lifecycle, 'confirmed', 'row 1 promoted');
  eq(
    rowsU1.find((r) => r.id === 'aaaaaa00000b2').lifecycle,
    'confirmed',
    'identical-lesson sibling promoted',
  );
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b54_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b54_eval is gone');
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
