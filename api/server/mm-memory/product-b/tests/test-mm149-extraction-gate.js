#!/usr/bin/env node
'use strict';
// test-mm149-extraction-gate.js — MM-149: the extraction quality gate
// (sentence completeness) at ingestion.
//
// The defect (live store, 2026-12-28): a lesson cut mid-sentence reached
// the ledger ("... Transitioning to adulthood. Traveled with"); the page
// projection inherited the truncation. The gate lives in transport.js
// normalizeItems — the ONE normalization both the old `proposals` path and
// the MM-104 combined-section path share — so it covers BOTH ingestion
// surfaces. The personal section's own gates (ingest-loop.js) are untouched.
//
// Locked here:
//   1. the gate predicate: a clear mid-sentence cut (ends on a LOWERCASE
//      letter, no terminal punctuation) is suspect; a complete sentence,
//      a word-final uppercase letter ("för lokal AI"), punctuation and
//      empty text pass;
//   2. transport OLD path: a truncated lesson is dropped, the complete one
//      kept, verdict.reasons carries malformed:incomplete-sentence;
//   3. transport COMBINED path: the extraction section drops the truncated
//      item and carries the reason; the personal section is unaffected
//      (its own gates live in ingest-loop.js);
//   4. proposeLessons: batch.gate_reasons carries the transport's reasons
//      (the batch schema allows extra top-level properties);
//   5. ingest-loop OLD path (end to end, isolated db): the truncated lesson
//      produces NO row and the reason lands in summary.reasons;
//   6. ingest-loop COMBINED path (end to end): same for the extraction
//      section, with section: 'extraction' on the reason;
//   7. prompt strengthening: extraction-prompt.js SYSTEM_PROMPT, the
//      combined envelope spec and the memory-extraction prompt-store default
//      all carry the completeness + language rules.
//
// RESIDUAL RISK (documented, asserted here as a KNOWN GAP): a
// garbled-but-complete sentence ("groupers" as a model transcription
// error) PASSES the gate. No language detector is built (scope decision).
//
// DATA SAFETY (binding): isolated db mm_b149_gate only. Dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm149-extraction-gate.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const { SYSTEM_PROMPT } = require(path.join(PRODUCT_B_DIR, 'extraction-prompt.js'));
const { COMBINED_ENVELOPE_SPEC } = require(path.join(PRODUCT_B_DIR, 'combined-prompt.js'));
const { mm149LooksTruncated } = transportMod;

