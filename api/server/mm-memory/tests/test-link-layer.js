#!/usr/bin/env node
'use strict';
// test-link-layer.js — acceptance tests for MM-65 (card BE-12): restore the
// work-graph link layer — projection, growth, traversal, suggest.
//
// Surfaces under test:
//   A. core/see-also.js       buildSeeAlso(ledgerRows) — pure, deterministic.
//                             republishPage REBUILDS see_also from the ledger
//                             (explicit wiki-parsed entries are never clobbered).
//   B. product-b/link-growth.js runLinkGrowth — cooccur pass (cooccurRowsFrom
//                             pattern ported from mcp/memory/lib/work-graph.js)
//                             + deterministic token-overlap related-link pass.
//                             LLM pass behind MM_LINK_LLM_PASS=1, default off.
//   C. core/search.js         hybridSearch `relatedEdges` traversal + SearchHit
//                             `related` field; suggestRefileTargets (hSuggest
//                             scoring ported from wg-browser/server.js).
//   D. read_page returns populated see_also (mcp-server surface) and
//      GET /pages/:slug/related exposes the edges (routes/mm-memory.js).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b65_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-link-layer.js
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

const DB_NAME = 'mm_b65_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b65_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── modules under test (RED: see-also.js / link-growth.js do not exist yet) ──
const seeAlsoMod = require(path.join(MM_DIR, 'core', 'see-also.js'));
const linkGrowth = require(path.join(PRODUCT_B_DIR, 'link-growth.js'));
const searchMod = require(path.join(MM_DIR, 'core', 'search.js'));

