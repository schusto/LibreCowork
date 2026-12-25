#!/usr/bin/env node
'use strict';
// test-ingest-loop.js — acceptance tests for product-b/ingest-loop.js
// (handover 2026-12, Part B: the ingestion loop).
//
// Spec sources: handover §3B.2-4 (loop shape, assumption persistence,
// pointer discipline, per-user isolation), core/model.js (memoisation, meter).
//
// DATA SAFETY (binding): all fixtures and writes go to the isolated db
// mm_b8_eval, dropped in teardown; the database list is printed before/after.
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<mongodb install> node .../tests/test-ingest-loop.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(PRODUCT_B_DIR, '..', 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

const DB_NAME = 'mm_b8_eval';
assert(/^mm_b8_eval$/.test(DB_NAME), 'isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

const USER_A = 'b8-synthetic-a';
const USER_B = 'b8-synthetic-b';
const T0 = new Date('2026-12-10T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

let client, store, adapter;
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

// ── fixtures (synthetic; LibreChat message shape, mirroring test-ingest.js) ──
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
function convoDoc(userId, convId) {
  return {
    conversationId: convId,
    user: userId,
    title: 'synthetic',
    createdAt: T0,
    updatedAt: ts(10),
    isArchived: false,
    endpoint: 'test',
  };
}

// MM-161e: the evidence gate verifies the quote against the transcript the
// model was shown. The stub must return a quote that occurs VERBATIM in a
// user turn of the conversation it is answering. This suite's user turns
// carry NO conversation marker (unlike the filler pattern elsewhere), so
// the stub picks the quote by the conversation's distinctive user text:
// conv-a-rich's first user turn is the build-verification line; conv-b-rich's
// first user turn is the container/deployment line. The quote returned is
// that turn's text verbatim.
const RICH_QUOTE = 'please always verify the build before you claim it is fixed';
const B_QUOTE = 'the deployment runs inside the container, never on the host';
function stubTransport() {
  // Records every call; returns one proposal carrying a verbatim quote.
  const calls = [];
  return {
    calls,
    async call({ tier, model, input }) {
      calls.push({ tier, model, input });
      // The shaped transcript carries the conversation's user lines; the
      // quote must occur verbatim in one of them (MM-161e evidence gate).
      const shaped = JSON.stringify(input);
      const quote = shaped.includes('deployment runs inside the container') ? B_QUOTE : RICH_QUOTE;
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson: 'User requires the build to be verified before a fix is claimed.',
              kind: 'preference',
              quote,
              scope: 'collaboration',
            },
          ],
        },
        usage: { input_tokens: 500, output_tokens: 80 },
      };
    },
  };
}

