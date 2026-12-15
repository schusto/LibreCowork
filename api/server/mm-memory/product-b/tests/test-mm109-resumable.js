#!/usr/bin/env node
'use strict';
// test-mm109-resumable.js — MM-109: resumable ingestion (kill simulation,
// resume, time budget, D8 invariant under the per-conversation flow).
//
// The defect: rows accumulated across ALL of a user's conversations and the
// single pointer advance happened only at the very end of runPass. A kill
// mid-run (timeout, crash, OOM) persisted zero rows and advanced zero
// pointers; the next run redid everything.
//
// The fix under test: per-conversation persistence + per-conversation pointer
// advance, an optional per-run time budget (memory.mm.ingest.budgetMs or
// runPass({ budgetMs })), and an honest summary (conversationsCompleted /
// conversationsRemaining / budgetExhausted).
//
// Kill simulation: the propose-level fake throws on conversation 3 (the
// model layer degrades a transport throw to a disabled verdict, so the kill
// is simulated one level up). The loop's per-user try/catch absorbs the
// throw into summary.errors (it never propagates out of runPass), so the
// kill is asserted by PERSISTED STATE, not by a caught throw: whatever was
// persisted is what survived, exactly like a process kill losing the
// end-of-run persistence.
//
// DATA SAFETY (binding): all fixtures and writes go to the isolated db
// mm_mm109_eval (guard regex asserted), dropped in teardown with the database
// list asserted before/after. Synthetic data only. NEVER mm_memory_test.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/product-b/tests/test-mm109-resumable.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(PRODUCT_B_DIR, '..', 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

const DB_NAME = 'mm_mm109_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm109_eval$/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

const USER = 'mm109-synthetic-a';
const CONVS = ['mm109-conv-1', 'mm109-conv-2', 'mm109-conv-3', 'mm109-conv-4'];
const CONV = { 1: CONVS[0], 2: CONVS[1], 3: CONVS[2], 4: CONVS[3] };

// Unique per-conversation tag tokens (no dashes: the signal filter's
// tool-output heuristic treats any turn starting with '-' as tool output).
const TAG = {
  [CONVS[0]]: 'alphaNinetyOne',
  [CONVS[1]]: 'bravoNinetyTwo',
  [CONVS[2]]: 'charlieNinetyThree',
  [CONVS[3]]: 'deltaNinetyFour',
};