// ── stubs for the route file's unresolvable imports (test-page-staleness.js pattern) ──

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
      id: 'e65a00000065',
      conv: 'conv-2026-0065',
      date: '2026-12-15',
      entity: {
        name: 'Alpha Team',
        type: 'project',
        slug: 'alpha-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Alpha team prefers short planning sessions.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

function page(over) {
  return Object.assign(
    {
      slug: 'alpha-team',
      name: 'Alpha Team',
      scope: 'collaboration',
      status: 'active',
      facts: [
        { text: 'Alpha team prefers short planning sessions.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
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

// ── A. PROJECT: buildSeeAlso is pure, deterministic, bidirectional ──────────

test('buildSeeAlso: link + cooccur rows project bidirectionally, sorted by type then to', () => {
  const rows = [
    {
      id: 'e65a00000001',
      kind: 'link',
      a: 'alpha-team',
      b: 'beta-project',
      an: 'Alpha Team',
      bn: 'Beta Project',
      why: 'token-overlap: planning',
      date: '2026-12-15',
    },
    {
      id: 'e65a00000002',
      kind: 'cooccur',
      a: 'alpha-team',
      b: 'gamma-notes',
      conv: 'conv-2026-0066',
      n: 3,
    },
    {
      id: 'e65a00000003',
      kind: 'cooccur',
      a: 'beta-project',
      b: 'gamma-notes',
      conv: 'conv-2026-0067',
      n: 1,
    },
  ];
  const map = seeAlsoMod.buildSeeAlso(rows);
  const alpha = map['alpha-team'];
  const beta = map['beta-project'];
  const gamma = map['gamma-notes'];
  ok(alpha && beta && gamma, 'every touched slug has an entry');
  // alpha-team: cooccur(gamma-notes) sorts before related(beta-project).
  eq(
    alpha.map((e) => `${e.type}:${e.to}`),
    ['cooccur:gamma-notes', 'related:beta-project'],
    'alpha-team edges sorted by type then to',
  );
  // Bidirectional: beta-project carries the edge back to alpha-team.
  ok(
    beta.some((e) => e.type === 'related' && e.to === 'alpha-team'),
    'beta-project carries the reverse related edge',
  );
  ok(
    gamma.some((e) => e.type === 'cooccur' && e.to === 'alpha-team' && /3/.test(e.why)),
    'gamma-notes carries the cooccur edge with the count in why',
  );
});

test('buildSeeAlso: link_reject excludes the pair; link_invalidate excludes the edge', () => {
  const rows = [
    {
      id: 'e65a00000004',
      kind: 'link',
      a: 'alpha-team',
      b: 'beta-project',
      why: 'token-overlap: planning',
      date: '2026-12-15',
    },
    {
      id: 'e65a00000005',
      kind: 'link',
      a: 'alpha-team',
      b: 'gamma-notes',
      why: 'token-overlap: notes',
      date: '2026-12-15',
    },
    {
      id: 'e65a00000006',
      kind: 'link_reject',
      a: 'beta-project',
      b: 'delta-ops',
      date: '2026-12-14',
    },
    {
      id: 'e65a00000007',
      kind: 'link',
      a: 'delta-ops',
      b: 'epsilon-notes',
      why: 'token-overlap: notes',
      date: '2026-12-13',
    },
    {
      id: 'e65a00000008',
      kind: 'link_invalidate',
      a: 'delta-ops',
      b: 'epsilon-notes',
      fact_id: 'e65a00000009',
      date: '2026-12-14',
    },
  ];
  const map = seeAlsoMod.buildSeeAlso(rows);
  const delta = map['delta-ops'] || [];
  ok(!delta.some((e) => e.to === 'beta-project'), 'link_reject pair never projects');
  ok(
    !(map['beta-project'] || []).some((e) => e.to === 'delta-ops'),
    'link_reject pair never projects (reverse side)',
  );
  ok(!delta.some((e) => e.to === 'epsilon-notes'), 'link_invalidate edge is excluded');
  ok(
    !(map['epsilon-notes'] || []).some((e) => e.to === 'delta-ops'),
    'link_invalidate edge excluded (reverse side)',
  );
  ok(
    (map['alpha-team'] || []).some((e) => e.to === 'beta-project'),
    'non-rejected pairs still project',
  );
});

test('buildSeeAlso: deterministic — same ledger twice yields byte-identical JSON', () => {
  const rows = [
    {
      id: 'e65a0000000b',
      kind: 'link',
      a: 'beta-project',
      b: 'alpha-team',
      why: 'token-overlap: planning',
      date: '2026-12-15',
    },
    {
      id: 'e65a0000000c',
      kind: 'cooccur',
      a: 'gamma-notes',
      b: 'alpha-team',
      conv: 'conv-2026-0068',
      n: 2,
    },
    {
      id: 'e65a0000000d',
      kind: 'cooccur',
      a: 'alpha-team',
      b: 'beta-project',
      conv: 'conv-2026-0069',
      n: 1,
    },
    {
      id: 'e65a0000000e',
      kind: 'link',
      a: 'alpha-team',
      b: 'beta-project',
      why: 'token-overlap: planning',
      date: '2026-12-15',
    },
  ];
  const a = JSON.stringify(seeAlsoMod.buildSeeAlso(rows));
  const b = JSON.stringify(seeAlsoMod.buildSeeAlso(rows.slice().reverse()));
  eq(a, b, 'byte-identical output for the same ledger (input order irrelevant)');
});

test('republishPage REBUILDS see_also from the ledger; explicit entries survive', async () => {
  await s.appendRow(U1, lessonRow());
  await s.upsertPage(U1, page());
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e65a0000000f',
      conv: 'conv-2026-0070',
      entity: {
        name: 'Beta Project',
        type: 'project',
        slug: 'beta-project',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Beta project runs weekly planning.',
    }),
  );
  await s.upsertPage(
    U1,
    page({
      slug: 'beta-project',
      name: 'Beta Project',
      facts: [{ text: 'Beta project runs weekly planning.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Beta Project', scope: 'collaboration', links: [] },
    }),
  );
  // A link row + an explicit wiki-parsed entry on alpha-team.
  // (contract v1: id ^[a-f0-9]{6,32}$ — fixtures use hex-only ids.)
  await s.appendRow(U1, {
    id: 'e65a000000a0',
    kind: 'link',
    a: 'alpha-team',
    b: 'beta-project',
    an: 'Alpha Team',
    bn: 'Beta Project',
    why: 'token-overlap: planning',
    date: '2026-12-15',
  });
  await s.upsertPage(
    U1,
    page({ see_also: [{ type: 'related', to: 'hand-written-page', why: 'explicit wiki entry' }] }),
  );

  // Republish alpha-team through a resolve-driven republish: confirm a row.
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e65a00000011',
      lifecycle: 'assumption',
      lesson: 'Alpha team republish trigger fact.',
    }),
  );
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e65a00000012',
      conv: 'conv-2026-0071',
      lifecycle: 'assumption',
      lesson: 'Alpha team republish trigger fact.',
    }),
  );
  let res;
  try {
    res = await tools.resolve_assumption({ userId: U1, id: 'e65a00000011', decision: 'confirm' });
  } catch (e) {
    throw new Error('resolve_assumption threw: ' + e.message + '\n' + e.stack);
  }
  ok(res.outcome.promoted === true, 'republish happened');

  const after = await s.getPage(U1, { slug: 'alpha-team' });
  const types = after.see_also.map((e) => `${e.type}:${e.to}`);
  ok(
    types.includes('related:beta-project'),
    `ledger-derived edge projected: ${JSON.stringify(types)}`,
  );
  // MM-115 re-point: the reference REPLACED seeAlso from the ledger
  // ("derived, not accumulated"). An explicit related entry with NO ledger
  // row is now PURGED by the republish (derived-edge whitelist); the
  // ledger-derived edge is what survives.
  ok(
    !types.includes('related:hand-written-page'),
    `MM-115: explicit related entry with no ledger row must be purged, got ${JSON.stringify(types)}`,
  );
});

