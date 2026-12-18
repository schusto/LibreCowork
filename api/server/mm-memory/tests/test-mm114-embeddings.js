#!/usr/bin/env node
'use strict';
// test-mm114-embeddings.js — MM-114: the ingestion path populates
// mm_embeddings. Before MM-114 only the resolve-driven republishPage
// (product-b/mcp-tools.js) wrote vectors best-effort; the nightly/CLI paths
// never did, so mm_embeddings stayed empty and MM-112's semantic candidate
// leg was dormant. The fix under test:
//   a. republishPageSeeAlso(store, userId, slug, allRows, embedder): after
//      store.upsertPage, the embedder's upsertPage runs best-effort
//      (mcp-tools.js discipline: an endpoint failure never fails the
//      republish; the page keeps its old vector or none). No embedder
//      argument = today's behaviour byte-identical.
//   b. ingest-loop: the MM-110 surgical republish block passes its embedder
//      (injected via the `embedder` option) through to republishPageSeeAlso.
//   c. scripts/mm-admin.js `embed`: config-gated vector backfill core
//      (embed()): disabled config => null (the subcommand exits 2, loud);
//      enabled => upsertPageMany per user, idempotent.
//
// STUBBED embedder only for cases 1-4 and the stub-level half of 5: the
// live embedding endpoint is NEVER called. Case 5's real-store half uses
// the REAL createEmbeddingStore with globalThis.fetch stubbed to return
// canned vectors (embeddings.js calls global fetch, no fetchImpl option).
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm114_eval, dropped before and after with the database list asserted
// before/after. Synthetic data only (C8 gate).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm114-embeddings.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const republishMod = require(path.join(PRODUCT_B_DIR, 'republish.js'));
const embeddingsMod = require(path.join(PRODUCT_B_DIR, 'embeddings.js'));
const { buildSeeAlso, mergeSeeAlso } = require(path.join(MM_DIR, 'core', 'see-also.js'));

const DB_NAME = 'mm_mm114_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm114_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm114-synthetic-user';
const CONV = 'mm114-conv-1';

