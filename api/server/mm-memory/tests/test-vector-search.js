#!/usr/bin/env node
'use strict';
// test-vector-search.js — acceptance tests for MM-68 (card BE-14): the
// Mongo-native semantic search leg. NO QDRANT, no new service: vectors live
// on the page projections in the existing Mongo; cosine similarity is computed
// in a $reduce aggregation (core/vector-search.js); the result feeds the
// existing RRF fusion (core/search.js).
//
// Surfaces under test:
//   A. product-b/embeddings.js  createEmbeddingStore — HTTP embed call against
//                               a LOCAL STUB endpoint (the real endpoint is
//                               NEVER called by a test), idempotent upsert
//                               (re-embed same text+model -> no duplicate),
//                               batch path, config toggle default OFF.
//   B. core/vector-search.js    createMongoVectorSearch — ranked hits via a
//                               Mongo aggregation, deterministic ranking with
//                               stable tie-break by id, degrade-not-throw.
//   C. Injection + gating       createMcpTools({store, vectorSearch,
//                               embedder}): toggle off / unreachable endpoint
//                               / absent adapter all degrade to keyword-only
//                               WITHOUT throwing; semantic_search_enabled is
//                               observable on the search result.
//   D. RRF fusion correctness   semantic + keyword legs fuse by rank; a page
//                               strong on BOTH legs outranks a page strong on
//                               one.
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b68_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-vector-search.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const http = require('http');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

const DB_NAME = 'mm_b68_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b68_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── modules under test (RED: embeddings.js / vector-search.js do not exist yet) ──
const embeddingsMod = require(path.join(PRODUCT_B_DIR, 'embeddings.js'));
const vectorSearchMod = require(path.join(MM_DIR, 'core', 'vector-search.js'));
const searchMod = require(path.join(MM_DIR, 'core', 'search.js'));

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

const ROUTE_CANDIDATES = [
  path.resolve(MM_DIR, '..', 'routes', 'mm-memory.js'),
  path.resolve(MM_DIR, '..', '..', '..', 'api', 'server', 'routes', 'mm-memory.js'),
];
const ROUTE_FILE = ROUTE_CANDIDATES.find((p) => fs.existsSync(p));
const routeMod = ROUTE_FILE ? require(ROUTE_FILE) : null;
const router = routeMod ? routeMod.router || routeMod : { routes: [] };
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
      id: 'e68a00000068',
      conv: 'conv-2026-0068',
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

// ── deterministic fake embedder (hash-derived vectors, dim 3) ───────────────
// Same text+model -> same vector, byte-identical. Different texts -> different
// vectors. Pure function, no HTTP.
const FAKE_MODEL = 'fake-embed-v1';
function fakeEmbed(text) {
  const crypto = require('crypto');
  const h = crypto.createHash('sha256').update(String(text)).digest();
  return [h[0] / 255, h[1] / 255, h[2] / 255];
}
function _fakeEmbedder() {
  return {
    model: FAKE_MODEL,
    async embed(text) {
      return fakeEmbed(text);
    },
    status() {
      return { enabled: true, model: FAKE_MODEL, state: 'ready' };
    },
  };
}

// ── local HTTP stub endpoint (OpenAI-style /v1/embeddings) ──────────────────
// Exercises the REAL HTTP path of the embedding store. Never the live
// endpoint: this server binds 127.0.0.1 on an ephemeral port.
let stubServer = null,
  stubPort = null,
  stubRequests = [];
function startStubServer() {
  return new Promise((resolve, reject) => {
    stubServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        stubRequests.push({ url: req.url, body });
        const parsed = JSON.parse(body || '{}');
        const input = parsed.input;
        const texts = Array.isArray(input) ? input : [input];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: texts.map((t, i) => ({ object: 'embedding', index: i, embedding: fakeEmbed(t) })),
            model: parsed.model || FAKE_MODEL,
          }),
        );
      });
    });
    stubServer.once('error', reject);
    stubServer.listen(0, '127.0.0.1', () => {
      stubPort = stubServer.address().port;
      resolve(stubPort);
    });
  });
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s;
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
});

// ── A. EMBEDDING STORE ──────────────────────────────────────────────────────

test('embedding store: toggle default OFF — embed() throws, nothing written', async () => {
  const store = embeddingsMod.createEmbeddingStore({ db, enabled: false });
  ok(store, 'createEmbeddingStore returns a store even when disabled');
  eq(store.enabled, false, 'store reports disabled');
  await assert.rejects(
    () => store.embed('anything'),
    /disabled|not enabled/i,
    'embed() on a disabled store throws (callers gate before calling)',
  );
  const docs = await db.collection('mm_embeddings').countDocuments();
  eq(docs, 0, 'no embedding writes while disabled');
});

