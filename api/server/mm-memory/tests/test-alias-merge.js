#!/usr/bin/env node
'use strict';
// test-alias-merge.js — acceptance tests for MM-67 (card BE-13): alias /
// subject-cluster merging (person-alias pattern, ported from
// mcp/memory/lib/person-alias.js).
//
// Surfaces under test:
//   A. core/alias.js          pure resolver: aliasRows/aliasVerdicts/aliasMap/
//                             canonicalOf. Determinism (same ledger -> same
//                             canonical, byte-identical), revoke-corrects-
//                             without-rewrite, cycle guard (A->B->A resolves
//                             without hanging; survivor = lexicographically
//                             smaller slug, like the reference aliasMap).
//   B. Contract: kind=alias / kind=alias_revoke validate at the store
//      boundary (store.checkLedgerRow + appendRow accept; a bad kind rejects).
//   C. product-b/alias-merge.js nightly sub-pass: same normalized subject +
//      low source count -> kind=alias row (older/weaker page = old, canonical
//      = new). Idempotent (run twice -> no double rows). Config-gated
//      (memory.mm.ingest.passes.aliasMerge, DEFAULT OFF): off = no rows.
//   D. Reader integration: republish projects see_also from the CANONICAL
//      slug's ledger rows; search on an alias slug surfaces the canonical
//      page; read_page carries page.aliasOf; routes
//      GET /pages/:slug/aliases + POST /pages/:slug/alias-revoke.
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b67_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-alias-merge.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const mcpServer = require(path.join(PRODUCT_B_DIR, 'mcp-server.js'));

const DB_NAME = 'mm_b67_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b67_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── modules under test (RED: alias.js / alias-merge.js do not exist yet) ──
const aliasMod = require(path.join(MM_DIR, 'core', 'alias.js'));
const aliasMerge = require(path.join(PRODUCT_B_DIR, 'alias-merge.js'));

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

// ── fixtures (synthetic, contract-shaped) ───────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      id: 'e67a00000067',
      conv: 'conv-2026-0067',
      date: '2026-12-20',
      entity: {
        name: 'Acme Agile Team',
        type: 'project',
        slug: 'acme-agile-team',
        scope: 'collaboration',
        subject: 'Acme agile team',
        keywords: ['planning'],
      },
      lesson: 'Acme agile team prefers short planning sessions.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