const T0 = new Date('2026-12-15T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// Quotes the stub returns verbatim from user turns (the quote gate requires it).
const Q_PREFERENCE = 'please always verify the build before you claim it is fixed';
const Q_SELF = 'i have been a backend engineer for twelve years';

// ── fixtures (synthetic; LibreChat message shape, test-ingest-loop pattern) ──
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

// Signal-rich conversation (>= 3 user turns, > 60 user chars): passes the
// extraction filter AND the personal pass floor.
function richMessages(convId, baseMin) {
  return [
    userMsg(convId, Q_PREFERENCE, ts(baseMin + 1)),
    userMsg(
      convId,
      `${Q_SELF}, and I prefer intervalHours over cron for scheduled jobs`,
      ts(baseMin + 2),
    ),
    userMsg(
      convId,
      `keep the review UI as the gate for every assumption, synthetic data only ${TAG[convId]}`,
      ts(baseMin + 3),
    ),
    agentMsg(convId, 'Understood. I will verify builds and keep the review gate.', ts(baseMin + 4)),
  ];
}

// The shaped transcript carries NO conversation id and NO timestamps (both
// combined-prompt.js and extraction-prompt.js send role-tagged text lines
// only), so the fake transport identifies the conversation by its unique
// content: each conversation's third user turn carries a unique tag token.
function convTag(body) {
  const text = ((body && body.messages) || [])
    .map((m) => String(m.content || ''))
    .join('\n');
  for (const cid of CONVS) if (text.includes(TAG[cid])) return cid;
  return null;
}

const TIERS = {
  extractionModel: 'stub-model',
  momentModel: 'stub-model',
  baselineModel: 'stub-model',
  distillModel: 'stub-model',
  personalModel: 'stub-model',
  combinedModel: 'stub-combined',
};

// ── fake transport ──────────────────────────────────────────────────────────
// Mode 'ok': extraction envelope for the extraction tier, combined sections
// envelope for the combined tier. (The kill is simulated at the PROPOSE
// level by killAdapterFor, not here: the fetch never sees the throw.)
let fetchMode = 'ok';
const fetchCalls = [];
function chatBody(content) {
  return {
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 900, completion_tokens: 120 },
  };
}
const EXTRACTION_ENVELOPE = {
  proposals: [
    {
      lesson: 'User requires the build to be verified before a fix is claimed.',
      kind: 'preference',
      quote: Q_PREFERENCE,
      scope: 'collaboration',
    },
  ],
};
const COMBINED_ENVELOPE = {
  extraction: [
    {
      lesson: 'User requires the build to be verified before a fix is claimed.',
      kind: 'preference',
      quote: Q_PREFERENCE,
      scope: 'collaboration',
    },
  ],
  personal: [
    {
      statement: 'The user has been a backend engineer for twelve years.',
      quote: Q_SELF,
      subject: 'engineering background',
      scope: 'person',
    },
  ],
};
async function fakeFetch(url, opts) {
  const body = opts && opts.body ? JSON.parse(opts.body) : null;
  fetchCalls.push(body);
  // MM-109 budget tests: each model call advances the simulated clock by 5ms,
  // so a 10ms budget exhausts after exactly two conversations.
  if (typeof global.__mm109Tick === 'function') global.__mm109Tick();
  const model = body && body.model;
  let content;
  if (model === 'stub-combined') content = JSON.stringify(COMBINED_ENVELOPE);
  else content = JSON.stringify(EXTRACTION_ENVELOPE);
  return { ok: true, status: 200, json: async () => chatBody(content) };
}

// MM-109 kill simulation: the model layer degrades a transport throw to a
// disabled verdict (degrade-not-throw), so the kill is simulated at the
// PROPOSE level: proposeLessons throws for conversation 3, exactly like a
// process kill losing the end-of-run persistence. The loop's per-user
// try/catch absorbs the throw into summary.errors (it does NOT propagate out
// of runPass), so the kill is asserted by persisted state. Everything else
// delegates.
function killAdapterFor(convId) {
  return {
    ...adapter,
    async proposeLessons(opts) {
      const has = (opts.conversations || []).some((t) => t.conversationId === convId);
      if (has) throw new Error('synthetic kill: process died mid-conversation-3');
      return adapter.proposeLessons(opts);
    },
  };
}

function buildTransport() {
  return transportMod.createExtractionTransport({
    baseUrl: 'http://synthetic.invalid/v1',
    apiKey: 'synthetic-key',
    fetchImpl: fakeFetch,
  });
}
function buildLoop({ store, adapter: ad, promptStore, modelLayer, config, passesCfg }) {
  const adapter = ad || liveAdapter();
  const passes = {
    agentImprovement: false, // keep the pass matrix small: extraction + combined
    agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
    personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
    runDistillSubPass: passesMod.runDistillSubPass,
    ...(passesCfg || {}),
  };
  return createIngestionLoop({
    store,
    modelLayer,
    ingestAdapter: adapter,
    promptStore,
    passes,
    config,
  });
}

// ── harness ──────────────────────────────────────────────────────────────────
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
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, msg);
}

let client, store, promptStore, adapter;
let dbsBefore = [];
// The live adapter the tests seed and query (pointers, rows). buildLoop's
// `adapter` parameter shadows this name inside the loop builder, so the
// default indirection goes through this getter.
function liveAdapter() {
  return adapter;
}