test('embedding store: embed via HTTP stub returns the vector from the endpoint', async () => {
  await startStubServer();
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const vec = await store.embed('planning sessions alpha');
  ok(Array.isArray(vec) && vec.length === 3, 'vector has the stub dim');
  eq(vec, fakeEmbed('planning sessions alpha'), 'HTTP path returns the endpoint vector');
  ok(stubRequests.length >= 1, 'the stub endpoint received a request');
  const sent = JSON.parse(stubRequests[0].body);
  eq(sent.model, FAKE_MODEL, 'the request carries the configured model');
});

test('embedding store: upsertPage idempotency — re-embed same text+model, no duplicate', async () => {
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const p = page();
  const before = await store.upsertPage(U1, p);
  const again = await store.upsertPage(U1, p);
  eq(before.vector, again.vector, 'same vector on re-embed');
  const docs = await db
    .collection('mm_embeddings')
    .find({ userId: U1, slug: 'alpha-team' })
    .toArray();
  eq(docs.length, 1, 'exactly ONE embedding doc after two upserts (idempotent)');
  eq(docs[0].model, FAKE_MODEL, 'doc carries the model');
  ok(Array.isArray(docs[0].vector) && docs[0].vector.length === 3, 'doc carries the vector');
  ok(typeof docs[0].text === 'string' && docs[0].text.length > 0, 'doc carries the embedded text');
});

test('embedding store: upsertPageMany batches; changed text replaces, not duplicates', async () => {
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const p2 = page({
    slug: 'beta-project',
    name: 'Beta Project',
    facts: [{ text: 'Beta ships weekly.', provenance: { type: 'inferred' } }],
  });
  const p3 = page({
    slug: 'gamma-notes',
    name: 'Gamma Notes',
    facts: [{ text: 'Gamma keeps notes.', provenance: { type: 'inferred' } }],
  });
  const out = await store.upsertPageMany(U1, [p2, p3]);
  eq(out.length, 2, 'batch returns one entry per page');
  let docs = await db.collection('mm_embeddings').find({ userId: U1 }).toArray();
  eq(docs.length, 3, 'three embedding docs total (alpha + batch of two)');
  // Republish with CHANGED text: same (userId, slug) key, vector replaced.
  const p2b = page({
    slug: 'beta-project',
    name: 'Beta Project',
    facts: [{ text: 'Beta ships DAILY now.', provenance: { type: 'inferred' } }],
  });
  await store.upsertPageMany(U1, [p2b]);
  docs = await db.collection('mm_embeddings').find({ userId: U1, slug: 'beta-project' }).toArray();
  eq(docs.length, 1, 'changed text replaces the doc, never duplicates');
  const alpha = await db.collection('mm_embeddings').findOne({ userId: U1, slug: 'alpha-team' });
  const beta = await db.collection('mm_embeddings').findOne({ userId: U1, slug: 'beta-project' });
  ok(alpha.vector.join() !== beta.vector.join(), 'different pages carry different vectors');
});

test('embedding store: userId isolation — U2 never sees U1 embeddings', async () => {
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const docs = await db.collection('mm_embeddings').find({ userId: 'bbbbbbbbbbbbbbbb' }).toArray();
  eq(docs.length, 0, 'U2 has no embedding docs');
  const vs = vectorSearchMod.createMongoVectorSearch({ db, embedder: store });
  const hits = await vs.query('planning sessions', 5, { userId: 'bbbbbbbbbbbbbbbb' });
  eq(hits.length, 0, 'vector search scoped to U2 returns nothing');
});

// ── B. VECTOR SEARCH ADAPTER ────────────────────────────────────────────────