// ── fixtures (test-mm110 pattern) ───────────────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      conv: CONV,
      date: '2026-12-20',
      entity: {
        name: 'Alpha Team',
        type: 'project',
        slug: 'alpha-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Synthetic lesson about planning cadence.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

function sharedLessonRow(slug, name, lesson, over) {
  return lessonRow(
    Object.assign(
      {
        entity: { name, type: 'project', slug, scope: 'collaboration', keywords: ['planning'] },
        lesson,
      },
      over || {},
    ),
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
      facts: [{ text: 'Synthetic lesson about planning cadence.' }],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

function seedFixture(store) {
  return (async () => {
    await store.appendRow(USER, lessonRow({ id: 'b11400000001' }));
    await store.appendRow(
      USER,
      sharedLessonRow('beta-project', 'Beta Project', 'Synthetic lesson about budget review.', {
        id: 'b11400000002',
      }),
    );
    await store.appendRow(
      USER,
      sharedLessonRow('zeta-team', 'Zeta Team', 'Synthetic lesson about staffing plans.', {
        id: 'b11400000003',
      }),
    );
    await store.upsertPage(USER, page({ slug: 'alpha-team', name: 'Alpha Team' }));
    await store.upsertPage(
      USER,
      page({
        slug: 'beta-project',
        name: 'Beta Project',
        facts: [{ text: 'Synthetic lesson about budget review.' }],
        front_matter: { title: 'Beta Project', scope: 'collaboration', links: [] },
      }),
    );
    await store.upsertPage(
      USER,
      page({
        slug: 'zeta-team',
        name: 'Zeta Team',
        // MM-124: the lifecycle stamp is now DERIVED from the live rows.
        // The zeta-team row is 'confirmed' (the lessonRow fixture default),
        // so the derived stamp is 'confirmed'; seeding it keeps case 3's
        // byte-identical contract honest (the derivation is the documented
        // new behaviour, not a regression).
        lifecycle: 'confirmed',
        facts: [{ text: 'Synthetic lesson about staffing plans.' }],
        front_matter: { title: 'Zeta Team', scope: 'collaboration', links: [] },
      }),
    );
  })();
}

// ── stub embedder (the live endpoint is NEVER called) ───────────────────────

function stubEmbedder(opts = {}) {
  const rec = [];
  const stub = {
    enabled: true,
    async upsertPage(userId, p) {
      rec.push({ userId, slug: p && p.slug, page: p });
      if (opts.failNext) {
        opts.failNext = false;
        throw new Error('stub endpoint failure');
      }
      return { slug: p && p.slug, text: '', vector: [0.1, 0.2] };
    },
    async upsertPageMany(userId, pages) {
      const out = [];
      for (const p of pages || []) out.push(await stub.upsertPage(userId, p));
      return out;
    },
  };
  return { stub, rec };
}

// ── tiny test harness (test-mm108 pattern) ──────────────────────────────────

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

// ── MM-114 follow-up: baseUrl normalization (the live 404) ─────────────────
//
// The yaml supplies the BASE ('http://host.docker.internal:9000/v1'); the
// store POSTs it verbatim unless normalized. Live run 2026-12-16: 295/295
// pages failed with HTTP 404 because the base URL was POSTed without
// '/embeddings'. The store now accepts both forms.

test('baseUrl normalization: base form gets /embeddings appended, full form kept', async () => {
  const { createEmbeddingStore } = require('../product-b/embeddings.js');
  // A minimal db stub: createEmbeddingStore requires a collection()-shaped
  // handle at construction, but embed() never touches it.
  const dbStub = { collection: () => ({}) };
  const fromBase = createEmbeddingStore({ db: dbStub, enabled: true, baseUrl: 'http://x:9000/v1' });
  const fromFull = createEmbeddingStore({
    db: dbStub,
    enabled: true,
    baseUrl: 'http://x:9000/v1/embeddings',
  });
  const fromBaseSlash = createEmbeddingStore({
    db: dbStub,
    enabled: true,
    baseUrl: 'http://x:9000/v1/',
  });
  const captured = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    captured.push(String(url));
    return { ok: true, json: async () => ({ data: [{ embedding: [0.1, 0.2] }] }) };
  };
  try {
    await fromBase.embed('t');
    await fromFull.embed('t');
    await fromBaseSlash.embed('t');
  } finally {
    globalThis.fetch = realFetch;
  }
  eq(captured, [
    'http://x:9000/v1/embeddings',
    'http://x:9000/v1/embeddings',
    'http://x:9000/v1/embeddings',
  ]);
});

// ── lifecycle ───────────────────────────────────────────────────────────────

let client,
  s,
  dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_mm114_eval', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  await seedFixture(s);
});

// ── case 1: republishPageSeeAlso with embedder records one upsertPage ──────

test('case 1: republishPageSeeAlso(store, uid, slug, rows, embedder) records one upsertPage', async () => {
  const { stub, rec } = stubEmbedder();
  const allRows = await s.listRows(USER, {});
  const r = await republishMod.republishPageSeeAlso(s, USER, 'alpha-team', allRows, stub);
  ok(r && r.slug === 'alpha-team', 'returns {slug, links, edges}');
  eq(rec.length, 1, 'stub recorded exactly one upsertPage');
  eq(rec[0].slug, 'alpha-team', 'the recorded slug is the republished page');
  eq(rec[0].userId, USER, 'the recorded userId is the caller user');
  // The embedded page is the PROJECTED page (carries the fresh see_also),
  // not the pre-projection page: the vector text is computed after the
  // projection write. (This fixture seeds no cooccur rows, so the derived
  // list may be empty; the assertion is equality with the projection.)
  const allRows2 = await s.listRows(USER, {});
  const derived = buildSeeAlso(allRows2);
  // MM-115: mirror the production whitelist so the expectation matches the
  // republishPageSeeAlso projection exactly.
  const alphaDerived = derived['alpha-team'] || [];
  const expected = mergeSeeAlso(
    rec[0].page,
    alphaDerived,
    'alpha-team',
    new Set(alphaDerived.map((e) => `${e.type}|${e.to}`)),
  );
  eq(rec[0].page.see_also, expected, 'the embedded page carries the projected see_also');
  const stored = await s.getPage(USER, { slug: 'alpha-team' });
  eq(stored.see_also, expected, 'the stored page matches the projection');
});