function page(over) {
  return Object.assign(
    {
      slug: 'acme-agile-team',
      name: 'Acme Agile Team',
      subject: 'Acme agile team',
      scope: 'collaboration',
      status: 'active',
      facts: [
        {
          text: 'Acme agile team prefers short planning sessions.',
          provenance: { type: 'inferred' },
        },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Acme Agile Team', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

const U1 = 'aaaaaaaaaaaaaaaa';
const U2 = 'bbbbbbbbbbbbbbbb';

// ── tiny test harness (same shape as the other suites) ──────────────────────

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

// The route module builds its OWN store lazily from req.config.memory.mm
// (connectionString || MM_MONGO_URI, dbName || 'mm_memory'). The test config
// points it at the isolated db; MM_MONGO_DRIVER_PATH supplies the driver.
// Same pattern as tests/test-link-layer.js.
const config = {
  memory: {
    mm: {
      enabled: true,
      dbName: DB_NAME,
      connectionString: URI,
      // The route's ensureReady also constructs the ingestion machinery; the
      // nightly is default-off so nothing extra runs, but keep it inert.
      ingest: { passes: { extraction: false } },
    },
  },
};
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

let client, db, s, tools;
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
  tools = mcpTools.createMcpTools({ store: s });
});

// ── B. CONTRACT: the new kinds validate at the store boundary ───────────────

test('contract: kind=alias and kind=alias_revoke validate; a bad kind rejects', () => {
  const aliasOk = {
    id: 'e67b00000001',
    kind: 'alias',
    date: '2026-12-20',
    old: 'acme-itil-team',
    new: 'acme-agile-team',
    why: 'same subject',
  };
  const revokeOk = {
    id: 'e67b00000002',
    kind: 'alias_revoke',
    date: '2026-12-21',
    old: 'acme-itil-team',
    new: 'acme-agile-team',
    why: 'wrong merge',
  };
  eq(s.checkLedgerRow(aliasOk), [], 'alias row passes checkLedgerRow');
  eq(s.checkLedgerRow(revokeOk), [], 'alias_revoke row passes checkLedgerRow');
  const badKind = {
    id: 'e67b00000003',
    kind: 'alias_maybe',
    date: '2026-12-20',
    old: 'x',
    new: 'y',
  };
  const errs = s.checkLedgerRow(badKind);
  ok(errs.length > 0, 'an unknown kind is rejected by the contract');
});

// ── A. RESOLVE: pure resolver ───────────────────────────────────────────────

test('resolve: determinism — same ledger, any input order -> byte-identical canonical map', () => {
  const rows = [
    {
      id: 'e67c00000001',
      kind: 'alias',
      date: '2026-12-20',
      old: 'acme-itil-team',
      new: 'acme-agile-team',
      why: 'same subject',
    },
    {
      id: 'e67c00000002',
      kind: 'alias',
      date: '2026-12-20',
      old: 'acme-ops-team',
      new: 'acme-agile-team',
      why: 'same subject',
    },
    {
      id: 'e67c00000003',
      kind: 'alias',
      date: '2026-12-21',
      old: 'acme-notes',
      new: 'acme-ops-team',
      why: 'same subject',
    },
  ];
  const m1 = JSON.stringify(aliasMod.aliasMap(rows));
  const m2 = JSON.stringify(aliasMod.aliasMap(rows.slice().reverse()));
  eq(m1, m2, 'byte-identical map regardless of input order');
  const m = aliasMod.aliasMap(rows);
  eq(m.get('acme-itil-team'), 'acme-agile-team', 'direct alias resolves');
  eq(
    m.get('acme-notes'),
    'acme-agile-team',
    'chain resolves through two hops to the same survivor',
  );
  eq(
    aliasMod.canonicalOf(rows, 'acme-agile-team'),
    'acme-agile-team',
    'canonical slug maps to itself',
  );
  eq(
    aliasMod.canonicalOf(rows, 'unknown-slug-67'),
    'unknown-slug-67',
    'unknown slug falls back to input',
  );
});

test('resolve: revoke-corrects-without-rewrite — append flips resolution, older row untouched', () => {
  const aliasRow = {
    id: 'e67c00000010',
    kind: 'alias',
    date: '2026-12-20',
    old: 'acme-itil-team',
    new: 'acme-agile-team',
    why: 'same subject',
  };
  eq(
    aliasMod.canonicalOf([aliasRow], 'acme-itil-team'),
    'acme-agile-team',
    'alias live: itil resolves to agile',
  );
  // A revoke is APPENDED; the older alias row is never rewritten.
  const revokeRow = {
    id: 'e67c00000011',
    kind: 'alias_revoke',
    date: '2026-12-21',
    old: 'acme-itil-team',
    new: 'acme-agile-team',
    why: 'wrong merge',
  };
  const ledger = [aliasRow, revokeRow];
  eq(
    aliasMod.canonicalOf(ledger, 'acme-itil-team'),
    'acme-itil-team',
    'revoke flips resolution back to the original slug',
  );
  // The alias row itself is untouched: still kind=alias, same fields.
  eq(ledger[0], aliasRow, 'the older alias row was never rewritten');
  // A LATER alias legitimately outranks an older revoke (verdicts flip both ways).
  const laterAlias = {
    id: 'e67c00000012',
    kind: 'alias',
    date: '2026-12-22',
    old: 'acme-itil-team',
    new: 'acme-agile-team',
    why: 're-merged after review',
  };
  eq(
    aliasMod.canonicalOf([aliasRow, revokeRow, laterAlias], 'acme-itil-team'),
    'acme-agile-team',
    'a later alias outranks an older revoke',
  );
});

test('resolve: cycle guard — A->B and B->A resolves without hanging (lexicographic survivor)', () => {
  const rows = [
    {
      id: 'e67c00000020',
      kind: 'alias',
      date: '2026-12-20',
      old: 'acme-beta-team',
      new: 'acme-alpha-team',
      why: 'same subject',
    },
    {
      id: 'e67c00000021',
      kind: 'alias',
      date: '2026-12-20',
      old: 'acme-alpha-team',
      new: 'acme-beta-team',
      why: 'same subject',
    },
  ];
  // The reference aliasMap picks ONE survivor (lexicographically smaller slug)
  // and both endpoints point at it: cycle-free by construction.
  eq(
    aliasMod.canonicalOf(rows, 'acme-alpha-team'),
    'acme-alpha-team',
    'cycle: alpha survives (lexicographic)',
  );
  eq(
    aliasMod.canonicalOf(rows, 'acme-beta-team'),
    'acme-alpha-team',
    'cycle: beta resolves to the same survivor',
  );
  // A pathological self-loop row must not hang either.
  const selfLoop = [
    {
      id: 'e67c00000022',
      kind: 'alias',
      date: '2026-12-20',
      old: 'acme-alpha-team',
      new: 'acme-alpha-team',
    },
  ];
  eq(
    aliasMod.canonicalOf(selfLoop, 'acme-alpha-team'),
    'acme-alpha-team',
    'self-loop resolves to itself',
  );
});

// ── C. AUTO-MERGE: nightly sub-pass ─────────────────────────────────────────

test('auto-merge: same subject + low sources -> alias row; idempotent across two runs', async () => {
  // Two pages, same normalized subject, one source each.
  await s.appendRow(U1, lessonRow());
  await s.upsertPage(U1, page({ subject: 'Acme agile team' }));
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e67a00000068',
      conv: 'conv-2026-0068',
      entity: {
        name: 'Acme ITIL Team',
        type: 'project',
        slug: 'acme-itil-team',
        scope: 'collaboration',
        subject: 'Acme agile team',
        keywords: ['planning'],
      },
      lesson: 'Acme ITIL team runs change planning.',
    }),
  );
  await s.upsertPage(
    U1,
    page({
      slug: 'acme-itil-team',
      name: 'Acme ITIL Team',
      facts: [{ text: 'Acme ITIL team runs change planning.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Acme ITIL Team', scope: 'collaboration', links: [] },
    }),
  );

  const pass = aliasMerge.createAliasMerge({ store: s });
  const first = await pass.runPass({ userId: U1 });
  ok(first.merged >= 1, `first run merged: ${JSON.stringify(first)}`);
  const aliasRows = await s.listRows(U1, { kind: 'alias' });
  const mine = aliasRows.filter((r) => [r.old, r.new].includes('acme-itil-team'));
  ok(mine.length >= 1, 'an alias row exists for the pair');
  const row = mine[0];
  eq(row.old, 'acme-itil-team', 'the lexicographically larger slug is the absorbed (old) side');
  eq(row.new, 'acme-agile-team', 'the lexicographically smaller slug is the canonical (new) side');
  ok(typeof row.id === 'string' && /^[a-f0-9]{6,32}$/.test(row.id), 'deterministic hex row id');
  // Append-only: the absorbed slug's lesson rows keep their entity.slug
  // (the merge never rewrites rows; readers resolve the indirection).
  const itilRows = await s.listRows(U1, { entitySlug: 'acme-itil-team' });
  ok(
    itilRows.some((r) => r.kind === undefined && r.entity && r.entity.slug === 'acme-itil-team'),
    'the absorbed slug rows are untouched (append-only merge)',
  );
  // Idempotency: re-running the pass appends nothing new.
  const rowsAfterFirst = (await s.listRows(U1, { kind: 'alias' })).length;
  const second = await pass.runPass({ userId: U1 });
  eq(second.merged, 0, 'second run merges nothing');
  eq(
    (await s.listRows(U1, { kind: 'alias' })).length,
    rowsAfterFirst,
    'no double rows after re-run',
  );
  // Resolution now points at the canonical slug.
  eq(
    aliasMod.canonicalOf(await s.listRows(U1, {}), 'acme-itil-team'),
    'acme-agile-team',
    'ledger resolution flips',
  );
});