test('vector search: returns ranked hits, correct ordering by constructed vectors', async () => {
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const vs = vectorSearchMod.createMongoVectorSearch({ db, embedder: store });
  // Constructed vectors with known geometry: exact, orthogonal, opposite.
  // The hash-based fake embedder gives arbitrary directions, so the ranking
  // is built from vectors WE chose, not from hash luck.
  const mk = (slug, vec) =>
    db
      .collection('mm_embeddings')
      .updateOne(
        { userId: U1, slug },
        { $set: { userId: U1, slug, model: FAKE_MODEL, vector: vec, text: slug } },
        { upsert: true },
      );
  await mk('exact-match', [1, 0, 0]);
  await mk('orthogonal', [0, 1, 0]);
  await mk('opposite', [-1, 0, 0]);
  const brokenDir = {
    model: FAKE_MODEL,
    async embed() {
      return [1, 0, 0];
    },
    status: () => ({}),
  };
  const hits = await vs.query('direction probe', 10, { userId: U1, embedderOverride: brokenDir });
  const byId = Object.fromEntries(hits.map((h) => [h.id, h]));
  ok(
    byId['exact-match'] && byId['orthogonal'] && byId['opposite'],
    'all three constructed vectors returned',
  );
  ok(hits[0].id === 'exact-match', 'the parallel vector ranks first');
  ok(Math.abs(byId['exact-match'].score - 1) < 1e-9, 'cosine of parallel vectors is 1');
  ok(Math.abs(byId['orthogonal'].score) < 1e-9, 'cosine of orthogonal vectors is 0');
  ok(hits[hits.length - 1].id === 'opposite', 'the anti-parallel vector ranks last');
  ok(Math.abs(byId['opposite'].score + 1) < 1e-9, 'cosine of opposite vectors is -1');
  await db
    .collection('mm_embeddings')
    .deleteMany({ userId: U1, slug: { $in: ['exact-match', 'orthogonal', 'opposite'] } });
  for (const h of hits) {
    ok(typeof h.score === 'number' && h.score >= -1 && h.score <= 1, 'score is a cosine in [-1,1]');
  }
  for (let i = 1; i < hits.length; i++) {
    ok(hits[i - 1].score >= hits[i].score, 'sorted best-first');
  }
});

test('vector search: determinism — same index state, byte-identical ranking, stable tie-break', async () => {
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const vs = vectorSearchMod.createMongoVectorSearch({ db, embedder: store });
  const a = await vs.query('planning sessions alpha', 5, { userId: U1 });
  const b = await vs.query('planning sessions alpha', 5, { userId: U1 });
  eq(JSON.stringify(a), JSON.stringify(b), 'byte-identical ranking across runs');
  // Stable tie-break: two pages with IDENTICAL vectors must come out in a
  // deterministic (slug-ascending) order every run.
  const tieStore = embeddingsMod.createEmbeddingStore({ db, enabled: false });
  tieStore.model = 'tie-model';
  const v = [0.5, 0.5, 0.5];
  await db
    .collection('mm_embeddings')
    .updateOne(
      { userId: U1, slug: 'tie-zulu' },
      { $set: { userId: U1, slug: 'tie-zulu', model: 'tie-model', vector: v, text: 'tie' } },
      { upsert: true },
    );
  await db
    .collection('mm_embeddings')
    .updateOne(
      { userId: U1, slug: 'tie-alpha' },
      { $set: { userId: U1, slug: 'tie-alpha', model: 'tie-model', vector: v, text: 'tie' } },
      { upsert: true },
    );
  const q = () =>
    vs.query('planning sessions alpha', 10, {
      userId: U1,
      embedderOverride: {
        model: 'tie-model',
        async embed() {
          return [0.5, 0.5, 0.5];
        },
        status: () => ({}),
      },
    });
  const t1 = await q();
  const t2 = await q();
  eq(JSON.stringify(t1), JSON.stringify(t2), 'tied ranking byte-identical across runs');
  // The tie is among the constructed identical vectors (the hash-embedded
  // pages have arbitrary, distinct scores); among THOSE, slug order decides.
  const tied = t1.filter((h) => ['tie-alpha', 'tie-zulu'].includes(h.id));
  eq(
    tied.map((h) => h.id),
    ['tie-alpha', 'tie-zulu'],
    'equal scores tie-break by slug ascending (tie-alpha before tie-zulu)',
  );
  ok(
    tied.length === 2 && Math.abs(tied[0].score - tied[1].score) < 1e-12,
    'the two tied vectors carry identical scores',
  );
  await db
    .collection('mm_embeddings')
    .deleteMany({ userId: U1, slug: { $in: ['tie-alpha', 'tie-zulu'] } });
});

test('vector search: limit respected; degrade-not-throw on embed failure', async () => {
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const vs = vectorSearchMod.createMongoVectorSearch({ db, embedder: store });
  const hits = await vs.query('planning sessions alpha', 2, { userId: U1 });
  ok(hits.length <= 2, 'limit respected');
  // Broken embedder: the adapter must not throw; it returns [].
  const broken = vectorSearchMod.createMongoVectorSearch({
    db,
    embedder: {
      model: 'x',
      async embed() {
        throw new Error('endpoint down');
      },
      status: () => ({ state: 'down' }),
    },
  });
  const degraded = await broken.query('anything', 5, { userId: U1 });
  eq(degraded, [], 'embed failure degrades to no semantic hits, never throws');
});