// ── case 2: best-effort — embedder throws, republish still returns ─────────

test('case 2: embedder.upsertPage throws -> republish returns normally, result intact', async () => {
  const { stub, rec } = stubEmbedder({ failNext: true });
  const allRows = await s.listRows(USER, {});
  let threw = false;
  let r = null;
  try {
    r = await republishMod.republishPageSeeAlso(s, USER, 'beta-project', allRows, stub);
  } catch (_e) {
    threw = true;
  }
  ok(!threw, 'republishPageSeeAlso must NOT throw on an embedder failure');
  ok(r && r.slug === 'beta-project', 'result {slug, links, edges} intact');
  ok(Array.isArray(r.links), 'links is an array');
  eq(typeof r.edges, 'number', 'edges is a number');
  eq(rec.length, 1, 'the failing call was still attempted once');
  // The projection survived: the page write happened BEFORE the embed call.
  const stored = await s.getPage(USER, { slug: 'beta-project' });
  ok(stored && stored.see_also, 'page projection persisted despite the embedder failure');
});

// ── case 3: no embedder argument — stub never called ────────────────────────

test('case 3: no embedder argument -> byte-identical old behaviour, stub never called', async () => {
  const { stub: _stub, rec } = stubEmbedder();
  const allRows = await s.listRows(USER, {});
  const before = await s.getPage(USER, { slug: 'zeta-team' });
  const beforeJson = JSON.stringify(before);
  const r = await republishMod.republishPageSeeAlso(s, USER, 'zeta-team', allRows);
  ok(r && r.slug === 'zeta-team', 'returns the normal result');
  eq(rec.length, 0, 'the stub must never be called without an embedder argument');
  const after = await s.getPage(USER, { slug: 'zeta-team' });
  // Idempotent re-projection over unchanged state: byte-identical page.
  eq(JSON.stringify(after), beforeJson, 'page byte-identical (old behaviour unchanged)');
});

// ── case 4: ingest-loop MM-110 path passes the injected embedder ───────────

test('case 4: ingest-loop MM-110 republish block passes the injected embedder', async () => {
  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
  const { stub, rec } = stubEmbedder();
  const fakeAdapter = {
    listUserIds: async () => [USER],
    readConversations: async () => [],
    advancePointers: async () => {},
    proposeLessons: async () => [],
  };
  const loop = createIngestionLoop({
    store: s,
    ingestAdapter: fakeAdapter,
    passes: { linkGrowth: true },
    embedder: stub, // injected: the loop must pass it to republishPageSeeAlso
  });
  const summary = await loop.runPass({ userId: USER });
  ok(
    Array.isArray(summary.linkGrowth) && summary.linkGrowth.length === 1,
    `linkGrowth ran, got ${JSON.stringify(summary.linkGrowth)}`,
  );
  ok(summary.republished && summary.republished.ok >= 1, 'MM-110 republish ran');
  eq(summary.republished.failed, [], 'no republish failures');
  // The touched slugs (alpha/beta/zeta per the fixture) were each embedded
  // exactly once by the loop's surgical republish.
  const slugs = rec.map((r) => r.slug).sort();
  eq(slugs, ['alpha-team', 'beta-project', 'zeta-team'], 'every touched slug embedded once');
});

// ── case 5a: backfill idempotence at the stub level ─────────────────────────

test('case 5a: embed core twice (republishAllPages + embedder) -> same slugs, no duplicates', async () => {
  const { stub, rec } = stubEmbedder();
  await republishMod.republishAllPages(s, USER, stub);
  const first = rec.map((r) => r.slug).sort();
  rec.length = 0;
  await republishMod.republishAllPages(s, USER, stub);
  const second = rec.map((r) => r.slug).sort();
  eq(second, first, 'second run records the same slugs');
  eq(first, ['alpha-team', 'beta-project', 'zeta-team'], 'all three seeded pages embedded');
});