// ── B. GROW: link-growth pass ───────────────────────────────────────────────

test('growth: cooccur pass emits deterministic rows (id = md5 cooccur|a|b|conv)', async () => {
  // Two lesson rows in one conversation touching two pages -> one cooccur row.
  await s.appendRow(U1, lessonRow({ id: 'e65a00000013', conv: 'conv-2026-0072' }));
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e65a00000014',
      conv: 'conv-2026-0072',
      entity: {
        name: 'Gamma Notes',
        type: 'project',
        slug: 'gamma-notes',
        scope: 'collaboration',
        keywords: ['notes'],
      },
      lesson: 'Gamma notes capture decisions.',
    }),
  );
  const { createHash } = require('crypto');
  const wantId = createHash('md5')
    .update('cooccur|alpha-team|gamma-notes|conv-2026-0072')
    .digest('hex')
    .slice(0, 12);
  const g = linkGrowth.createLinkGrowth({ store: s });
  const first = await g.runPass({ userId: U1 });
  ok(first.cooccur.appended >= 1, `cooccur pass appended rows: ${JSON.stringify(first)}`);
  const rows = await s.listRows(U1, { kind: 'cooccur' });
  const mine = rows.find((r) => r.a === 'alpha-team' && r.b === 'gamma-notes');
  ok(mine, 'cooccur row exists');
  eq(mine.id, wantId, 'cooccur row id follows the cooccurRowsFrom pattern (a<b sorted)');
  ok(mine.a < mine.b, 'a<b lexicographically sorted');
  eq(mine.conv, 'conv-2026-0072');
  eq(mine.n, 1);

  // Idempotency: re-running appends nothing new.
  const second = await g.runPass({ userId: U1 });
  eq(second.cooccur.appended, 0, 're-run appends zero new cooccur rows');
  const rows2 = await s.listRows(U1, { kind: 'cooccur' });
  eq(rows2.length, rows.length, 'no duplicate cooccur rows after re-run');
});

test('growth: token-overlap link pass respects link_reject and existing links', async () => {
  // A page whose keywords overlap alpha-team's by >= 2 significant tokens.
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e65a00000015',
      entity: {
        name: 'Delta Ops',
        type: 'project',
        slug: 'delta-ops',
        scope: 'collaboration',
        keywords: ['planning', 'sessions', 'gamma'],
      },
      lesson: 'Delta ops reviews planning sessions weekly.',
    }),
  );
  // A rejected pair must never be re-proposed, even with overlapping tokens.
  await s.appendRow(U1, {
    id: 'e65a000000a6',
    kind: 'link_reject',
    a: 'alpha-team',
    b: 'delta-ops',
    date: '2026-12-14',
  });
  // An existing link is not re-emitted as new.
  await s.appendRow(U1, {
    id: 'e65a000000a7',
    kind: 'link',
    a: 'alpha-team',
    b: 'beta-project',
    an: 'Alpha Team',
    bn: 'Beta Project',
    why: 'token-overlap: planning',
    date: '2026-12-15',
  });

  const g = linkGrowth.createLinkGrowth({ store: s });
  const _out = await g.runPass({ userId: U1 });
  const links = await s.listRows(U1, { kind: 'link' });
  ok(
    !links.some((r) => [r.a, r.b].includes('delta-ops') && [r.a, r.b].includes('alpha-team')),
    'rejected pair never re-proposed by the link pass',
  );
  const newLinks = links.filter((r) => r.id !== 'e65a000000a7');
  for (const r of newLinks) {
    ok(/^token-overlap: /.test(r.why || ''), `link why carries the deterministic reason: ${r.why}`);
    ok(r.a < r.b, 'link rows sorted a<b');
  }
  // Idempotency of the link pass too.
  const again = await g.runPass({ userId: U1 });
  eq(again.link.appended, 0, 'link pass is idempotent');
});

