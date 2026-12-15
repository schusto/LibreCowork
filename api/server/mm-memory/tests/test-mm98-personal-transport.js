#!/usr/bin/env node
'use strict';
// test-mm98-personal-transport.js — MM-98: the personal-learning pass must be
// able to persist a row through the REAL extraction transport.
//
// The defect: transport.js normalizes every model output proposal to
// { lesson, quote, kind, scope } and DROPS statement/subject. Worse, its
// entry filter requires a non-empty `lesson`, so statement-shaped proposals
// (the PERSONAL_OUTPUT_SHAPE asks for statement/quote/subject/scope — no
// lesson) never reach the pass at all. Every personal proposal died at
// malformed:no-subject in production (live run 2026-12-15: 0 personal rows,
// ~200 malformed:no-subject reasons across 21 conversations).
//
// Why the old tests missed it: test-mm89-tier-wiring.js injects a STUB
// transport returning { statement, subject } directly, bypassing
// transport.js. This test drives the chain end to end:
//   createPersonalLearningPass -> createModelLayer -> createExtractionTransport
//   -> fake fetchImpl returning a statement-shaped model output.
// Then it persists the proposals through the SAME path as ingest-loop
// (proposalToRow -> store.appendRow) and asserts the row lands in the ledger
// with entity name === subject.
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm98_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only (C8 gate): no personal content.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm98-personal-transport.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const loopMod = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const modelMod = require(path.join(MM_DIR, 'core', 'model.js'));

const DB_NAME = 'mm_mm98_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm98_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm98-synthetic-user';
const CONV = 'mm98-synthetic-conv';

// The verbatim user turn the model is expected to quote (quote gate: the
// quote must appear verbatim inside a user turn).
const USER_QUOTE = 'i always want the ledger checked before any export runs';

// Statement-shaped model output: exactly what PERSONAL_OUTPUT_SHAPE asks for.
// No `lesson` field anywhere — that is the production shape.
const MODEL_OUTPUT = {
  proposals: [
    {
      statement: 'The user wants the ledger verified before any export is generated.',
      quote: USER_QUOTE,
      subject: 'ledger verification workflow',
      scope: 'person',
    },
  ],
};

// ── fake fetch: one chat-completions response ───────────────────────────────

const fetchCalls = [];
async function fakeFetch(url, opts) {
  fetchCalls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        choices: [{ message: { content: JSON.stringify(MODEL_OUTPUT) } }],
        usage: { prompt_tokens: 120, completion_tokens: 45 },
      };
    },
  };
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

let client, db, store, promptStore;
let dbsBefore = [];

// One full chain run: pass -> model layer -> real transport -> fake fetch.
async function runPersonalPass() {
  const transport = transportMod.createExtractionTransport({
    baseUrl: 'http://synthetic.invalid/v1',
    apiKey: 'synthetic-key',
    fetchImpl: fakeFetch,
  });
  const layer = modelMod.createModelLayer({
    transport,
    tiers: { personalModel: 'synthetic-personal-model' },
  });
  const pass = passesMod.createPersonalLearningPass({ promptStore });
  const turns = [
    { role: 'user', content: `Please check the export job. ${USER_QUOTE}, every single time.` },
    { role: 'agent', content: 'Understood. I will check the ledger first.' },
  ];
  return pass.run({ userId: USER, conversationId: CONV, turns, modelLayer: layer });
}

async function main() {
  // ── setup ─────────────────────────────────────────────────────────────────
  test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
    const { MongoClient } = require(storeMod.resolveDriverPath());
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db(DB_NAME);
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
    await db.dropDatabase();
    store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
    await store.init();
    promptStore = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
    await promptStore.init();
  });

  test('the real transport carries the statement-shaped proposal end to end', async () => {
    const res = await runPersonalPass();

    ok(fetchCalls.length >= 1, 'the fake fetch was called through the real transport');
    const sentBody = fetchCalls[0].body;
    ok(
      sentBody && sentBody.model === 'synthetic-personal-model',
      'the transport sent the configured personal-tier model id',
    );

    eq(res.reasons.length, 0, `no reasons expected, got ${JSON.stringify(res.reasons)}`);
    eq(res.proposals.length, 1, 'the statement-shaped proposal survived the transport');
    const p = res.proposals[0];
    ok(
      p && p.entity_hint && p.entity_hint.name === 'ledger verification workflow',
      `entity_hint.name must equal the model subject, got ${JSON.stringify(p && p.entity_hint)}`,
    );
    eq(
      p.lesson,
      'The user wants the ledger verified before any export is generated.',
      'the statement became the proposal lesson',
    );
    eq(p.quote, USER_QUOTE, 'the verbatim quote survived');
  });

  test('the proposal persists through the ingest-loop row path (entity name === subject)', async () => {
    const res = await runPersonalPass();
    ok(res.proposals.length === 1, 'one proposal to persist');

    // Same persistence path as ingest-loop.js (proposalToRow -> appendRow).
    const row = loopMod.proposalToRow(res.proposals[0], {
      source: { conversation_id: CONV, date: '2026-12-15' },
      batch_id: `personalLearning-${CONV}`,
    });
    ok(row, 'proposalToRow produced a row');
    await store.appendRow(USER, row);

    const rows = await store.listRows(USER, {});
    const lessonRows = rows.filter((r) => !r.kind); // lesson class only
    eq(lessonRows.length, 1, 'exactly one lesson row in the isolated ledger');
    const persisted = lessonRows[0];
    eq(
      persisted.entity.name,
      'ledger verification workflow',
      'the persisted entity name is the model subject (was: malformed:no-subject before the fix)',
    );
    eq(
      persisted.lesson,
      'The user wants the ledger verified before any export is generated.',
      'the persisted lesson is the statement',
    );
    eq(persisted.quote, USER_QUOTE, 'the persisted quote is verbatim');
    eq(persisted.lifecycle, 'assumption', 'ingested rows start as assumptions');
  });

  test('teardown: drop the isolated db, assert the db list is unchanged', async () => {
    await db.dropDatabase();
    await store.close();
    await promptStore.close();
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

  // ── run ───────────────────────────────────────────────────────────────────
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
}

main().catch((e) => {
  console.error('SETUP ERROR:', e);
  process.exit(1);
});