test('auto-merge: pages with plenty of sources are never merged (threshold)', async () => {
  // Both sides carry sources ABOVE the threshold (MAX_SOURCES): the pair is
  // healthy, never a merge candidate.
  // Three conversations each: the cluster anchor (3) sits AT the threshold
  // (MAX_SOURCES=3, strictly-below rule) — real recurrence on both sides is
  // a human decision, never an auto-merge.
  for (const [i, slug, name, lesson] of [
    [70, 'beta-platform', 'Beta Platform', 'Beta platform deploys on Thursdays.'],
    [71, 'beta-platform', 'Beta Platform', 'Beta platform deploys on Thursdays.'],
    [
      72,
      'beta-platform-ops',
      'Beta Platform Ops',
      'Beta platform ops watches the Thursday deploys.',
    ],
    [
      73,
      'beta-platform-ops',
      'Beta Platform Ops',
      'Beta platform ops watches the Thursday deploys.',
    ],
    [74, 'beta-platform', 'Beta Platform', 'Beta platform deploys on Thursdays.'],
    [
      75,
      'beta-platform-ops',
      'Beta Platform Ops',
      'Beta platform ops watches the Thursday deploys.',
    ],
  ]) {
    await s.appendRow(
      U1,
      lessonRow({
        id: `e67a000000${i}`,
        conv: `conv-2026-00${i % 10}`,
        entity: {
          name,
          type: 'project',
          slug,
          scope: 'collaboration',
          subject: 'Beta platform',
          keywords: ['deploy'],
        },
        lesson,
      }),
    );
  }
  await s.upsertPage(
    U1,
    page({
      slug: 'beta-platform',
      name: 'Beta Platform',
      subject: 'Beta platform',
      sources: 3,
      facts: [{ text: 'Beta platform deploys on Thursdays.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Beta Platform', scope: 'collaboration', links: [] },
    }),
  );
  await s.upsertPage(
    U1,
    page({
      slug: 'beta-platform-ops',
      name: 'Beta Platform Ops',
      subject: 'Beta platform',
      sources: 3,
      facts: [
        {
          text: 'Beta platform ops watches the Thursday deploys.',
          provenance: { type: 'inferred' },
        },
      ],
      front_matter: { title: 'Beta Platform Ops', scope: 'collaboration', links: [] },
    }),
  );

  const pass = aliasMerge.createAliasMerge({ store: s });
  const out = await pass.runPass({ userId: U1 });
  const aliasRows = await s.listRows(U1, { kind: 'alias' });
  ok(
    !aliasRows.some((r) => [r.old, r.new].includes('beta-platform-ops')),
    `a pair above the source-count threshold is never merged: ${JSON.stringify(aliasRows)}`,
  );
  // And the summary reports the skipped candidate honestly.
  ok(out && typeof out.proposed === 'number', 'summary carries a proposed count');
});

test('config gate: aliasMerge DEFAULT OFF in the nightly; ON writes rows', async () => {
  // A fresh cluster: same subject, one source each.
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e67a00000080',
      conv: 'conv-2026-0080',
      entity: {
        name: 'Gamma Docs',
        type: 'project',
        slug: 'gamma-docs',
        scope: 'collaboration',
        subject: 'Gamma handbook',
        keywords: ['docs'],
      },
      lesson: 'Gamma handbook drafts in Markdown.',
    }),
  );
  await s.upsertPage(
    U1,
    page({
      slug: 'gamma-docs',
      name: 'Gamma Docs',
      subject: 'Gamma handbook',
      facts: [{ text: 'Gamma handbook drafts in Markdown.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Gamma Docs', scope: 'collaboration', links: [] },
    }),
  );
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e67a00000081',
      conv: 'conv-2026-0081',
      entity: {
        name: 'Gamma Handbook',
        type: 'project',
        slug: 'gamma-handbook',
        scope: 'collaboration',
        subject: 'Gamma handbook',
        keywords: ['docs'],
      },
      lesson: 'Gamma handbook is reviewed weekly.',
    }),
  );
  await s.upsertPage(
    U1,
    page({
      slug: 'gamma-handbook',
      name: 'Gamma Handbook',
      subject: 'Gamma handbook',
      facts: [{ text: 'Gamma handbook is reviewed weekly.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Gamma Handbook', scope: 'collaboration', links: [] },
    }),
  );

  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
  const fakeAdapter = {
    listUserIds: async () => [U1],
    readConversations: async () => [],
    advancePointers: async () => {},
    proposeLessons: async () => [],
  };
  const rowsBefore = (await s.listRows(U1, { kind: 'alias' })).length;

  // Default: no passes config -> the alias pass is DISABLED, summary says so,
  // and ZERO rows are written.
  const loopOff = createIngestionLoop({ store: s, ingestAdapter: fakeAdapter, config });
  const sumOff = await loopOff.runPass({ userId: U1 });
  ok(
    sumOff.aliasMerge && sumOff.aliasMerge.enabled === false,
    `default off: summary reports the disabled pass, got ${JSON.stringify(sumOff.aliasMerge)}`,
  );
  eq(
    (await s.listRows(U1, { kind: 'alias' })).length,
    rowsBefore,
    'default off: no rows written by the nightly',
  );

  // Enabled via config ceiling: the pass runs and appends the alias row.
  const cfgOn = {
    memory: { mm: { enabled: true, dbName: DB_NAME, ingest: { passes: { aliasMerge: true } } } },
  };
  const loopOn = createIngestionLoop({ store: s, ingestAdapter: fakeAdapter, config: cfgOn });
  const sumOn = await loopOn.runPass({ userId: U1 });
  ok(
    Array.isArray(sumOn.aliasMerge) && sumOn.aliasMerge.length === 1,
    `enabled: per-user results present, got ${JSON.stringify(sumOn.aliasMerge)}`,
  );
  eq(sumOn.aliasMerge[0].userId, U1);
  ok(
    sumOn.aliasMerge[0].merged >= 1,
    `enabled: rows written, got ${JSON.stringify(sumOn.aliasMerge[0])}`,
  );
  const aliasRows = await s.listRows(U1, { kind: 'alias' });
  ok(
    aliasRows.some((r) => [r.old, r.new].includes('gamma-handbook')),
    'the gamma pair merged',
  );
  // Detection is deterministic: a second enabled run appends nothing new.
  const sumOn2 = await loopOn.runPass({ userId: U1 });
  eq(sumOn2.aliasMerge[0].merged, 0, 'second enabled run is deterministic and appends nothing');
});