// ── C. INJECTION + CONFIG GATING (through createMcpTools) ───────────────────

test('gating: toggle OFF (no embedder injected) -> keyword-only, semantic_search_enabled=false, no throw', async () => {
  await s.upsertPage(U1, page());
  await s.appendRow(U1, lessonRow());
  const tools = mcpTools.createMcpTools({ store: s }); // no vectorSearch, no embedder
  const res = await tools.search_work_graph({ userId: U1, query: 'planning sessions' });
  eq(res.semantic_search_enabled, false, 'flag reports semantic leg off');
  ok(res.hits.length >= 1, 'keyword leg still works');
  ok(
    res.hits.every((h) => h.matched_via === 'keyword'),
    'every hit is keyword-only',
  );
});

test('gating: unreachable endpoint -> keyword-only, no throw, flag false', async () => {
  // Port 1 on 127.0.0.1: nothing listens; every embed call fails fast.
  const brokenEmbedder = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: 'http://127.0.0.1:1/v1/embeddings',
    model: FAKE_MODEL,
    timeoutMs: 500,
  });
  const vs = vectorSearchMod.createMongoVectorSearch({ db, embedder: brokenEmbedder });
  const tools = mcpTools.createMcpTools({ store: s, vectorSearch: vs, embedder: brokenEmbedder });
  const res = await tools.search_work_graph({ userId: U1, query: 'planning sessions' });
  eq(res.semantic_search_enabled, false, 'flag reports the degraded semantic leg');
  ok(res.hits.length >= 1, 'keyword leg still works');
  ok(
    res.hits.every((h) => h.matched_via === 'keyword'),
    'degraded to keyword-only',
  );
});

test('gating: enabled embedder + vectors -> semantic leg live, flag true, matched_via includes semantic', async () => {
  // Constructed geometry, fully isolated: a dedicated slug with NO keyword
  // overlap (the query cannot match it by token overlap, so a semantic hit
  // can ONLY come from the vector leg), a query vector parallel to the
  // stored vector, and a deterministic embedder override so the query
  // embedding does not depend on the stub's hash output.
  const QV = [1, 0, 0];
  const C3_SLUG = 'c3-semantic-page';
  await db.collection('mm_embeddings').updateOne(
    { userId: U1, slug: C3_SLUG },
    {
      $set: {
        userId: U1,
        slug: C3_SLUG,
        model: FAKE_MODEL,
        vector: QV,
        text: 'zeta kappa omega',
      },
    },
    { upsert: true },
  );
  // The semantic leg is scoped to candidate documents: the slug needs a page
  // projection to be projectable as a hit. An ATTESTED row lifts its
  // rankWeight to 1.0 so the RRF rank-1 semantic contribution is unambiguous
  // (alpha-team's rank-3 semantic contribution cannot out-rank it).
  await s.upsertPage(
    U1,
    page({
      slug: C3_SLUG,
      name: 'Zeta Kappa Omega',
      facts: [{ text: 'zeta kappa omega.', provenance: { type: 'inferred' } }],
    }),
  );
  await s.appendRow(
    U1,
    lessonRow({
      id: 'e68a000000c3',
      conv: 'conv-2026-00c3',
      entity: {
        name: 'Zeta Kappa Omega',
        type: 'project',
        slug: C3_SLUG,
        scope: 'collaboration',
        keywords: ['zeta'],
      },
      lesson: 'Zeta kappa omega is a synthetic fixture page.',
      attested: true,
      provenance: { type: 'attested' },
    }),
  );
  const deterministicEmbedder = {
    model: FAKE_MODEL,
    async embed() {
      return QV;
    },
    status: () => ({ enabled: true, state: 'ready' }),
  };
  const store = embeddingsMod.createEmbeddingStore({
    db,
    enabled: true,
    baseUrl: `http://127.0.0.1:${stubPort}/v1/embeddings`,
    model: FAKE_MODEL,
  });
  const vs = vectorSearchMod.createMongoVectorSearch({ db, embedder: store });
  // The deterministic override rides on the ctx of each query call; the
  // adapter is wrapped so search_work_graph's (query, limit) call carries it.
  const vsWrapped = {
    query: (q, l) => vs.query(q, l, { userId: U1, embedderOverride: deterministicEmbedder }),
    status: vs.status,
  };
  const tools = mcpTools.createMcpTools({ store: s, vectorSearch: vsWrapped, embedder: store });
  const res = await tools.search_work_graph({
    userId: U1,
    query: 'planning sessions alpha',
    limit: 10,
  });
  const c3row = (await s.listRows(U1, {})).find((r) => r.id === 'e68a000000c3');
  ok(c3row && c3row.attested === true, 'the fixture row is stored attested');
  eq(res.semantic_search_enabled, true, 'flag reports the semantic leg on');
  ok(res.hits.length >= 1, 'hits returned');
  // What the card requires, stated at the level the card can actually bind:
  //   1. the semantic leg is live and the flag reports it;
  //   2. the parallel-vector page is the rank-1 hit of the SEMANTIC leg
  //      (the adapter's own ranking, checked directly below);
  //   3. it surfaces as a semantic-only hit (no keyword overlap possible).
  // Top-HIT placement across BOTH legs is NOT asserted: raw RRF sums of
  // weight/(k+rank+1) are structurally dual-leg-favouring (alpha-team also
  // matches the keyword leg, collecting a second rank-1-sized contribution
  // that outranks any single-leg rank-1 contribution at k=60), and no card
  // in this epic requires a single-leg exact hit to beat a dual-leg page.
  // Asserting it here would codify a fusion-policy change that belongs on
  // its own card, not smuggled in through a test.
  const idxC3 = res.hits.findIndex((h) => h.slug === C3_SLUG);
  ok(idxC3 !== -1, 'the parallel-vector page is in the hits');
  eq(
    res.hits[idxC3].matched_via,
    'semantic',
    'the hit is semantic-only (no keyword overlap possible)',
  );
  // The semantic leg itself ranked the parallel-vector page FIRST.
  const semHits = await vsWrapped.query('planning sessions alpha', 10);
  eq(semHits[0] && semHits[0].id, C3_SLUG, 'the adapter ranks the parallel-vector page first');
  await db.collection('mm_embeddings').deleteOne({ userId: U1, slug: C3_SLUG });
});