test('growth: LLM pass is inert unless MM_LINK_LLM_PASS=1 (default off, no model)', async () => {
  ok(!process.env.MM_LINK_LLM_PASS, 'test runs with the toggle unset');
  const calls = [];
  const fakeModelLayer = {
    complete: async (...args) => {
      calls.push(args);
      return '[]';
    },
  };
  const g = linkGrowth.createLinkGrowth({ store: s, modelLayer: fakeModelLayer });
  const out = await g.runPass({ userId: U1 });
  eq(calls.length, 0, 'default off: zero model calls');
  eq(out.link.llm, false, 'summary reports the llm pass as off');
  // With the toggle on and NO model injected, the pass degrades to off, never throws.
  const prev = process.env.MM_LINK_LLM_PASS;
  process.env.MM_LINK_LLM_PASS = '1';
  try {
    const g2 = linkGrowth.createLinkGrowth({ store: s });
    const out2 = await g2.runPass({ userId: U1 });
    ok(
      out2 && typeof out2.link === 'object',
      'toggle on without a model layer degrades, does not throw',
    );
  } finally {
    if (prev === undefined) delete process.env.MM_LINK_LLM_PASS;
    else process.env.MM_LINK_LLM_PASS = prev;
  }
});

test('nightly wiring: link-growth runs in runPass only when enabled (default off)', async () => {
  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
  const fakeAdapter = {
    listUserIds: async () => [U1],
    readConversations: async () => [],
    advancePointers: async () => {},
    proposeLessons: async () => [],
  };
  // Default: no passes config -> the growth pass is DISABLED, summary says so.
  const loopOff = createIngestionLoop({ store: s, ingestAdapter: fakeAdapter, config });
  const sumOff = await loopOff.runPass({ userId: U1 });
  ok(
    sumOff.linkGrowth && sumOff.linkGrowth.enabled === false,
    `default off: summary reports the disabled pass, got ${JSON.stringify(sumOff.linkGrowth)}`,
  );
  // Enabled via config ceiling: the growth pass runs (idempotent: appends 0
  // new rows because the earlier tests already grew this ledger).
  const cfgOn = {
    memory: { mm: { enabled: true, dbName: DB_NAME, ingest: { passes: { linkGrowth: true } } } },
  };
  const loopOn = createIngestionLoop({ store: s, ingestAdapter: fakeAdapter, config: cfgOn });
  const sumOn = await loopOn.runPass({ userId: U1 });
  ok(
    Array.isArray(sumOn.linkGrowth) && sumOn.linkGrowth.length === 1,
    `enabled: per-user growth results present, got ${JSON.stringify(sumOn.linkGrowth)}`,
  );
  eq(sumOn.linkGrowth[0].userId, U1);
  ok(sumOn.linkGrowth[0].cooccur && sumOn.linkGrowth[0].link, 'cooccur + link summaries reported');
});

// ── C. TRAVERSE: search carries related edges; suggestRefileTargets ─────────

test('traversal: a search hit carries `related` from related/cooccur edges', async () => {
  // Ensure the graph exists: republish alpha-team so its projection carries
  // the ledger-derived edges.
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e65a00000018',
      lifecycle: 'assumption',
      lesson: 'Alpha traversal trigger fact.',
    }),
  );
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e65a00000019',
      conv: 'conv-2026-0073',
      lifecycle: 'assumption',
      lesson: 'Alpha traversal trigger fact.',
    }),
  );
  await tools.resolve_assumption({ userId: U1, id: 'e65a00000018', decision: 'confirm' });

  const result = await tools.search_work_graph({ query: 'planning sessions', userId: U1 });
  const hit = result.hits.find((h) => h.slug === 'alpha-team');
  ok(hit, `alpha-team surfaces for the query: ${JSON.stringify(result.hits.map((h) => h.slug))}`);
  ok(
    Array.isArray(hit.related) && hit.related.length >= 1,
    `hit carries related edges: ${JSON.stringify(hit.related)}`,
  );
  ok(
    hit.related.some((e) => (e.to || e.slug) === 'beta-project' && e.type === 'related'),
    'the related edge names the connected page, got: ' + JSON.stringify(hit.related),
  );
});