// ── D. READERS: republish, search, read_page, routes ────────────────────────

test('republish: an alias page projects see_also from the CANONICAL slug ledger rows', async () => {
  // A link row exists between the canonical slug and a third page; the alias
  // page's republish must project that edge (resolve alias -> canonical first).
  await s.appendRow(U1, {
    id: 'e67d00000001',
    kind: 'link',
    a: 'acme-agile-team',
    b: 'delta-ops-67',
    an: 'Acme Agile Team',
    bn: 'Delta Ops',
    why: 'token-overlap: planning',
    date: '2026-12-20',
  });
  // Two assumption rows under the ALIAS slug carry one shared statement: the
  // confirm promotes and republishes the alias page (two-source rule).
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e67a00000090',
      conv: 'conv-2026-0090',
      lifecycle: 'assumption',
      entity: {
        name: 'Acme ITIL Team',
        type: 'project',
        slug: 'acme-itil-team',
        scope: 'collaboration',
        subject: 'Acme agile team',
        keywords: ['planning'],
      },
      lesson: 'Acme ITIL team change board republish trigger fact.',
    }),
  );
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e67a00000091',
      conv: 'conv-2026-0091',
      lifecycle: 'assumption',
      entity: {
        name: 'Acme ITIL Team',
        type: 'project',
        slug: 'acme-itil-team',
        scope: 'collaboration',
        subject: 'Acme agile team',
        keywords: ['planning'],
      },
      lesson: 'Acme ITIL team change board republish trigger fact.',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: U1,
    id: 'e67a00000090',
    decision: 'confirm',
  });
  ok(res.outcome.promoted === true, 'republish happened');
  // The alias page republishes through its own trigger and must carry the
  // canonical slug's derived edge.
  const aliasPage = await s.getPage(U1, { slug: 'acme-itil-team' });
  ok(aliasPage, 'alias page exists');
  const types = (aliasPage.see_also || []).map((e) => `${e.type}:${e.to}`);
  ok(
    types.includes('related:delta-ops-67'),
    `alias page projects the canonical ledger edges: ${JSON.stringify(types)}`,
  );
  eq(aliasPage.aliasOf, 'acme-agile-team', 'the republished alias page carries aliasOf');
});