const DB_NAME = 'mm_b149_gate'; // isolated test db, never anything else
assert(/^mm_b149_gate$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b149-synthetic-user';
const T0 = new Date('2026-12-28T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// ── fixtures (synthetic; the truncated shape mirrors the live defect) ───────
const GOOD = 'User requires the build to be verified before a fix is claimed.';
const TRUNCATED = 'User requires the build to be verified before a fix is claime';
const Q_PREFERENCE = 'please always verify the build before you claim it is fixed';
const Q_SELF = 'i have been a backend engineer for twelve years';

// ── LibreChat message shape (mirrors test-mm140-ingest-gate.js) ─────────────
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
// Signal-rich conversation (>= 3 user turns, > 60 chars each — the
// deterministic filter thresholds in ingest.js).
function filler(cid, n) {
  return [
    userMsg(cid, `please always verify the build before you claim it is fixed (${cid})`, ts(n)),
    userMsg(cid, `also write the migration script before touching the schema (${cid})`, ts(n + 1)),
    userMsg(cid, `and remember: synthetic test data only, never real content (${cid})`, ts(n + 2)),
    agentMsg(cid, `Understood (${cid}).`, ts(n + 3)),
  ];
}

// ── harness ─────────────────────────────────────────────────────────────────
let failures = 0;
const results = [];
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}
function fetchStubReturning(content) {
  return async () => ({ ok: true, status: 200, json: async () => chatBody(content) });
}
function chatBody(content) {
  return { choices: [{ message: { content } }], usage: {} };
}

// ── 1. the gate predicate ───────────────────────────────────────────────────
test('1: gate predicate — clear cuts rejected, complete/uppercase/punct pass', () => {
  // The live defect shape: ends on a lowercase letter, no terminal punct.
  ok(mm149LooksTruncated('Traveled with'), 'mid-sentence cut is suspect');
  ok(mm149LooksTruncated('  Traveled with  '), 'whitespace trimmed before the check');
  // Complete sentence: passes.
  ok(!mm149LooksTruncated('Traveled with Erik to Amsterdam in July 2026.'), 'complete passes');
  ok(!mm149LooksTruncated('Really?'), 'question mark passes');
  ok(!mm149LooksTruncated('Stop!'), 'exclamation passes');
  // Word-final UPPERCASE letter: the handover rule is lowercase-only;
  // the live store holds confirmed facts of this shape ("för lokal AI").
  ok(
    !mm149LooksTruncated('2026 har Mac kommit till pga av dess prestanda för lokal AI'),
    'word-final uppercase passes',
  );
  // Punctuation-terminated fragments pass.
  ok(!mm149LooksTruncated('tail (see notes)'), 'closing paren passes');
  // KNOWN false rejection (documented in transport.js): a lesson ending on
  // a filename ends on a lowercase letter with no terminal punctuation,
  // exactly the cut shape. Locked as a KNOWN GAP, not a pass.
  ok(mm149LooksTruncated('run ./build.sh'), 'filename-final is a known false rejection');
  // Empty / whitespace: never suspect (the existing no-usable-text filter
  // drops those).
  ok(!mm149LooksTruncated(''), 'empty passes');
  ok(!mm149LooksTruncated('   '), 'whitespace passes');
  // KNOWN GAP (residual risk, documented): a garbled-but-complete sentence
  // passes. Asserted so the gap is locked as KNOWN, not discovered later.
  ok(
    !mm149LooksTruncated(
      'Användaren vill förklara tyska groupers betydelse för en utomstående person.',
    ),
    'garbled-but-complete passes (known gap, no language detector)',
  );
});

// ── 2. transport OLD path ───────────────────────────────────────────────────
test('2: transport old path — truncated lesson dropped, reason surfaced', async () => {
  const transport = transportMod.createExtractionTransport({
    baseUrl: 'http://example.test/v1',
    model: 'test-model',
    fetchImpl: async () =>
      okResponse(
        chatBody(
          JSON.stringify({
            proposals: [
              { lesson: GOOD, kind: 'preference', quote: Q_PREFERENCE },
              { lesson: TRUNCATED, kind: 'fact', quote: Q_PREFERENCE },
            ],
          }),
        ),
      ),
  });
  const res = await transport.call({
    tier: 'extraction',
    model: 'test-model',
    input: 'x'.repeat(100),
  });
  assert.strictEqual(res.verdict.verdict, 'ok');
  assert.strictEqual(res.verdict.proposals.length, 1, 'only the complete lesson survives');
  assert.strictEqual(res.verdict.proposals[0].lesson, GOOD);
  ok(
    Array.isArray(res.verdict.reasons) &&
      res.verdict.reasons.some((r) => r.startsWith('malformed:incomplete-sentence')),
    `reason surfaced: ${JSON.stringify(res.verdict.reasons)}`,
  );
  // No drops -> no reasons field (additive, zero behavior change).
  const t2 = transportMod.createExtractionTransport({
    baseUrl: 'http://example.test/v1',
    model: 'test-model',
    fetchImpl: async () => okResponse(chatBody(JSON.stringify({ proposals: [{ lesson: GOOD }] }))),
  });
  const r2 = await t2.call({ tier: 'extraction', model: 'test-model', input: 'x'.repeat(100) });
  assert.strictEqual(r2.verdict.reasons, undefined, 'no reasons field when nothing dropped');
});

// ── 3. transport COMBINED path ──────────────────────────────────────────────
test('3: transport combined path — extraction section gated, personal unaffected', async () => {
  const transport = transportMod.createExtractionTransport({
    baseUrl: 'http://example.test/v1',
    model: 'test-model',
    fetchImpl: async () =>
      okResponse(
        chatBody(
          JSON.stringify({
            extraction: [
              { lesson: GOOD, kind: 'preference', quote: Q_PREFERENCE },
              { lesson: TRUNCATED, kind: 'fact', quote: Q_PREFERENCE },
            ],
            personal: [
              {
                statement: 'The user has been a backend engineer for twelve years.',
                quote: Q_SELF,
                subject: 'engineering background',
                scope: 'person',
              },
            ],
          }),
        ),
      ),
  });
  const res = await transport.call({ tier: 'combined', model: 'test-model', input: 'x' });
  assert.strictEqual(res.verdict.verdict, 'ok');
  const ext = res.verdict.sections.extraction;
  assert.strictEqual(ext.proposals.length, 1, 'extraction: only the complete lesson survives');
  assert.strictEqual(ext.proposals[0].lesson, GOOD);
  ok(
    Array.isArray(ext.reasons) &&
      ext.reasons.some((r) => r.startsWith('malformed:incomplete-sentence')),
    `extraction section reason: ${JSON.stringify(ext.reasons)}`,
  );
  const per = res.verdict.sections.personal;
  assert.strictEqual(per.proposals.length, 1, 'personal section untouched');
  assert.strictEqual(per.reasons, undefined, 'personal section carries no gate reason');
});

// ── 4. proposeLessons carries the reasons onto the batch ────────────────────
test('4: proposeLessons — batch.gate_reasons carries the transport reasons', async () => {
  const { MongoClient } = require(resolveDriverPath());
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  try {
    await client
      .db(DB_NAME)
      .collection('conversations')
      .deleteMany({ conversationId: 'conv-b149-gate' });
    await client
      .db(DB_NAME)
      .collection('messages')
      .deleteMany({ conversationId: 'conv-b149-gate' });
    await client.db(DB_NAME).collection('conversations').insertOne(convoDoc('conv-b149-gate'));
    await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b149-gate', 1));
    const adapter = createIngestAdapter({
      mongoClient: client,
      dbName: DB_NAME,
      stateDbName: DB_NAME,
      convCollection: 'conversations',
      msgCollection: 'messages',
    });
    await adapter.initState();
    const turns = await adapter.readConversations({ userId: USER, usePointers: false });
    // REAL transport + fetch stub: the gate fires inside normalizeItems.
    const transport = transportMod.createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      model: 'stub-model',
      fetchImpl: fetchStubReturning(
        JSON.stringify({
          proposals: [
            { lesson: GOOD, kind: 'preference', quote: Q_PREFERENCE },
            { lesson: TRUNCATED, kind: 'fact', quote: Q_PREFERENCE },
          ],
        }),
      ),
    });
    const layer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
    const batches = await adapter.proposeLessons({
      modelLayer: layer,
      userId: USER,
      conversations: turns,
    });
    assert.strictEqual(batches.length, 1, 'one batch');
    const batch = batches[0].batch;
    assert.strictEqual(batch.proposals.length, 1, 'only the complete proposal mapped');
    assert.strictEqual(batch.proposals[0].lesson, GOOD);
    ok(
      Array.isArray(batch.gate_reasons) &&
        batch.gate_reasons.some((r) => r.startsWith('malformed:incomplete-sentence')),
      `batch.gate_reasons: ${JSON.stringify(batch.gate_reasons)}`,
    );
    await adapter.close();
  } finally {
    await client.close();
  }
});

