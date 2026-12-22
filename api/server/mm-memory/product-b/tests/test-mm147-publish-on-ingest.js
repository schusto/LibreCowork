#!/usr/bin/env node
'use strict';
// test-mm147-publish-on-ingest.js — MM-147: publish page projections on
// ingest (product-b/ingest-loop.js persistRow).
//
// The problem: ingestion wrote ledger rows via store.appendRow but NEVER
// published them, so no page projection existed until a resolve or the
// nightly link pass touched the slug (measured: the Ella conversation's 14
// rows had zero page projections; correctly ingested facts were invisible
// to search and UI). Erik's ruling: as soon as a fact is identified or a
// conversation is fully ingested, publish it and create pages if necessary.
//
// Locked here:
//   1. ingesting a conversation produces page projections for its rows:
//      after the run, store.getPage returns a page for each ingested row's
//      slug, containing the row's fact (the Ella case: a fact lands and is
//      immediately retrievable via the page projection);
//   2. MM-147 HARDENING (handover 2026-12-21): the per-row publish carries
//      NO embedder. An injected spy embedder is NOT called during the run
//      body (the bulk-stall fix: the inline embedder rode every row); the
//      vector is the end-of-run sweep's job (locked in
//      test-mm147-hardening.js);
//   3. an embedder failure does NOT fail ingestion: a throwing embedder
//      still completes the run (persisted rows intact, zero failedRows);
//   4. re-ingest is idempotent: runPass twice on the same conversation
//      produces no duplicate pages and no duplicate rows;
//   5. no whole-store republish side effect: only the ingested row's slug
//      gains a page (a pre-existing unrelated page is untouched).
//
// DATA SAFETY (binding): isolated db mm_b147_eval only. Dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<mongodb install> node .../tests/test-mm147-publish-on-ingest.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop, proposalToRow, slugify } = require(
  path.join(PRODUCT_B_DIR, 'ingest-loop.js'),
);

const DB_NAME = 'mm_b147_eval'; // isolated test db, never anything else
assert(/^mm_b147_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

const USER = 'b147-synthetic-user';
const T0 = new Date('2026-12-10T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// ── fixtures (synthetic; the Ella case shape: a fact with a real subject) ──
const LESSON =
  'When attempting a build verification, run the full suite first, because a partial check hides regressions.';
const SUBJECT = 'build verification';

// LibreChat message shape (mirrors test-ingest-loop.js).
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
  const calls = [];
  return {
    calls,
    async call({ tier, model, input }) {
      calls.push({ tier, model, input });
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

// Spy embedder: records upsertPage calls; otherwise contract-shaped (the
// projection path only touches upsertPage when embedder.enabled !== false).
function spyEmbedder() {
  const calls = [];
  return {
    calls,
    enabled: true,
    async upsertPage(userId, page) {
      calls.push({ userId, slug: page && page.slug });
      return { slug: page && page.slug, text: 'synthetic', vector: [0.1, 0.2] };
    },
  };
}

function throwingEmbedder() {
  return {
    enabled: true,
    async upsertPage() {
      throw new Error('b147: embedding endpoint exploded');
    },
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
let spy1 = null; // test 1's spy: asserted in test 2 (first ingest)

// The expected slug: proposalToRow's stable-slug rule, computed the same way
// (slugify(subject), sliced to 60).
const EXPECTED_SLUG = slugify(SUBJECT).slice(0, 60);

async function runUnprocessed(embedder) {
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop = createIngestionLoop({
    store,
    modelLayer,
    ingestAdapter: adapter,
    ...(embedder !== undefined ? { embedder } : {}),
  });
  return loop.runPass({ userIds: [USER] });
}

(async () => {
  const { MongoClient } = require(resolveDriverPath());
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

  await client.db(DB_NAME).collection('conversations').insertOne(convoDoc('conv-b147-ella'));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b147-ella', 1));

  transport = stubTransport();

  await test('1: ingesting a conversation produces a page projection containing the fact', async () => {
    spy1 = spyEmbedder();
    const summary = await runUnprocessed(spy1);
    assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
    assert.strictEqual(summary.persisted, 1, `one row persisted, got ${summary.persisted}`);
    // The Ella case: the fact is IMMEDIATELY retrievable via the projection.
    const page = await store.getPage(USER, { slug: EXPECTED_SLUG });
    assert.ok(page, `page projection exists for slug "${EXPECTED_SLUG}" after ingest`);
    assert.ok(
      (page.facts || []).some((f) => f.text === LESSON),
      `page facts carry the ingested lesson: ${JSON.stringify(page.facts)}`,
    );
    // No whole-store republish side effect: exactly this slug's page exists.
    const pages = await store.listPages(USER, {});
    assert.strictEqual(pages.length, 1, `only the ingested slug has a page, got ${pages.length}`);
    assert.strictEqual(pages[0].slug, EXPECTED_SLUG);
  });

  await test('2: MM-147 hardening: the per-row publish carries NO embedder', async () => {
    // Test 1's run injected a spy embedder. MM-147 originally passed it
    // INLINE into the per-row republish (one synchronous HTTP fetch per
    // persisted row; the MM-148 salvage measured the bulk stall). The
    // hardening decouples it: the run body must make ZERO spy calls. The
    // vector path is the end-of-run sweep (test-mm147-hardening.js), which
    // builds its own embedder from the module config — an injected spy is
    // not part of the per-row publish anymore.
    assert.deepStrictEqual(
      spy1.calls,
      [],
      `no inline embedder calls in the run body: ${JSON.stringify(spy1.calls)}`,
    );
  });

  await test('3: an embedder failure does not fail ingestion (degrade, never throw)', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const summary = await runUnprocessed(throwingEmbedder());
    assert.strictEqual(
      summary.failedRows,
      0,
      `throwing embedder must not fail the run: ${JSON.stringify(summary.errors)}`,
    );
    assert.strictEqual(summary.persisted, 1, `row still persisted: ${summary.persisted}`);
    const page = await store.getPage(USER, { slug: EXPECTED_SLUG });
    assert.ok(page, 'page projection still published despite the embedder failure');
  });

  await test('4: re-ingest is idempotent: no duplicate pages, no duplicate rows', async () => {
    // Pointers reset so the SAME conversation is re-read; the memo cache
    // serves the verdict (zero LLM cost).
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const before = {
      rows: (await store.listRows(USER, {})).length,
      pages: (await store.listPages(USER, {})).length,
    };
    assert.strictEqual(before.rows, 1, `one live row before replay, got ${before.rows}`);
    assert.strictEqual(before.pages, 1, `one page before replay, got ${before.pages}`);
    const pageBefore = await store.getPage(USER, { slug: EXPECTED_SLUG });
    const summary = await runUnprocessed(spyEmbedder());
    assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
    const rowsAfter = await store.listRows(USER, {});
    const pagesAfter = await store.listPages(USER, {});
    assert.strictEqual(rowsAfter.length, 1, `replay did not duplicate rows: ${rowsAfter.length}`);
    assert.strictEqual(pagesAfter.length, 1, `replay did not duplicate pages: ${pagesAfter.length}`);
    const pageAfter = await store.getPage(USER, { slug: EXPECTED_SLUG });
    // No projection churn: same facts, same fact count (the `updated` stamp
    // legitimately moves on a republish; content must not).
    assert.deepStrictEqual(
      pageAfter.facts,
      pageBefore.facts,
      'page facts unchanged by the replay',
    );
    assert.strictEqual(pageAfter.fact_count, pageBefore.fact_count, 'fact_count unchanged');
  });

  await test('5: teardown: drop mm_b147_eval and print db list AFTER', async () => {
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