test('search: a hit on the alias slug surfaces the CANONICAL page', async () => {
  const result = await tools.search_work_graph({ query: 'change planning', userId: U1 });
  const slugs = result.hits.map((h) => h.slug);
  ok(slugs.includes('acme-agile-team'), `canonical page surfaces: ${JSON.stringify(slugs)}`);
  ok(!slugs.includes('acme-itil-team'), 'the absorbed alias slug never surfaces as its own hit');
});

test('read_page: the alias page carries aliasOf; the canonical page does not', async () => {
  const serverTools = mcpServer.buildTools(
    s,
    async () => U1,
    () => {
      throw new Error('no conv db in this test');
    },
  );
  const ctx = { tools: serverTools, store: s };
  const resAlias = await mcpServer.handleToolsCall('read_page', { slug: 'acme-itil-team' }, ctx);
  ok(!resAlias.isError, `read_page errored: ${JSON.stringify(resAlias.content)}`);
  const parsedAlias = JSON.parse(resAlias.content[0].text);
  eq(parsedAlias.page.aliasOf, 'acme-agile-team', 'alias page carries aliasOf');
  const resCanon = await mcpServer.handleToolsCall('read_page', { slug: 'acme-agile-team' }, ctx);
  const parsedCanon = JSON.parse(resCanon.content[0].text);
  eq(parsedCanon.page.aliasOf, undefined, 'canonical page carries no aliasOf');
});

