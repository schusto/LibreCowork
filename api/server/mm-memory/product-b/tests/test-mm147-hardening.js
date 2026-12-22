#!/usr/bin/env node
'use strict';
// test-mm147-hardening.js — MM-147 hardening: decouple the embedder from the
// per-row publish-on-ingest path (handover 2026-12-21-mm-147-publish-hardening).
//
// The finding (MM-148 salvage, measured): publishOnIngest passed the embedder
// INLINE into republishPage, so every persisted row did a synchronous HTTP
// fetch before the projection was stored. At bulk scale (1,398 slugs) the run
// stalled silently. The hardening: the per-row publish stores the projection
// WITHOUT the embedder (keyword-findable immediately); the vectors are filled
// by a separate idempotent pass (the run's end-of-run vector sweep, or the
// nightly `mm-admin embed` backfill).
//
// Locked here:
//   1. a run with embeddings ENABLED in config persists its row and stores the
//      page projection with ZERO inline embed fetches during the run body;
//   2. the end-of-run vector sweep embeds the run's persisted slugs once, and
//      the vector lands in mm_embeddings;
//   3. the sweep is idempotent: a replay adds no new embedding doc (upsert
//      replaces, never duplicates);
//   4. degradation honesty: a THROWING embedder during the sweep does not fail
//      the run (failedRows 0, row + projection intact, sweep recorded in
//      summary.embedSweep);
//   5. source gate: the RESOLVE-driven and nightly surgical republish paths
//      KEEP their inline embedder (bounded, single-page); only the per-row
//      ingest publish is decoupled.
//
// DATA SAFETY (binding): isolated db mm_b147h_eval only. Dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<mongodb install> node .../tests/test-mm147-hardening.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');

const MM_DIR = require('path').resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop, slugify } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
const { EMBED_COLLECTION } = require(path.join(PRODUCT_B_DIR, 'embeddings.js'));

const DB_NAME = 'mm_b147h_eval'; // isolated test db, never anything else
assert(/^mm_b147h_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

const USER = 'b147h-synthetic-user';
const T0 = new Date('2026-12-10T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// ── fixtures (synthetic) ─────────────────────────────────────────────────────
const LESSON =
  'When attempting a build verification, run the full suite first, because a partial check hides regressions.';
const SUBJECT = 'build verification hardening';

// LibreChat message shape (mirrors test-mm147-publish-on-ingest.js).
function userMsg(convId, text, when) {
  return {
    conversationId: convId,
    isCreatedByUser: true,
    sender: 'User',
    text,
    createdAt: when,
    messageId: `${convId}-u-${when.getTime()}`,
  };
}
function agentMsg(convId, text, when) {
  return {
    conversationId: convId,
    isCreatedByUser: false,
    sender: 'Test Agent',
    text: '',
    content: [{ type: 'text', text }],
    createdAt: when,
    messageId: `${convId}-a-${when.getTime()}`,
  };
}
function convoDoc(convId) {
  return {
    conversationId: convId,
    user: USER,
    title: 'synthetic',
    createdAt: T0,
    updatedAt: ts(60),
    isArchived: false,
    endpoint: 'test',
  };
}
// Signal-rich conversation fixture (>= 3 user turns, > 60 chars each — the
// deterministic filter thresholds in ingest.js).
function filler(cid, n) {
  return [
    userMsg(cid, `please always verify the build before you claim it is fixed (${cid})`, ts(n)),
    userMsg(cid, `also write the migration script before touching the schema (${cid})`, ts(n + 1)),
    userMsg(cid, `and remember: synthetic test data only, never real content (${cid})`, ts(n + 2)),
    agentMsg(cid, `Understood (${cid}).`, ts(n + 3)),
  ];
}

// Stub transport: one proposal carrying the fact, with a REAL subject so
// proposalToRow derives a stable slug (slugify(subject), no hash suffix).
function stubTransport() {
  return {
    async call({ tier, model, input }) {
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson: LESSON,
              kind: 'fact',
              quote: 'please always verify the build before you claim it is fixed',
              entity_hint: {
                name: SUBJECT,
                type: 'fact',
                scope: 'collaboration',
                subject: SUBJECT,
              },
            },
          ],
        },
        usage: { input_tokens: 400, output_tokens: 60 },
      };
    },
  };
}

// ── the fake embeddings endpoint ─────────────────────────────────────────────
// The REAL createEmbeddingStore path is exercised (that is the point: the
// sweep must go through the production upsert path), but every fetch is
// counted and answered locally. mode 'throw' simulates a dead endpoint.
let fetchCalls = 0;
let fetchMode = 'ok';
function installFakeFetch() {
  global.fetch = async (url, opts) => {
    fetchCalls++;
    if (fetchMode === 'throw') throw new Error('b147h: embeddings endpoint exploded');
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
    };
  };
}

// ── tiny test harness (same shape as the other suites) ──────────────────────
let passed = 0,
  failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

let client, store, adapter, transport;
let dbsBefore = [];

// The expected slug: proposalToRow's stable-slug rule, computed the same way
// (slugify(subject), sliced to 60).
const EXPECTED_SLUG = slugify(SUBJECT).slice(0, 60);