// ── case 5b: REAL createEmbeddingStore + stubbed fetch: replace, not dup ───

test('case 5b: real embedding store + canned fetch -> exactly one doc per page after two runs', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (url, init) => {
    fetchCalls++;
    const body = JSON.parse(init.body);
    const text = String((body.input && body.input[0]) || '');
    // Canned deterministic vector derived from the text: same text in, same
    // vector out (that is what makes the upsert a REPLACE).
    let h = 0;
    for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [{ embedding: [(h % 1000) / 1000, 0.5, 0.25] }] }),
    };
  };
  try {
    const embedder = embeddingsMod.createEmbeddingStore({ db: s.db(), enabled: true });
    ok(embedder.enabled === true, 'store enabled');
    const pages = await s.listPages(USER, {});
    eq(pages.length, 3, 'three seeded pages');
    const r1 = await embedder.upsertPageMany(USER, pages);
    eq(r1.filter((r) => r.error).length, 0, `no errors in run 1: ${JSON.stringify(r1)}`);
    const r2 = await embedder.upsertPageMany(USER, pages);
    eq(r2.filter((r) => r.error).length, 0, `no errors in run 2: ${JSON.stringify(r2)}`);
    const docs = await s.db().collection(embeddingsMod.EMBED_COLLECTION).find({}).toArray();
    eq(docs.length, 3, `exactly one doc per page after two runs (replace, not duplicate)`);
    const slugs = docs.map((d) => d.slug).sort();
    eq(slugs, ['alpha-team', 'beta-project', 'zeta-team'], 'one doc per seeded slug');
    // Determinism: the canned vector for the same text is identical across
    // runs, so `updated` is the only field that could differ; the vector is
    // stable.
    for (const d of docs) ok(Array.isArray(d.vector) && d.vector.length === 3, 'vector stored');
    ok(fetchCalls >= 6, `endpoint called once per page per run (>=6), got ${fetchCalls}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ── case 6: embed core is config-gated (disabled => null, subcommand exits 2) ──

test('case 6: embed core with disabled config returns null (subcommand path exits 2)', async () => {
  const admin = require(path.join(MM_DIR, 'scripts', 'mm-admin.js'));
  // Disabled/absent embeddings block: resolveEmbeddingsConfig returns null,
  // the core returns null, and embedSub exits 2 with a loud stderr message.
  const out = await admin.embed({ store: s, user: USER, appConfig: { memory: { mm: {} } } });
  eq(out, null, 'disabled config => null (nothing constructed, nothing written)');
  const out2 = await admin.embed({
    store: s,
    user: USER,
    appConfig: { memory: { mm: { embeddings: { enabled: false } } } },
  });
  eq(out2, null, 'enabled:false => null');
});

test('case 6b: embed core with enabled config embeds the user pages (store-injected)', async () => {
  const admin = require(path.join(MM_DIR, 'scripts', 'mm-admin.js'));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
  });
  try {
    const out = await admin.embed({
      store: s,
      user: USER,
      appConfig: { memory: { mm: { embeddings: { enabled: true } } } },
    });
    ok(out, 'enabled config => summary object');
    eq(out.users, 1, 'one user');
    eq(out.pages, 3, 'three pages listed');
    eq(out.embedded, 3, 'three embedded');
    eq(out.failed, [], 'no failures');
    const docs = await s
      .db()
      .collection(embeddingsMod.EMBED_COLLECTION)
      .find({ userId: USER })
      .toArray();
    eq(docs.length, 3, 'still exactly one doc per page (idempotent replace)');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop the isolated db, assert the db list is unchanged', async () => {
  await client.db(DB_NAME).dropDatabase();
  await s.close();
  await client.close();
  const probe = new (require(storeMod.resolveDriverPath()).MongoClient)(URI);
  await probe.connect();
  const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await probe.close();
  eq(
    dbsAfter,
    dbsBefore.filter((n) => n !== DB_NAME),
    'db list unchanged after teardown',
  );
  console.log(`DBS AFTER: ${JSON.stringify(dbsAfter)}`);
});

// ── run ─────────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL  ${name}\n      ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
})();