test('route GET /pages/:slug/aliases: alias state of a page', async () => {
  const handler = handlers['/pages/:slug/aliases'];
  ok(typeof handler === 'function', 'route GET /pages/:slug/aliases is registered');
  const res = makeRes();
  await handler(
    { config, user: { id: U1 }, params: { slug: 'acme-itil-team' }, body: {}, query: {} },
    res,
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  eq(res.body.slug, 'acme-itil-team');
  eq(res.body.canonical, 'acme-agile-team');
  eq(res.body.isAlias, true);
  eq(res.body.aliasOf, 'acme-agile-team');
  ok(Array.isArray(res.body.rows) && res.body.rows.length >= 1, 'rows returned');
  const r = res.body.rows[0];
  ok('kind' in r && 'date' in r && 'old' in r && 'new' in r, `row shape: ${JSON.stringify(r)}`);
  // The canonical side reports itself.
  const res2 = makeRes();
  await handler(
    { config, user: { id: U1 }, params: { slug: 'acme-agile-team' }, body: {}, query: {} },
    res2,
  );
  eq(res2.statusCode, 200);
  eq(res2.body.isAlias, false);
  eq(res2.body.canonical, 'acme-agile-team');
  // Unknown slug -> 404.
  const res3 = makeRes();
  await handler(
    { config, user: { id: U1 }, params: { slug: 'no-such-page-67' }, body: {}, query: {} },
    res3,
  );
  eq(res3.statusCode, 404, 'unknown slug -> 404');
});

test('route POST /pages/:slug/alias-revoke: appends a revoke; resolution flips; original row untouched', async () => {
  const handler = handlers['/pages/:slug/alias-revoke'];
  ok(typeof handler === 'function', 'route POST /pages/:slug/alias-revoke is registered');
  const rowsBefore = await s.listRows(U1, { kind: 'alias' });
  const res = makeRes();
  await handler(
    {
      config,
      user: { id: U1 },
      params: { slug: 'acme-itil-team' },
      body: { why: 'owner says these are different teams' },
      query: {},
    },
    res,
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  ok(
    res.body && res.body.row && res.body.row.kind === 'alias_revoke',
    `revoke row returned: ${JSON.stringify(res.body)}`,
  );
  // The older alias row is untouched (append-only).
  const rowsAfter = await s.listRows(U1, { kind: 'alias' });
  eq(rowsAfter.length, rowsBefore.length, 'no alias rows were rewritten or duplicated');
  // Resolution flipped: the alias slug is canonical again.
  const state = await (async () => {
    const r2 = makeRes();
    await handlers['/pages/:slug/aliases'](
      { config, user: { id: U1 }, params: { slug: 'acme-itil-team' }, body: {}, query: {} },
      r2,
    );
    return r2.body;
  })();
  eq(state.isAlias, false, 'after revoke the slug is no longer an alias');
  eq(state.canonical, 'acme-itil-team', 'canonical is the slug itself after revoke');
  // Missing page -> 404.
  const res404 = makeRes();
  await handler(
    { config, user: { id: U1 }, params: { slug: 'no-such-page-67' }, body: {}, query: {} },
    res404,
  );
  eq(res404.statusCode, 404, 'unknown slug -> 404');
});

test('userId isolation: U2 sees none of the U1 aliases', async () => {
  const rows = await s.listRows(U2, { kind: 'alias' });
  eq(rows.length, 0, 'U2 has no alias rows');
  const pageU2 = await s.getPage(U2, { slug: 'acme-agile-team' });
  ok(!pageU2, 'U2 has no acme-agile-team page');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b67_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b67_eval is gone');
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