// ── 5/6. end-to-end through the ingestion loop (isolated db) ────────────────
// The e2e runs use the REAL transport (product-b/transport.js) with an
// injected fetchImpl: the modelLayer stub sits BELOW the transport, so a
// stub-level proposal list never passes through normalizeItems and the gate
// would not fire. The fetch stub returns the raw model JSON; the gate, the
// reason carry and the row persistence are all exercised for real.

let client, store, adapter;
let dbsBefore = [];

test('setup: connect, record db list BEFORE, drop and seed mm_b149_gate', async () => {
  const { MongoClient } = require(resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  // mm_b149_gate may pre-exist from an earlier run (the list above shows
  // it). The honest baseline for the teardown assertion is the POST-drop
  // state: this test neither creates nor destroys any OTHER database.
  for (let i = 0; i < 20; i++) {
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    if (!dbsBefore.includes(DB_NAME)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log(`DBS BASELINE (post-drop): ${JSON.stringify(dbsBefore)}`);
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
});

async function runLoop({ passes, fetchImpl }) {
  const transport = transportMod.createExtractionTransport({
    baseUrl: 'http://example.test/v1',
    model: 'stub-model',
    fetchImpl,
  });
  const modelLayer = createModelLayer({
    transport,
    tiers: {
      extractionModel: 'stub-model',
      combinedModel: 'stub-model',
      personalModel: 'stub-model',
      momentModel: 'stub-model',
      baselineModel: 'stub-model',
      topicModel: 'stub-model',
      distillModel: 'stub-model',
    },
  });
  const promptStore = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    adminEditable: true,
  });
  await promptStore.init();
  const loop = createIngestionLoop({
    store,
    modelLayer,
    ingestAdapter: adapter,
    promptStore,
    passes,
  });
  return loop.runPass({ userIds: [USER] });
}

test('5: old path e2e — truncated lesson produces no row, reason in summary', async () => {
  await client.db(DB_NAME).collection('conversations').insertOne(convoDoc('conv-b149-old'));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b149-old', 1));
  const summary = await runLoop({
    passes: { extraction: true, agentImprovement: false, personalLearning: false },
    fetchImpl: fetchStubReturning(
      JSON.stringify({
        proposals: [
          { lesson: GOOD, kind: 'preference', quote: Q_PREFERENCE },
          { lesson: TRUNCATED, kind: 'fact', quote: Q_PREFERENCE },
        ],
      }),
    ),
  });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  // Rows from THIS conversation only: earlier tests' rows persist (pointers
  // advance per conversation, the store is shared within the test run).
  const oldRows = rows.filter((r) => r.conv === 'conv-b149-old');
  assert.strictEqual(
    oldRows.length,
    1,
    `exactly one row from conv-b149-old, got ${oldRows.length}`,
  );
  assert.strictEqual(oldRows[0].lesson, GOOD);
  ok(
    rows.every((r) => r.lesson !== TRUNCATED),
    'the truncated lesson produced NO row',
  );
  const gateReason = summary.reasons.find((r) =>
    String(r.reason || '').startsWith('malformed:incomplete-sentence'),
  );
  ok(gateReason, `summary.reasons carries the gate reason: ${JSON.stringify(summary.reasons)}`);
  assert.strictEqual(gateReason.conv, 'conv-b149-old', 'reason points at the conversation');
});

test('6: combined path e2e — extraction section gated, reason carries section', async () => {
  await client.db(DB_NAME).collection('conversations').insertOne(convoDoc('conv-b149-comb'));
  // The personal-section quote gate requires the quote VERBATIM in a user
  // turn: this conversation's third user turn carries Q_SELF verbatim.
  await client
    .db(DB_NAME)
    .collection('messages')
    .insertMany([
      userMsg(
        'conv-b149-comb',
        `please always verify the build before you claim it is fixed (conv-b149-comb)`,
        ts(5),
      ),
      userMsg(
        'conv-b149-comb',
        `also write the migration script before touching the schema (conv-b149-comb)`,
        ts(6),
      ),
      userMsg(
        'conv-b149-comb',
        `${Q_SELF}, and I prefer intervalHours over cron for scheduled jobs (conv-b149-comb)`,
        ts(7),
      ),
      agentMsg('conv-b149-comb', 'Understood (conv-b149-comb).', ts(8)),
    ]);
  const promptStore = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    adminEditable: true,
  });
  await promptStore.init();
  // The combined path needs an injected personalLearningPass + promptStore.
  const passes = {
    extraction: true,
    agentImprovement: false,
    personalLearning: true,
    personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
  };
  const summary = await runLoop({
    passes,
    fetchImpl: fetchStubReturning(
      JSON.stringify({
        extraction: [
          { lesson: GOOD, kind: 'preference', quote: Q_PREFERENCE },
          { lesson: TRUNCATED, kind: 'fact', quote: Q_PREFERENCE },
        ],
        personal: [
          {
            statement: 'The user has been a backend engineer for twelve years.',
            quote: Q_SELF,
            subject: 'engineering background',
            scope: 'person',
          },
        ],
      }),
    ),
  });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const allRows = await store.listRows(USER, {});
  // Rows from THIS conversation only (the store is shared within the run;
  // test 5's row persists).
  const rows = allRows.filter((r) => r.conv === 'conv-b149-comb');
  assert.strictEqual(
    rows.length,
    2,
    `two rows from conv-b149-comb (good + personal), got ${rows.length}`,
  );
  ok(
    rows.every((r) => r.lesson !== TRUNCATED),
    'the truncated extraction lesson produced NO row',
  );
  const goodRow = rows.find((r) => r.lesson === GOOD);
  ok(
    goodRow,
    `the complete lesson persisted: ${JSON.stringify(rows.map((r) => String(r.lesson).slice(0, 30)))}`,
  );
  const personalRow = rows.find(
    (r) => r.lesson === 'The user has been a backend engineer for twelve years.',
  );
  ok(
    personalRow,
    `the personal section row persisted: ${JSON.stringify(rows.map((r) => String(r.lesson).slice(0, 30)))}`,
  );
  const gateReason = summary.reasons.find(
    (r) =>
      String(r.reason || '').startsWith('malformed:incomplete-sentence') &&
      r.section === 'extraction',
  );
  ok(
    gateReason,
    `summary.reasons carries section=extraction gate reason: ${JSON.stringify(summary.reasons)}`,
  );
  assert.strictEqual(gateReason.conv, 'conv-b149-comb', 'reason points at the conversation');
});