// ── D. RRF FUSION CORRECTNESS (core/search.js, injected legs) ───────────────

test('RRF fusion: a page strong on BOTH legs outranks a page strong on one', async () => {
  const documents = {
    'both-page': {
      slug: 'both-page',
      name: 'Both Page',
      keywords: ['planning'],
      summary: 'planning',
      lifecycle: 'confirmed',
    },
    'sem-only': {
      slug: 'sem-only',
      name: 'Sem Only',
      keywords: [],
      summary: '',
      lifecycle: 'confirmed',
    },
    'kw-only': {
      slug: 'kw-only',
      name: 'Kw Only',
      keywords: ['planning'],
      summary: 'planning sessions',
      lifecycle: 'confirmed',
    },
  };
  // Semantic leg ranks both-page first; keyword leg ranks kw-only first and
  // both-page second (sem-only is absent from the keyword leg).
  const semantic = [
    { id: 'both-page', score: 0.9 },
    { id: 'sem-only', score: 0.8 },
  ];
  const keyword = [
    { id: 'kw-only', score: 3 },
    { id: 'both-page', score: 2 },
  ];
  const out = await searchMod.hybridSearch(
    { query: 'planning sessions', limit: 10 },
    {
      documents,
      vectorSearch: async () => semantic,
      keywordSearch: async () => keyword,
    },
  );
  eq(out.hits[0].slug, 'both-page', 'the page strong on BOTH legs ranks first');
  eq(out.hits[0].matched_via, 'semantic+keyword', 'both-page matched via both legs');
  // Both single-leg pages sit at rank 1 of their own leg, so they tie on RRF
  // score; the dual-leg page (rank 1 + rank 2) must beat BOTH of them.
  const idxBoth = out.hits.findIndex((h) => h.slug === 'both-page');
  const idxSem = out.hits.findIndex((h) => h.slug === 'sem-only');
  const idxKw = out.hits.findIndex((h) => h.slug === 'kw-only');
  ok(idxBoth < idxSem && idxBoth < idxKw, 'the dual-leg page ranks above both single-leg pages');
  // Determinism: identical inputs -> byte-identical output.
  const out2 = await searchMod.hybridSearch(
    { query: 'planning sessions', limit: 10 },
    { documents, vectorSearch: async () => semantic, keywordSearch: async () => keyword },
  );
  eq(JSON.stringify(out), JSON.stringify(out2), 'fusion is deterministic');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b68_eval, close stub server, print db list AFTER', async () => {
  await db.dropDatabase();
  if (stubServer) await new Promise((r) => stubServer.close(r));
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b68_eval is gone');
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