// Config with embeddings ENABLED: this is the shape that made MM-147's inline
// embedder ride every row. The baseUrl points nowhere; the fake fetch answers.
const CONFIG_EMBED_ENABLED = {
  memory: { mm: { embeddings: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1' } } },
};

async function runUnprocessed(config) {
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop = createIngestionLoop({
    store,
    modelLayer,
    ingestAdapter: adapter,
    config,
  });
  return loop.runPass({ userIds: [USER] });
}

(async () => {
  const { MongoClient } = require(resolveDriverPath());
  installFakeFetch();
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();

  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  adapter = createIngestAdapter({
    mongoClient: client,
    dbName: DB_NAME,
    stateDbName: DB_NAME,
    convCollection: 'conversations',
    msgCollection: 'messages',
  });
  await adapter.initState();

  await client.db(DB_NAME).collection('conversations').insertOne(convoDoc('conv-b147h-ella'));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b147h-ella', 1));

  transport = stubTransport();

  await test('1: a run with embeddings ENABLED persists the row with ZERO inline embed fetches', async () => {
    fetchCalls = 0;
    fetchMode = 'ok';
    const summary = await runUnprocessed(CONFIG_EMBED_ENABLED);
    assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
    assert.strictEqual(summary.persisted, 1, `one row persisted, got ${summary.persisted}`);
    // THE hardening: the per-row publish must not fetch. The only fetches
    // allowed in the whole run are the end-of-run sweep's (one page
    // persisted -> at most one sweep fetch). Any MORE means the inline
    // embedder rode persistRow again.
    assert.ok(
      fetchCalls <= 1,
      `run body made no inline embed fetches (only the sweep may, <=1), got ${fetchCalls}`,
    );
    // The projection exists (keyword leg finds the fact immediately).
    const page = await store.getPage(USER, { slug: EXPECTED_SLUG });
    assert.ok(page, `page projection exists for slug "${EXPECTED_SLUG}" after ingest`);
    assert.ok(
      (page.facts || []).some((f) => f.text === LESSON),
      `page facts carry the ingested lesson: ${JSON.stringify(page.facts)}`,
    );
  });

  await test('2: the end-of-run sweep embeds the run\'s persisted slugs and the vector lands', async () => {
    // The sweep runs at the END of the same runPass (after finalize).
    assert.strictEqual(fetchCalls, 1, `sweep made exactly one embed fetch, got ${fetchCalls}`);
    const emb = await client
      .db(DB_NAME)
      .collection(EMBED_COLLECTION)
      .findOne({ userId: USER, slug: EXPECTED_SLUG });
    assert.ok(emb, `mm_embeddings carries the swept page: ${EXPECTED_SLUG}`);
    assert.ok(Array.isArray(emb.vector) && emb.vector.length === 3, 'vector stored');
  });

  await test('3: the sweep is idempotent: a replay adds no new embedding doc', async () => {
    const before = await client
      .db(DB_NAME)
      .collection(EMBED_COLLECTION)
      .countDocuments({ userId: USER });
    assert.strictEqual(before, 1, `one embedding doc before replay, got ${before}`);
    // Replay the same conversation (pointers reset; the memo cache serves the
    // verdict, so no LLM cost and the row dedups -> no persist -> no sweep
    // entry; even if a sweep ran, upsert replaces, never duplicates).
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const summary = await runUnprocessed(CONFIG_EMBED_ENABLED);
    assert.strictEqual(summary.failedRows, 0, `replay run clean: ${JSON.stringify(summary.errors)}`);
    const after = await client
      .db(DB_NAME)
      .collection(EMBED_COLLECTION)
      .countDocuments({ userId: USER });
    assert.strictEqual(after, 1, `replay did not duplicate embeddings: ${after}`);
  });

  await test('4: a throwing embedder in the sweep does not fail the run', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    fetchMode = 'throw';
    const summary = await runUnprocessed(CONFIG_EMBED_ENABLED);
    assert.strictEqual(
      summary.failedRows,
      0,
      `throwing endpoint must not fail the run: ${JSON.stringify(summary.errors)}`,
    );
    assert.ok(
      !summary.errors.some((e) => /exploded/.test(e.error || '')),
      `sweep errors stay out of run errors: ${JSON.stringify(summary.errors)}`,
    );
    assert.ok(summary.embedSweep, 'summary carries the embedSweep block');
    const page = await store.getPage(USER, { slug: EXPECTED_SLUG });
    assert.ok(page, 'page projection intact despite the embedding failure');
    fetchMode = 'ok';
  });

  await test('5: source gate: the nightly surgical republish KEEPS its inline embedder', async () => {
    // The hardening is scoped to the BULK/per-row ingest path. The bounded
    // paths (republishTouchedSlugs / MM-110 surgical republish, resolve-driven
    // republish) must still pass the embedder through. Static source check:
    // republishTouchedSlugs still calls republishPageSeeAlso with the embedder.
    const src = fs.readFileSync(path.join(PRODUCT_B_DIR, 'ingest-loop.js'), 'utf8');
    const touchedBlock = src.slice(
      src.indexOf('async function republishTouchedSlugs'),
      src.indexOf('async function republishTouchedSlugs') + 3000,
    );
    assert.ok(
      /republishPageSeeAlso\(store, uid, slug, allRows, mmEmbedder\)/.test(touchedBlock),
      'republishTouchedSlugs still passes the embedder (bounded path unchanged)',
    );
    // And the per-row publish no longer constructs one inline.
    const publishBlock = src.slice(
      src.indexOf('const publishOnIngest'),
      src.indexOf('const publishOnIngest') + 2500,
    );
    assert.ok(
      !/republishPage\(store, uid, slug, ensureMmEmbedder\(\)\)/.test(publishBlock),
      'publishOnIngest no longer passes ensureMmEmbedder() inline',
    );
  });

  await test('6: teardown: drop mm_b147h_eval and print db list AFTER', async () => {
    await store.close();
    await adapter.close();
    await client.db(DB_NAME).dropDatabase();
    const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name);
    console.log('DBS AFTER: ', JSON.stringify(dbsAfter.sort()));
    assert.ok(!dbsAfter.includes(DB_NAME), 'eval db dropped');
    assert.deepStrictEqual(dbsAfter.slice().sort(), dbsBefore, 'live dbs untouched');
    await client.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