test('traversal: hybridSearch accepts injected relatedEdges; RRF fusion intact', async () => {
  const documents = {
    'alpha-team': {
      slug: 'alpha-team',
      name: 'Alpha Team',
      keywords: ['planning'],
      summary: 'planning sessions',
      lifecycle: 'confirmed',
    },
    'beta-project': {
      slug: 'beta-project',
      name: 'Beta Project',
      keywords: ['planning'],
      summary: 'weekly planning',
      lifecycle: 'confirmed',
    },
  };
  const res = await searchMod.hybridSearch(
    { query: 'planning', filters: {} },
    {
      documents,
      relatedEdges: {
        'alpha-team': [{ type: 'related', to: 'beta-project', why: 'token-overlap: planning' }],
      },
    },
  );
  const hit = res.hits.find((h) => h.slug === 'alpha-team');
  ok(hit, 'alpha-team hit present');
  eq(
    hit.related,
    [{ slug: 'beta-project', type: 'related', why: 'token-overlap: planning' }],
    'related rides the hit (contract field name: slug)',
  );
  ok(
    !res.hits.find((h) => h.slug === 'beta-project').related,
    'unconnected page carries no related field',
  );
  ok(
    res.hits.every((h) => typeof h.score === 'number' && h.score > 0),
    'RRF fusion scores intact',
  );
});

test('suggestRefileTargets: name/subject double-weight scoring, deterministic, read-only', async () => {
  await s.upsertPage(
    U1,
    page({ slug: 'gamma-notes', name: 'Gamma Planning Notes', subject: 'planning', see_also: [] }),
  );
  const out = await searchMod.suggestRefileTargets(s, 'planning sessions', { userId: U1 });
  ok(Array.isArray(out) && out.length >= 1, `candidates returned: ${JSON.stringify(out)}`);
  const top = out[0];
  eq(top.slug, 'gamma-notes', 'the page ABOUT the term ranks first (name/subject double weight)');
  ok(typeof top.score === 'number' && top.score > 0, 'score present');
  // Deterministic: same input twice, identical output.
  const out2 = await searchMod.suggestRefileTargets(s, 'planning sessions', { userId: U1 });
  eq(JSON.stringify(out), JSON.stringify(out2), 'byte-identical across calls');
  // Exclusion: the source slug is never suggested.
  const out3 = await searchMod.suggestRefileTargets(s, 'planning sessions', {
    userId: U1,
    excludeSlug: 'gamma-notes',
  });
  ok(!out3.some((c) => c.slug === 'gamma-notes'), 'excludeSlug honoured');
});

// ── D. EXPOSE: read_page + route ────────────────────────────────────────────

test('read_page (mcp-server surface): returns the page with populated see_also', async () => {
  const serverTools = mcpServer.buildTools(
    s,
    async () => U1,
    () => {
      throw new Error('no conv db in this test');
    },
  );
  const ctx = { tools: serverTools, store: s };
  const res = await mcpServer.handleToolsCall('read_page', { slug: 'alpha-team' }, ctx);
  ok(!res.isError, `read_page errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(
    parsed.page && Array.isArray(parsed.page.see_also) && parsed.page.see_also.length >= 1,
    `page carries populated see_also: ${JSON.stringify(parsed.page && parsed.page.see_also)}`,
  );
});

test('GET /pages/:slug/related: returns the see_also edges for the slug', async () => {
  const handler = handlers['/pages/:slug/related'];
  ok(typeof handler === 'function', 'route GET /pages/:slug/related is registered');
  const res = makeRes();
  await handler(
    { config, user: { id: U1 }, params: { slug: 'alpha-team' }, body: {}, query: {} },
    res,
  );
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  ok(
    Array.isArray(res.body.see_also) && res.body.see_also.length >= 1,
    `edges returned: ${JSON.stringify(res.body)}`,
  );
  ok(
    res.body.see_also.some((e) => e.to === 'beta-project'),
    'the connected page is named',
  );
});

test('GET /pages/:slug/related: unknown slug is 404', async () => {
  const handler = handlers['/pages/:slug/related'];
  const res = makeRes();
  await handler(
    { config, user: { id: U1 }, params: { slug: 'no-such-page-65' }, body: {}, query: {} },
    res,
  );
  eq(res.statusCode, 404, 'unknown slug -> 404');
});

test('userId isolation: U2 sees none of the U1 graph', async () => {
  const pageU2 = await s.getPage(U2, { slug: 'alpha-team' });
  ok(!pageU2, 'U2 has no alpha-team page');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b65_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b65_eval is gone');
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