// ── 7. prompt strengthening ─────────────────────────────────────────────────
test('7: prompts — completeness + language rules in all three surfaces', () => {
  ok(
    /COMPLETE|complete/i.test(SYSTEM_PROMPT),
    'extraction-prompt.js carries the completeness rule',
  );
  ok(/transliterate/i.test(SYSTEM_PROMPT), 'extraction-prompt.js carries the language rule');
  ok(
    /COMPLETE|complete/i.test(COMBINED_ENVELOPE_SPEC),
    'envelope spec carries the completeness rule',
  );
  ok(/transliterate/i.test(COMBINED_ENVELOPE_SPEC), 'envelope spec carries the language rule');
  const fs = require('fs');
  const txt = fs.readFileSync(path.join(PRODUCT_B_DIR, 'prompts', 'memory-extraction.txt'), 'utf8');
  ok(/complete/i.test(txt), 'memory-extraction.txt default carries the completeness rule');
  ok(/transliterate/i.test(txt), 'memory-extraction.txt default carries the language rule');
  // C8 discipline holds: no personal content leaked into the prompts.
  ok(!/erik|johanna|bureå|schumann/i.test(SYSTEM_PROMPT), 'C8: no personal content');
});

test('teardown: drop mm_b149_gate, print db list AFTER, assert unchanged', async () => {
  await store.close();
  await adapter.close();
  await client.db(DB_NAME).dropDatabase();
  // The drop is asynchronous on the server: poll briefly until the db is
  // gone from the list (a race here is a test artifact, not a leak).
  let dbsAfter = [];
  for (let i = 0; i < 20; i++) {
    dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    if (!dbsAfter.includes(DB_NAME)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log(`DBS AFTER : ${JSON.stringify(dbsAfter)}`);
  await client.close();
  assert.deepStrictEqual(dbsAfter, dbsBefore, 'no database created or destroyed outside teardown');
});

// ── runner ───────────────────────────────────────────────────────────────────
(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}: ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
})();
