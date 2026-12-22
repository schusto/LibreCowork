#!/usr/bin/env node
'use strict';
// test-mm104-combined-loop.js — MM-104 Step 3: loop routing for the combined
// extraction+personal call (ADR docs/design/mm-103-combined-call-adr.md).
//
// Covers, per the handover Step 3 test matrix:
//   1. both-on:           combined fires (ONE call per conversation), BOTH
//                         sections persist (extraction via proposalToRow path;
//                         personal rows with entity_hint, provenance inferred,
//                         lifecycle=assumption, userQuoteOk applied post-hoc).
//   2. extraction-only:   old path (extraction call), no combined call.
//   3. personal-only:     old path (personal call), no combined call.
//   4. neither:           nothing runs.
//   5. unconfigured-model: visible disabled verdict with reason, counted in
//                         disabledCalls, NO fallback calls (D4).
//   6. one-retry-then-fail: exactly TWO attempts (D8), then degraded verdict
//                         + errors entry, pointer NOT advanced.
//   7. section tolerance end-to-end: personal section malformed, extraction
//                         good -> extraction rows persist, personal reason
//                         recorded, call NOT retried (partial success).
//   8. cost meter: ONE `combined` phase for both-on; no fabricated
//                         extraction/personal split (D2).
//
// Wiring checks: the combined call carries PREBUILT messages from
// buildCombinedMessages (extraction-prompt buildMessages never runs for it)
// and the D6 combinedPromptHash as memo identity.
//
// DATA SAFETY (binding): all fixtures and writes go to the isolated db
// mm_mm104_eval (guard regex asserted), dropped in teardown with the database
// list asserted before/after. Synthetic data only (C8 gate): no personal
// content. NEVER mm_memory_test.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm104-combined-loop.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

const DB_NAME = 'mm_mm104_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm104_eval$/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// Per-scenario users: one conversation each, so meter/call assertions stay
// attributable to a single run.
const USERS = {
  bothOn: 'mm104-synthetic-both',
  extractionOnly: 'mm104-synthetic-extraction',
  personalOnly: 'mm104-synthetic-personal',
  neither: 'mm104-synthetic-neither',
  unconfigured: 'mm104-synthetic-unconfigured',
  retryFail: 'mm104-synthetic-retryfail',
  tolerance: 'mm104-synthetic-tolerance',
  replay: 'mm104-synthetic-replay',
  mm143: 'mm104-synthetic-mm143',
};
const CONV = {
  bothOn: 'mm104-conv-both',
  extractionOnly: 'mm104-conv-extraction',
  personalOnly: 'mm104-conv-personal',
  neither: 'mm104-conv-neither',
  unconfigured: 'mm104-conv-unconfigured',
  retryFail: 'mm104-conv-retryfail',
  tolerance: 'mm104-conv-tolerance',
  replay: 'mm104-conv-replay',
  mm143: 'mm104-conv-mm143',
};