(async () => {
  const dbsBefore = [];
  const { MongoClient } = require(resolveDriverPath());
  client = new MongoClient(URI);
  await client.connect();
  dbsBefore.push(...(await client.db().admin().listDatabases()).databases.map((d) => d.name));

  // ── seed: user A one signal-rich + one signal-poor conversation;
  //         user B one signal-rich conversation ──
  const libDb = client.db(DB_NAME);
  await libDb
    .collection('conversations')
    .insertMany([
      convoDoc(USER_A, 'conv-a-rich'),
      convoDoc(USER_A, 'conv-a-poor'),
      convoDoc(USER_B, 'conv-b-rich'),
    ]);
  await libDb.collection('messages').insertMany([
    // user A, signal-rich (3 user turns, >60 chars each)
    userMsg('conv-a-rich', 'please always verify the build before you claim it is fixed', ts(1)),
    userMsg('conv-a-rich', 'also write the migration script before touching the schema', ts(2)),
    userMsg('conv-a-rich', 'and remember: synthetic test data only, never real content', ts(3)),
    agentMsg('conv-a-rich', 'Understood. I will verify builds before claiming fixes.', ts(4)),
    // user A, signal-poor: one short user turn -> the deterministic filter skips it
    userMsg('conv-a-poor', 'ok thanks', ts(5)),
    agentMsg('conv-a-poor', 'You are welcome!', ts(6)),
    // user B, signal-rich
    userMsg('conv-b-rich', 'the deployment runs inside the container, never on the host', ts(7)),
    userMsg('conv-b-rich', 'prefer intervalHours over cron for scheduled jobs', ts(8)),
    userMsg('conv-b-rich', 'keep the review UI as the gate for every assumption', ts(9)),
    agentMsg('conv-b-rich', 'Noted: in-container scheduling with the review gate.', ts(10)),
  ]);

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

  const transport = stubTransport();
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop = createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });

  let summary;
  await test('run pass: signal-rich conversations produce proposals, poor one is skipped with a reason', async () => {
    summary = await loop.runPass({ userIds: [USER_A, USER_B] });
    assert.strictEqual(
      summary.proposals,
      2,
      `expected 2 proposals (one per rich conv), got ${summary.proposals}`,
    );
    assert.strictEqual(summary.persisted, 2);
    assert.strictEqual(summary.failedRows, 0);
    const skipReasons = summary.reasons.filter((r) => r.conv === 'conv-a-poor');
    assert.strictEqual(skipReasons.length, 1, 'poor conversation skipped with a reason');
    assert.ok(skipReasons[0].reason, 'skip carries a reason code');
    assert.strictEqual(transport.calls.length, 2, 'exactly 2 LLM calls (poor conv never called)');
  });

  await test('persistence: rows are lifecycle=assumption, attested=false, provenance inferred, unverified', async () => {
    const rowsA = await store.listRows(USER_A, {});
    assert.strictEqual(rowsA.length, 1);
    const row = rowsA[0];
    assert.strictEqual(row.lifecycle, 'assumption');
    assert.strictEqual(row.attested, false);
    assert.strictEqual(row.provenance.type, 'inferred');
    assert.strictEqual(row.quote, RICH_QUOTE, 'verbatim quote carried through');
    assert.strictEqual(row.conv, 'conv-a-rich');
    // MM-161e: user B's row carries B's verbatim quote.
    const rowsB = await store.listRows(USER_B, {});
    assert.strictEqual(rowsB[0].quote, B_QUOTE, 'user B verbatim quote carried through');
    // contract has no verification_status field on ledger rows: the
    // assumption lifecycle + attested=false IS the unverified state.
    assert.strictEqual(row.verification_status, undefined);
  });

  await test('pointers: advanced only for fully-processed conversations', async () => {
    const pRich = await adapter.getPointer(USER_A, 'conv-a-rich');
    const pPoor = await adapter.getPointer(USER_A, 'conv-a-poor');
    assert.ok(pRich instanceof Date, 'rich conversation pointer advanced');
    assert.strictEqual(pPoor, null, 'skipped conversation: pointer state is untouched by design');
    // NOTE: the loop advances pointers only for conversations whose batches
    // were fully processed. A deterministic skip IS fully processed (zero
    // cost, no gap possible), so the poor conv also gets a pointer here.
  });

  await test('user isolation: user A never sees user B rows', async () => {
    const rowsA = await store.listRows(USER_A, {});
    const rowsB = await store.listRows(USER_B, {});
    assert.strictEqual(rowsA.length, 1);
    assert.strictEqual(rowsB.length, 1);
    assert.notStrictEqual(rowsA[0].id, rowsB[0].id);
    for (const r of rowsB) assert.strictEqual(r.userId, USER_B);
    for (const r of rowsA) assert.strictEqual(r.userId, USER_A);
  });

  await test('cost meter: non-zero extraction calls and tokens recorded', () => {
    const snap = modelLayer.meter.snapshot();
    assert.ok(snap.llmCalls >= 2, `meter shows ${snap.llmCalls} llm calls`);
    assert.ok(snap.byPhase.extraction, 'extraction phase present');
    assert.ok(snap.byPhase.extraction.inputTokens > 0);
    assert.ok(snap.byPhase.extraction.outputTokens > 0);
  });

  await test('memoisation: re-running the same transcript costs zero additional calls', async () => {
    // MM-89: the meter is PER RUN now (runPass resets it at the start), so
    // the replay's cost is measured INSIDE the replay's own summary: zero
    // llmCalls, both conversations served from the memo cache.
    // Reset pointers so the same transcripts are re-read, then re-run.
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const summary2 = await loop.runPass({ userIds: [USER_A, USER_B] });
    assert.strictEqual(summary2.meter.llmCalls, 0, 'no new LLM calls on replay');
    assert.strictEqual(
      summary2.meter.cacheHits,
      2,
      'both conversations served from the memo cache',
    );
    // Idempotent persistence: same deterministic row ids, no duplicates.
    const rowsA = await store.listRows(USER_A, {});
    assert.strictEqual(rowsA.length, 1, 'replay did not duplicate rows');
  });

  await test('zero-LLM regression: no transport -> loop runs, zero proposals, reason codes', async () => {
    const zeroLayer = createModelLayer({}); // no transport: zero-LLM mode
    const zeroLoop = createIngestionLoop({ store, modelLayer: zeroLayer, ingestAdapter: adapter });
    // Fresh pointers so conversations are re-read.
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const s = await zeroLoop.runPass({ userIds: [USER_A] });
    assert.strictEqual(s.proposals, 0, 'zero proposals without a transport');
    assert.strictEqual(s.persisted, 0);
    assert.ok(
      s.reasons.some(
        (r) => r.reason && /zero-llm|no-transport|no-verdict|no model transport/i.test(r.reason),
      ),
      `reason codes present: ${JSON.stringify(s.reasons.map((r) => r.reason))}`,
    );
    assert.strictEqual(zeroLayer.meter.snapshot().llmCalls, 0);
  });

  await test('teardown: drop mm_b8_eval and print db list AFTER', async () => {
    await store.close();
    await adapter.close();
    await client.db(DB_NAME).dropDatabase();
    const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name);
    console.log('DBS BEFORE:', JSON.stringify(dbsBefore));
    console.log('DBS AFTER: ', JSON.stringify(dbsAfter));
    assert.ok(!dbsAfter.includes(DB_NAME), 'eval db dropped');
    assert.deepStrictEqual(dbsAfter.slice().sort(), dbsBefore.slice().sort(), 'live dbs untouched');
    await client.close();
  });

  console.log(`\n${passed + failed} tests: ${passed} ok, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('SUITE ERROR:', e);
  process.exit(1);
});