async function pointers() {
  const out = {};
  for (const cid of CONVS) out[cid] = await adapter.getPointer(USER, cid);
  return out;
}
async function rowsFor() {
  const rows = await store.listRows(USER, {});
  const byConv = {};
  for (const r of rows) (byConv[r.conv] = byConv[r.conv] || []).push(r);
  return byConv;
}
async function resetPointers() {
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
}
async function wipeRows() {
  await client.db(DB_NAME).collection('mm_ledger').deleteMany({ userId: USER });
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
  promptStore = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
  await promptStore.init();
  adapter = createIngestAdapter({
    mongoClient: client,
    dbName: DB_NAME,
    stateDbName: DB_NAME,
    convCollection: 'conversations',
    msgCollection: 'messages',
  });
  await adapter.initState();

  // Seed 4 signal-rich conversations for one user.
  await client
    .db(DB_NAME)
    .collection('conversations')
    .insertMany(CONVS.map((cid) => convoDoc(USER, cid)));
  await client
    .db(DB_NAME)
    .collection('messages')
    .insertMany(CONVS.flatMap((cid, i) => richMessages(cid, i * 10)));

  // ══ 1. KILL SIMULATION ═══════════════════════════════════════════════════

  await test('kill simulation: conv 1+2 persisted and advanced, conv 3+4 neither', async () => {
    fetchMode = 'throw-on-3';
    fetchCalls.length = 0;
    await resetPointers();
    await wipeRows();
    const layer = createModelLayer({ transport: buildTransport(), tiers: TIERS });
    // The kill test exercises the per-conversation extraction path: combined
    // off, and the propose-level kill adapter throws on conversation 3.
    const loop = buildLoop({
      store,
      adapter: killAdapterFor(CONV[3]),
      promptStore,
      modelLayer: layer,
      passesCfg: { personalLearning: false },
    });

    // The per-user try/catch absorbs the synthetic kill into summary.errors;
    // runPass returns normally. The kill is asserted by persisted state:
    // whatever survived is what was persisted BEFORE the kill.
    const summary = await loop.runPass({ userId: USER });

    ok(
      summary.errors.some(
        (e) => e.userId === USER && /synthetic kill/.test(String(e.error)),
      ),
      `the synthetic kill is recorded in summary.errors, got ${JSON.stringify(summary.errors)}`,
    );
    eq(
      summary.conversationsCompleted,
      2,
      `completed 2 before the kill, got ${summary.conversationsCompleted}`,
    );
    eq(
      summary.conversationsRemaining,
      2,
      `remaining 2 after the kill, got ${summary.conversationsRemaining}`,
    );

    const byConv = await rowsFor();
    ok(
      (byConv[CONV[1]] || []).length >= 1,
      `conv 1 rows persisted, got ${JSON.stringify(Object.keys(byConv))}`,
    );
    ok(
      (byConv[CONV[2]] || []).length >= 1,
      `conv 2 rows persisted, got ${JSON.stringify(Object.keys(byConv))}`,
    );
    ok(!byConv[CONV[3]], 'conv 3 has NO rows (the kill lost it)');

    const p = await pointers();
    ok(p[CONV[1]] instanceof Date, `conv 1 pointer advanced, got ${p[CONV[1]]}`);
    ok(p[CONV[2]] instanceof Date, `conv 2 pointer advanced, got ${p[CONV[2]]}`);
    eq(p[CONV[3]], null, 'conv 3 pointer NOT advanced');
    eq(p[CONV[4]], null, 'conv 4 pointer NOT advanced');
  });

  // ══ 2. RESUME ════════════════════════════════════════════════════════════

  await test('resume: after the kill, conv 3+4 are processed; 1+2 pointers do not regress', async () => {
    fetchMode = 'ok';
    fetchCalls.length = 0;
    const pBefore = await pointers();
    const rowsBefore = await rowsFor();

    const layer = createModelLayer({ transport: buildTransport(), tiers: TIERS });
    const loop = buildLoop({
      store,
      adapter,
      promptStore,
      modelLayer: layer,
      passesCfg: { personalLearning: false },
    });
    const summary = await loop.runPass({ userId: USER });

    const pAfter = await pointers();
    ok(
      pAfter[CONV[3]] instanceof Date,
      `conv 3 pointer advanced on resume, got ${pAfter[CONV[3]]}`,
    );
    ok(
      pAfter[CONV[4]] instanceof Date,
      `conv 4 pointer advanced on resume, got ${pAfter[CONV[4]]}`,
    );
    // No regression: 1+2 keep (or move forward) their killed-run pointers.
    ok(pAfter[CONV[1]] >= pBefore[CONV[1]], 'conv 1 pointer did not regress');
    ok(pAfter[CONV[2]] >= pBefore[CONV[2]], 'conv 2 pointer did not regress');

    const byConv = await rowsFor();
    ok((byConv[CONV[3]] || []).length >= 1, 'conv 3 rows persisted on resume');
    ok((byConv[CONV[4]] || []).length >= 1, 'conv 4 rows persisted on resume');
    // Idempotent replay: conv 1+2 row count did not grow (appendRow dedup).
    eq(
      (byConv[CONV[1]] || []).length,
      (rowsBefore[CONV[1]] || []).length,
      'conv 1 rows not duplicated on resume',
    );
    eq(
      (byConv[CONV[2]] || []).length,
      (rowsBefore[CONV[2]] || []).length,
      'conv 2 rows not duplicated on resume',
    );
    // Honest summary: only conv 3+4 were read (pointers skip 1+2).
    eq(summary.conversationsCompleted, 2, 'resume run completed 2 conversations');
    eq(summary.conversationsRemaining, 0, 'resume run has 0 remaining');
  });

  // ══ 3. BUDGET ════════════════════════════════════════════════════════════

  await test('budget: cuts after conv 2 of 4 — clean stop, honest summary, no throw', async () => {
    await resetPointers();
    await wipeRows();

    fetchMode = 'ok';
    fetchCalls.length = 0;
    const layer = createModelLayer({ transport: buildTransport(), tiers: TIERS });
    // budgetMs via the runPass option: the run stops AFTER conv 2 completes.
    // The clock is simulated (Date.now patched) so the budget boundary is
    // deterministic: a real 1ms budget would be racy against a synchronous
    // fake transport. conv 1 and conv 2 complete at t=0; from conv 3 on the
    // budget (10ms) is exhausted.
    const realNow = Date.now;
    let fakeNow = 0;
    Date.now = () => fakeNow;
    global.__mm109Tick = () => {
      fakeNow += 5;
    };
    const loop = buildLoop({
      store,
      adapter,
      promptStore,
      modelLayer: layer,
      passesCfg: { personalLearning: false },
    });
    let summary;
    try {
      summary = await loop.runPass({ userId: USER, budgetMs: 10 });
    } finally {
      Date.now = realNow;
      delete global.__mm109Tick;
    }

    eq(summary.budgetExhausted, true, 'budgetExhausted true');
    eq(summary.conversationsCompleted, 2, `completed 2, got ${summary.conversationsCompleted}`);
    eq(summary.conversationsRemaining, 2, `remaining 2, got ${summary.conversationsRemaining}`);

    const p = await pointers();
    ok(p[CONV[1]] instanceof Date, 'conv 1 advanced');
    ok(p[CONV[2]] instanceof Date, 'conv 2 advanced');
    eq(p[CONV[3]], null, 'conv 3 untouched');
    eq(p[CONV[4]], null, 'conv 4 untouched');

    const byConv = await rowsFor();
    ok((byConv[CONV[1]] || []).length >= 1, 'conv 1 rows persisted');
    ok((byConv[CONV[2]] || []).length >= 1, 'conv 2 rows persisted');
    ok(!byConv[CONV[3]], 'conv 3 no rows');
    ok(!byConv[CONV[4]], 'conv 4 no rows');

    // Config path: memory.mm.ingest.budgetMs works the same as the option.
    await resetPointers();
    const realNow2 = Date.now;
    let fakeNow2 = 0;
    Date.now = () => fakeNow2;
    global.__mm109Tick = () => {
      fakeNow2 += 5;
    };
    const loopCfg = buildLoop({
      store,
      adapter,
      promptStore,
      modelLayer: createModelLayer({ transport: buildTransport(), tiers: TIERS }),
      config: { memory: { mm: { ingest: { budgetMs: 10 } } } },
      passesCfg: { personalLearning: false },
    });
    let s2;
    try {
      s2 = await loopCfg.runPass({ userId: USER });
    } finally {
      Date.now = realNow2;
      delete global.__mm109Tick;
    }
    eq(s2.budgetExhausted, true, 'config budgetMs: budgetExhausted true');
    eq(s2.conversationsCompleted, 2, 'config budgetMs: completed 2');
    eq(s2.conversationsRemaining, 2, 'config budgetMs: remaining 2');

    // No budget: budgetExhausted false, everything completes.
    await resetPointers();
    const loopNo = buildLoop({
      store,
      adapter,
      promptStore,
      modelLayer: createModelLayer({ transport: buildTransport(), tiers: TIERS }),
      passesCfg: { personalLearning: false },
    });
    const s3 = await loopNo.runPass({ userId: USER });
    eq(s3.budgetExhausted, false, 'no budget: budgetExhausted false');
    eq(s3.conversationsCompleted, 4, 'no budget: all 4 completed');
    eq(s3.conversationsRemaining, 0, 'no budget: 0 remaining');
  });

  // ══ 4. D8 REGRESSION (combined-failed never advanced, per-conversation) ═══

  await test('D8 regression: combined-failed conv is never advanced; siblings still persist', async () => {
    await resetPointers();
    await wipeRows();

    // Garbage on CONV 3 only: the combined call fails twice (D8 retry), the
    // verdict degrades to combined-call-failed. CONV 1+2+4 succeed.
    fetchMode = 'ok';
    fetchCalls.length = 0;
    const origFetch = fakeFetch;
    const garbageFetch = async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      if (body && body.model === 'stub-combined' && convTag(body) === CONV[3]) {
        fetchCalls.push(body);
        return { ok: true, status: 200, json: async () => chatBody('not json at all') };
      }
      return origFetch(url, opts);
    };
    const transport = transportMod.createExtractionTransport({
      baseUrl: 'http://synthetic.invalid/v1',
      apiKey: 'synthetic-key',
      fetchImpl: garbageFetch,
    });
    const layer = createModelLayer({ transport, tiers: TIERS });
    const loop = buildLoop({ store, adapter, promptStore, modelLayer: layer });
    const summary = await loop.runPass({ userId: USER });

    const p = await pointers();
    eq(p[CONV[3]], null, 'D8: combined-failed conv pointer NOT advanced');
    ok(p[CONV[1]] instanceof Date, 'conv 1 advanced');
    ok(p[CONV[2]] instanceof Date, 'conv 2 advanced');
    ok(p[CONV[4]] instanceof Date, 'conv 4 advanced (sibling of the failed conv)');

    const err = summary.errors.find((e) => e.conv === CONV[3] && e.pass === 'combined');
    ok(err && err.error, `errors entry present: ${JSON.stringify(summary.errors)}`);

    const byConv = await rowsFor();
    ok(!byConv[CONV[3]], 'combined-failed conv has no rows');
    ok((byConv[CONV[1]] || []).length >= 1, 'conv 1 rows persisted');
    ok((byConv[CONV[4]] || []).length >= 1, 'conv 4 rows persisted');
  });

  // ══ teardown ══════════════════════════════════════════════════════════════

  await test('teardown: drop mm_mm109_eval and assert the db list is unchanged', async () => {
    await store.close();
    await promptStore.close();
    await adapter.close();
    await client.db(DB_NAME).dropDatabase();
    await client.close();
    const probe = new MongoClient(URI);
    await probe.connect();
    const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    await probe.close();
    eq(
      dbsAfter,
      dbsBefore.filter((n) => n !== DB_NAME),
      'db list unchanged after teardown',
    );
    console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  });

  console.log(`\n${passed + failed} tests: ${passed} ok, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('SUITE ERROR:', e);
  process.exit(1);
});