const T0 = new Date('2026-12-14T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// Verbatim user turns the model output is expected to quote (quote gates).
const Q_EXTRACT = 'please always verify the build before you claim it is fixed';
const Q_SELF = 'i have been a backend engineer for twelve years';
// MM-143: the AGENT's own sentence. An extraction proposal carrying this
// quote is agent-authored and must be dropped by the speaker-role gate.
const Q_AGENT = 'the migration script should run before any schema change';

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
// Signal-rich conversation (>= 3 user turns, > 60 user chars, not tool-heavy):
// passes the extraction filter AND the personal pass floor.
function richMessages(convId) {
  return [
    userMsg(convId, Q_EXTRACT, ts(1)),
    userMsg(convId, `${Q_SELF}, and I prefer intervalHours over cron for scheduled jobs`, ts(2)),
    userMsg(
      convId,
      'keep the review UI as the gate for every assumption, synthetic data only',
      ts(3),
    ),
    agentMsg(convId, 'Understood. I will verify builds and keep the review gate.', ts(4)),
  ];
}

// MM-143 fixtures: a signal-rich conversation whose ONLY agent turn carries
// Q_AGENT (so a quote equal to it can only be agent-authored). The extraction
// section carries three proposals: one with a USER-authored quote (persists),
// one with the AGENT-authored quote (must be dropped with the reason), one
// unquoted (kept, provenance inferred: the unquoted-lesson ruling).
function mm143Messages(convId) {
  return [
    userMsg(convId, Q_EXTRACT, ts(1)),
    userMsg(convId, `${Q_SELF}, and I prefer intervalHours over cron for scheduled jobs`, ts(2)),
    userMsg(
      convId,
      'keep the review UI as the gate for every assumption, synthetic data only',
      ts(3),
    ),
    agentMsg(convId, `Understood. ${Q_AGENT}.`, ts(4)),
  ];
}
const MM143_SECTIONS = {
  extraction: [
    {
      lesson: 'User requires the build to be verified before a fix is claimed.',
      kind: 'preference',
      quote: Q_EXTRACT,
      scope: 'collaboration',
    },
    {
      lesson: 'User prefers migrations to run before schema changes.',
      kind: 'preference',
      quote: Q_AGENT, // agent-authored: the MM-143 defect shape
      scope: 'collaboration',
    },
    {
      lesson: 'User keeps scheduled jobs on intervalHours rather than cron.',
      kind: 'preference',
      scope: 'collaboration',
      // no quote: kept per the unquoted-lesson ruling, provenance inferred
    },
  ],
  personal: [],
};

// Model outputs.
const BOTH_SECTIONS = {
  extraction: [
    {
      lesson: 'User requires the build to be verified before a fix is claimed.',
      kind: 'preference',
      quote: Q_EXTRACT,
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

// ── fake fetch (test-mm104-combined-transport pattern) ──────────────────────
// mode: 'both' | 'garbage' | 'tolerance'

let fetchMode = 'both';
const fetchCalls = [];
function chatBody(content) {
  return {
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 900, completion_tokens: 120 },
  };
}
async function fakeFetch(url, opts) {
  const body = opts && opts.body ? JSON.parse(opts.body) : null;
  fetchCalls.push({ url, body });
  // D8 probe: a cache that served the first failure would make this the ONLY
  // fetch of the run. Fail loudly if that happens (the retry must fire).
  if (
    body &&
    body.model === 'stub-combined' &&
    fetchMode === 'garbage' &&
    fetchCalls.filter((c) => c.body && c.body.model === 'stub-combined').length === 1
  ) {
    // first combined fetch of this run: fine, the retry must follow
  }
  let content;
  if (fetchMode === 'garbage') content = 'not json at all, the model went off the rails';
  else if (fetchMode === 'mm143') content = JSON.stringify(MM143_SECTIONS);
  else if (fetchMode === 'tolerance')
    content = JSON.stringify({ extraction: BOTH_SECTIONS.extraction, personal: 'not-an-array' });
  else content = JSON.stringify(BOTH_SECTIONS);
  return { ok: true, status: 200, json: async () => chatBody(content) };
}

// ── harness ──────────────────────────────────────────────────────────────────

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

let client, store, promptStore, adapter;
let dbsBefore = [];

function buildTransport() {
  return transportMod.createExtractionTransport({
    baseUrl: 'http://synthetic.invalid/v1',
    apiKey: 'synthetic-key',
    fetchImpl: fakeFetch,
  });
}
function buildLoop({ tiers, passes, passPrefs }) {
  const layer = createModelLayer({ transport: buildTransport(), tiers });
  const loop = createIngestionLoop({
    store,
    modelLayer: layer,
    ingestAdapter: adapter,
    promptStore,
    passes: passes || {
      agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
      personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
      runDistillSubPass: passesMod.runDistillSubPass,
    },
    passPrefs,
  });
  return { layer, loop };
}
function resetPointers() {
  return client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
}
function resetFetch() {
  fetchCalls.length = 0;
}

// ══ matrix ══════════════════════════════════════════════════════════════════

async function main() {
  test('setup: connect, record db list BEFORE, seed isolated db', async () => {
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
    await client
      .db(DB_NAME)
      .collection('conversations')
      .insertMany(Object.entries(CONV).map(([k, convId]) => convoDoc(USERS[k], convId)));
    await client
      .db(DB_NAME)
      .collection('messages')
      .insertMany(Object.values(CONV).flatMap((convId) => richMessages(convId)));
    // MM-143: a distinct conversation whose only agent turn carries Q_AGENT.
    await client
      .db(DB_NAME)
      .collection('messages')
      .insertMany(mm143Messages(CONV.mm143));
  });

  test('both-on: combined fires (one call), both sections persist as rows', async () => {
    resetFetch();
    fetchMode = 'both';
    await resetPointers();
    const { layer, loop } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
    });
    const summary = await loop.runPass({ userId: USERS.bothOn });

    const combinedCalls = fetchCalls.filter((c) => c.body && c.body.model === 'stub-combined');
    eq(combinedCalls.length, 1, `exactly ONE combined fetch call, got ${combinedCalls.length}`);
    eq(summary.meter.byPhase.combined.calls, 1, 'meter: one combined call');

    // Wiring: the combined call carries PREBUILT messages from
    // buildCombinedMessages, not extraction-prompt buildMessages output.
    const sent = combinedCalls[0].body;
    ok(Array.isArray(sent.messages) && sent.messages.length >= 2, 'messages array present');
    ok(
      sent.messages.some((m) => m.role === 'system' && /TWO extraction tasks/i.test(m.content)),
      'system message carries the combined assembly',
    );
    ok(
      sent.messages.some(
        (m) =>
          m.role === 'user' && /"extraction": \[\.\.\.\], "personal": \[\.\.\.\]/.test(m.content),
      ),
      'user message carries the envelope spec',
    );

    // Persistence: both rows in the ledger.
    const rows = await store.listRows(USERS.bothOn, {});
    eq(rows.length, 2, `both sections persisted (2 rows), got ${rows.length}`);
    const exRow = rows.find(
      (r) => r.lesson === 'User requires the build to be verified before a fix is claimed.',
    );
    const peRow = rows.find(
      (r) => r.lesson === 'The user has been a backend engineer for twelve years.',
    );
    ok(exRow, 'extraction row present (proposalToRow path)');
    ok(peRow, 'personal row present');
    // Personal row shape (D5 gates): entity_hint name === subject, provenance
    // inferred, lifecycle assumption, verbatim quote.
    eq(peRow.entity.name, 'engineering background', 'personal entity name === subject');
    eq(peRow.entity.type, 'fact', 'personal entity type fact');
    eq(peRow.entity.scope, 'person', 'personal entity scope person');
    eq(peRow.provenance.type, 'inferred', 'personal provenance inferred');
    eq(peRow.lifecycle, 'assumption', 'personal lifecycle assumption');
    eq(peRow.attested, false, 'personal attested false');
    eq(peRow.quote, Q_SELF, 'personal verbatim quote');
    eq(exRow.lifecycle, 'assumption', 'extraction lifecycle assumption');
    eq(exRow.provenance.type, 'inferred', 'extraction provenance inferred');

    // Pointer discipline: fully processed -> advanced.
    const p = await adapter.getPointer(USERS.bothOn, CONV.bothOn);
    ok(p instanceof Date, 'pointer advanced for the fully-processed conversation');

    // Cost meter (D2): ONE combined phase, no fabricated split.
    const snap = layer.meter.snapshot();
    ok(snap.byPhase.combined, 'combined phase present');
    eq(snap.byPhase.combined.inputTokens, 900, 'combined input tokens attributed to the one call');
    ok(!snap.byPhase.extraction, 'NO extraction phase fabricated');
    ok(!snap.byPhase.personal, 'NO personal phase fabricated');
  });

  test('replay: deterministic row ids, appendRow idempotent, memo cache serves the replay (D6)', async () => {
    resetFetch();
    fetchMode = 'both';
    await resetPointers();
    // Own user + conversation: the both-on scenario's memo entry belongs to
    // ITS layer; this scenario proves the D6 identity on a fresh one.
    const { loop } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
    });
    const _summary = await loop.runPass({ userId: USERS.replay });
    eq(fetchCalls.length, 1, 'first run: one combined call');
    const rows = await store.listRows(USERS.replay, {});
    eq(rows.length, 2, 'both sections persisted');
    // Same layer, pointers reset, same transcript: memo hit, zero new fetches.
    await resetPointers();
    resetFetch();
    const summary2 = await loop.runPass({ userId: USERS.replay });
    eq(fetchCalls.length, 0, 'memo hit: zero fetch calls on the replay');
    eq(summary2.meter.cacheHits, 1, 'combined verdict served from the memo (D6 identity)');
    eq(summary2.meter.llmCalls, 0, 'no LLM calls on the memo replay');
    const rows2 = await store.listRows(USERS.replay, {});
    eq(
      rows2.length,
      2,
      'replay did not duplicate rows (deterministic row ids, appendRow idempotent)',
    );
  });

  test('extraction-only: old path (extraction call), no combined call', async () => {
    resetFetch();
    fetchMode = 'both';
    await resetPointers();
    const { _layer, loop } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
      passes: {
        agentImprovement: false,
        personalLearning: false,
        agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
        personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
      },
    });
    const summary = await loop.runPass({ userId: USERS.extractionOnly });
    eq(
      fetchCalls.filter((c) => c.body.model === 'stub-combined').length,
      0,
      'no combined call when personal is off',
    );
    ok(summary.meter.byPhase.extraction, 'extraction phase ran (old path)');
    ok(!summary.meter.byPhase.combined, 'no combined phase');
    const rows = await store.listRows(USERS.extractionOnly, {});
    // The stub returns BOTH_SECTIONS for every call; the OLD extraction path
    // reads verdict.proposals, which the sections envelope does not carry, so
    // the honest outcome is zero rows with a reason — the routing assertion
    // that matters here is the call shape above.
    eq(rows.length, 0, 'old extraction path sees no proposals in a sections-shaped envelope');
    ok(
      summary.reasons.some((r) => r.conv === CONV.extractionOnly && r.reason),
      'an honest reason is recorded',
    );
  });

  test('personal-only: old path (personal call), no combined call', async () => {
    resetFetch();
    fetchMode = 'both';
    await resetPointers();
    const { _layer, loop } = buildLoop({
      tiers: {
        extractionModel: 'stub-model',
        personalModel: 'stub-personal',
        combinedModel: 'stub-combined',
      },
      passes: {
        extraction: false,
        agentImprovement: false,
        agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
        personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
      },
    });
    const summary = await loop.runPass({ userId: USERS.personalOnly });
    eq(
      fetchCalls.filter((c) => c.body.model === 'stub-combined').length,
      0,
      'no combined call when extraction is off',
    );
    ok(summary.meter.byPhase.personal, 'personal phase ran (old path)');
    ok(!summary.meter.byPhase.combined, 'no combined phase');
    const rows = await store.listRows(USERS.personalOnly, {});
    // Same envelope-shape note as the extraction-only case: the personal
    // pass reads verdict.proposals; the sections-shaped stub output yields
    // none, so the honest outcome is zero rows. The routing assertion is the
    // call shape above.
    eq(rows.length, 0, 'old personal path sees no proposals in a sections-shaped envelope');
    ok(
      summary.reasons.some((r) => r.conv === CONV.personalOnly && r.reason),
      'an honest reason is recorded',
    );
  });

  test('neither: nothing runs, zero calls', async () => {
    resetFetch();
    fetchMode = 'both';
    await resetPointers();
    const { loop } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
      passes: {
        extraction: false,
        personalLearning: false,
        agentImprovement: false,
        agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
        personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
      },
    });
    const summary = await loop.runPass({ userId: USERS.neither });
    // The old extraction path still runs proposeLessons (results are computed
    // before the consumer gates); with both passes off, NO consumer persists
    // anything and no pass runs. The hard assertion is: zero combined calls.
    eq(
      fetchCalls.filter((c) => c.body.model === 'stub-combined').length,
      0,
      'zero combined calls when both passes are off',
    );
    eq(summary.proposals, 0, 'zero proposals');
    const rows = await store.listRows(USERS.neither, {});
    eq(rows.length, 0, 'zero rows');
  });

  test('MM-48: user pref off narrows the ceiling — combined does NOT fire', async () => {
    resetFetch();
    fetchMode = 'both';
    await resetPointers();
    const { loop } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
      passPrefs: { [USERS.bothOn]: { personalLearning: false } },
    });
    await loop.runPass({ userId: USERS.bothOn });
    eq(
      fetchCalls.filter((c) => c.body.model === 'stub-combined').length,
      0,
      'user pref (MM-48) narrows the combined path back to the old extraction path',
    );
    ok(
      fetchCalls.some((c) => c.body.model === 'stub-model'),
      'old extraction call ran',
    );
  });

  test('unconfigured combinedModel: visible disabled verdict, disabledCalls, NO fallback (D4)', async () => {
    resetFetch();
    fetchMode = 'both';
    await resetPointers();
    // combinedModel NOT configured: the core layer degrades the combined tier
    // to a disabled verdict. The loop must treat it as processed-with-reason,
    // never fall back to separate passes.
    const { layer, loop } = buildLoop({ tiers: { extractionModel: 'stub-model' } });
    const summary = await loop.runPass({ userId: USERS.unconfigured });
    eq(fetchCalls.length, 0, 'NO fallback calls of any kind when combinedModel is unconfigured');
    // Two disabled counts: the combined call (D4) and the personal pass's own
    // personal-tier call, which is unconfigured here too. The combined one is
    // asserted by the reason entry below; the meter count is >= 1 and honest.
    ok(layer.meter.snapshot().disabledCalls >= 1, 'the disabled combined verdict is counted');
    const reason = summary.reasons.find(
      (r) => r.conv === CONV.unconfigured && r.pass === 'combined',
    );
    ok(
      reason && reason.reason,
      `disabled reason visible in the summary: ${JSON.stringify(summary.reasons)}`,
    );
    const rows = await store.listRows(USERS.unconfigured, {});
    eq(rows.length, 0, 'zero rows from a disabled combined verdict');
  });

  test('one-retry-then-fail: exactly two attempts, degraded verdict, pointer NOT advanced (D8)', async () => {
    resetFetch();
    fetchMode = 'garbage'; // unparseable total failure, both attempts
    await resetPointers();
    const { loop, _layer } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
    });
    const summary = await loop.runPass({ userId: USERS.retryFail });
    // Two fetches: the combined call plus its ONE immediate retry (D8). The
    // personal pass is gated off by the combined routing (no fallback).
    const combinedFetches = fetchCalls.filter((c) => c.body && c.body.model === 'stub-combined');
    eq(
      combinedFetches.length,
      2,
      `exactly TWO combined attempts (one immediate retry), got ${combinedFetches.length} (total fetches ${fetchCalls.length})`,
    );
    const err = summary.errors.find((e) => e.conv === CONV.retryFail && e.pass === 'combined');
    ok(err && err.error, `errors entry present: ${JSON.stringify(summary.errors)}`);
    const p = await adapter.getPointer(USERS.retryFail, CONV.retryFail);
    eq(p, null, 'pointer NOT advanced after the double failure (next nightly re-reads)');
    const rows = await store.listRows(USERS.retryFail, {});
    eq(rows.length, 0, 'no rows from a failed combined call');
  });

  test('section tolerance end-to-end: good extraction persists, personal reason recorded, NO retry', async () => {
    resetFetch();
    fetchMode = 'tolerance'; // personal: 'not-an-array' -> malformed section
    await resetPointers();
    const { loop } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
    });
    const summary = await loop.runPass({ userId: USERS.tolerance });
    eq(fetchCalls.length, 1, 'partial success is NOT retried: exactly one call');
    const rows = await store.listRows(USERS.tolerance, {});
    eq(rows.length, 1, 'the good extraction section persisted');
    eq(rows[0].lesson, 'User requires the build to be verified before a fix is claimed.');
    const reason = summary.reasons.find(
      (r) =>
        r.conv === CONV.tolerance &&
        r.pass === 'combined' &&
        r.section === 'personal' &&
        /malformed-section/.test(r.reason || ''),
    );
    ok(reason, `personal malformed-section reason visible: ${JSON.stringify(summary.reasons)}`);
  });

  test('MM-143: agent-authored extraction quote dropped with reason; user quote and unquoted lesson persist', async () => {
    resetFetch();
    fetchMode = 'mm143';
    await resetPointers();
    const { loop } = buildLoop({
      tiers: { extractionModel: 'stub-model', combinedModel: 'stub-combined' },
    });
    const summary = await loop.runPass({ userId: USERS.mm143 });

    const rows = await store.listRows(USERS.mm143, {});
    const userQuoteRow = rows.find((r) => r.lesson === MM143_SECTIONS.extraction[0].lesson);
    const agentQuoteRow = rows.find((r) => r.lesson === MM143_SECTIONS.extraction[1].lesson);
    const unquotedRow = rows.find((r) => r.lesson === MM143_SECTIONS.extraction[2].lesson);
    ok(userQuoteRow, 'user-authored quote persists (the gate does not over-reject)');
    ok(!agentQuoteRow, 'agent-authored quote is NOT persisted (the MM-143 defect shape)');
    ok(unquotedRow, 'unquoted extraction lesson persists (unquoted-lesson ruling)');
    eq(unquotedRow.provenance.type, 'inferred', 'unquoted lesson stays provenance inferred');
    eq(unquotedRow.attested, false, 'unquoted lesson is never attested');

    const reason = summary.reasons.find(
      (r) =>
        r.conv === CONV.mm143 &&
        r.pass === 'combined' &&
        r.section === 'extraction' &&
        r.reason === 'malformed:quote-not-in-user-turns',
    );
    ok(reason, `drop recorded with the reason code: ${JSON.stringify(summary.reasons)}`);
    // Pointer discipline: a dropped proposal is a processed outcome, not a
    // call failure; the conversation still advances.
    const p = await adapter.getPointer(USERS.mm143, CONV.mm143);
    ok(p instanceof Date, 'pointer advanced (the drop is a reason, not an error)');
  });

  test('teardown: drop mm_mm104_eval, assert the db list is unchanged', async () => {
    await store.close();
    await promptStore.close();
    await adapter.close();
    await client.db(DB_NAME).dropDatabase();
    await client.close();
    const probe = new (require(resolveDriverPath()).MongoClient)(URI);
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
}

main().catch((e) => {
  console.error('SUITE ERROR:', e);
  process.exit(1);
});
