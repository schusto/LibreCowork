#!/usr/bin/env node
'use strict';
// test-mm100-personal-envelope.js — MM-100: the personal-learning pass must
// speak ONE output contract with the transport, and the prompt-store text
// must not contradict it.
//
// The defect (measured 2026-12-15, 0 personal rows persisted):
//   1. PERSONAL_OUTPUT_SHAPE ended with "Output only a JSON array, or `[]`",
//      while transport.js extractJson only parses a {"proposals": [...]}
//      OBJECT. A compliant bare-array reply is "unparseable model output".
//   2. The seeded personal-learning prompt text carries NO output-shape
//      contract, so the model followed the store text alone and returned
//      objects without `subject` -> malformed:no-subject.
//
// This test assembles the prompt EXACTLY as createPersonalLearningPass does
// (prompt-store effective text + PERSONAL_OUTPUT_SHAPE + transcript) and
// feeds the transport a model reply that FOLLOWS THE PROMPT AS ASSEMBLED:
//   - prompt asks for a bare JSON array -> model complies -> transport
//     returns "unparseable model output" (mismatch 1, RED);
//   - prompt has no shape -> model returns subject-less objects ->
//     malformed:no-subject (mismatch 2, RED);
//   - prompt states the {"proposals": [...]} envelope -> model replies with
//     the envelope -> the pass persists entity_hint.name === subject (GREEN).
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm100_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only (C8 gate): no personal content.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm100-personal-envelope.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const modelMod = require(path.join(MM_DIR, 'core', 'model.js'));

const DB_NAME = 'mm_mm100_eval'; // isolated test db, never anything else
assert(/^mm_mm100_eval/.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm100-synthetic-user';
const CONV = 'mm100-synthetic-conv';

// The verbatim user turn the model is expected to quote (quote gate: the
// quote must appear verbatim inside a user turn, 15-200 chars).
const USER_QUOTE = 'i always want the ledger checked before any export runs';

// ── fake fetch: replies follow the prompt the pass ACTUALLY assembles ──────
// The simulated model reads the assembled input and answers in the shape
// that input demands. That makes this a CONTRACT test: if the prompt and
// the transport disagree, the model complies with the prompt and the chain
// breaks exactly as it does in production.

let lastInput = null;
let lastRawContent = null; // the exact model reply the transport parsed
const fetchCalls = [];

function modelRepliesTo(input) {
  const item = {
    statement: 'The user wants the ledger verified before any export is generated.',
    quote: USER_QUOTE,
    subject: 'ledger verification workflow',
    scope: 'person',
  };
  // The shape contract lives AFTER the store text in the assembled input.
  // The store text ends with "return an empty list."; everything after that
  // marker is the appended shape. The model reads only what follows it.
  const marker = 'return an empty list.';
  const at = input.lastIndexOf(marker);
  const shape = at === -1 ? '' : input.slice(at + marker.length);
  if (/"proposals"/.test(shape)) return { proposals: [item] };
  if (/JSON array/i.test(shape)) return [item]; // bare array: transport-unparseable
  // No shape contract anywhere: the model answers with subject-less objects,
  // exactly what the live 2026-12-15 run produced.
  return { proposals: [{ statement: item.statement, quote: item.quote, scope: 'person' }] };
}

async function fakeFetch(url, opts) {
  const body = opts && opts.body ? JSON.parse(opts.body) : null;
  const input = body && body.messages ? body.messages.map((m) => m.content).join('\n') : '';
  lastInput = input;
  fetchCalls.push({ url, body });
  const content = JSON.stringify(modelRepliesTo(input));
  lastRawContent = content;
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        choices: [{ message: { content } }],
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

let client, store, promptStore;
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
    const db = client.db(DB_NAME);
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
    await db.dropDatabase();
    store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
    await store.init();
    promptStore = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
    await promptStore.init();
  });

  test('the assembled prompt carries ONE output contract (the transport envelope)', async () => {
    await runPersonalPass();
    ok(lastInput, 'the pass made a model call');
    ok(
      /"proposals"/.test(lastInput),
      'the assembled prompt (store text + PERSONAL_OUTPUT_SHAPE) must state the {"proposals": [...]} envelope the transport parses',
    );
    ok(
      !/Output only a JSON array/i.test(lastInput),
      'the assembled prompt must not still demand a bare JSON array (the transport cannot parse one)',
    );
  });

  test('the prompt-store seed text does not contradict the envelope', async () => {
    const text = await promptStore.getEffectiveText(USER, 'personal-learning');
    ok(
      /"proposals"/.test(text),
      'the seeded personal-learning text must itself carry the output-shape contract (single source of truth)',
    );
    ok(
      !/Output only a JSON array/i.test(text),
      'the seeded text must not demand a bare JSON array',
    );
  });

  test('a compliant model reply lands as a personal proposal with entity_hint.name === subject', async () => {
    const res = await runPersonalPass();
    // The RED trace, verbatim: which failure the chain actually hit.
    if (res.reasons.length) {
      console.log(`      chain reasons: ${JSON.stringify(res.reasons)}`);
      const first = lastRawContent ? lastRawContent.trim()[0] : '?';
      console.log(`      model reply started with "${first}" (transport extractJson needs "{")`);
    }
    eq(res.reasons.length, 0, `no reasons expected, got ${JSON.stringify(res.reasons)}`);
    eq(res.proposals.length, 1, 'exactly one personal proposal survived the chain');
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

  test('teardown: drop the isolated db, assert the db list is unchanged', async () => {
    await client.db(DB_NAME).dropDatabase();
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
