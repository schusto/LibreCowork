#!/usr/bin/env node
'use strict';
// test-ingest-passes.js — acceptance tests for product-b/ingest-passes.js
// (MM card BE-2 / MM-39: the double-loop + personal-learning ingestion
// passes) and their wiring in product-b/ingest-loop.js.
//
// DATA SAFETY (binding): all fixtures and writes go to the isolated db
// mm_b9_eval, dropped in teardown; the database list is printed before/after.
// Synthetic data only (contract §3.3). No real LLM: stubbed transports only.
//
// Usage: MM_MONGO_DRIVER_PATH=<mongodb install> node .../tests/test-ingest-passes.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));

const DB_NAME = 'mm_b9_eval';
assert(/^mm_b9_eval$/.test(DB_NAME), 'isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

const USER_A = 'b9-synthetic-a';
const USER_B = 'b9-synthetic-b';
const T0 = new Date('2026-12-11T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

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

// ── fixtures (synthetic; LibreChat message shape, mirroring test-ingest-loop.js) ──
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

// Quotes the stubs return verbatim from user turns (the quote gate requires it).
const Q_CORRECTION = 'no, that is wrong, you missed the migration file completely';
const Q_PREFERENCE = 'please always verify the build before you claim it is fixed';
const Q_SELF = 'i have been a backend engineer for twelve years';

// A conversation that carries BOTH a code-detected moment (two consecutive
// tool-output agent turns) and repeated user corrections, and is signal-rich
// for the extraction filter (3 user turns, >60 chars each).
function momentConvoMessages(convId) {
  return [
    userMsg(convId, Q_PREFERENCE, ts(1)),
    agentMsg(convId, '{"result":"ok","files":3}', ts(2)),
    agentMsg(convId, '{"result":"ok","files":4}', ts(3)),
    userMsg(convId, Q_CORRECTION, ts(4)),
    agentMsg(convId, 'Acknowledged, re-running the check.', ts(5)),
    userMsg(convId, Q_CORRECTION, ts(6)),
    agentMsg(convId, 'Fixed. The migration file is now included.', ts(7)),
    userMsg(convId, 'thanks, and remember to keep test data synthetic only', ts(8)),
    userMsg(convId, Q_SELF + ', and I prefer intervalHours over cron for scheduled jobs', ts(9)),
  ];
}

// ── stub transports (no real LLM) ───────────────────────────────────────────

const _TIERS = ['extraction', 'moment', 'baseline', 'distill', 'personal', 'topic'];
// MM-104: combinedModel joins the tier set. With extraction AND
// personalLearning both effective (the default here), the loop routes to
// the combined tier (D3) instead of the separate extraction+personal calls.
const ALL_TIERS = {
  extractionModel: 'stub-model',
  momentModel: 'stub-model',
  baselineModel: 'stub-model',
  topicModel: 'stub-model',
  distillModel: 'stub-model',
  personalModel: 'stub-model',
  combinedModel: 'stub-model',
};

function stubTransport() {
  const calls = [];
  return {
    calls,
    countFor: (tier) => calls.filter((c) => c.tier === tier).length,
    async call({ tier, model, input, key }) {
      calls.push({ tier, model, input, key });
      if (tier === 'extraction') {
        return {
          verdict: {
            verdict: 'ok',
            proposals: [
              {
                lesson: 'User requires the build to be verified before a fix is claimed.',
                kind: 'preference',
                quote: Q_PREFERENCE,
                scope: 'collaboration',
              },
            ],
          },
          usage: { input_tokens: 500, output_tokens: 80 },
        };
      }
      if (tier === 'moment') {
        // One lesson per moment call, so counts stay deterministic: the
        // conversation carries two code-detected moments (tool run +
        // repeated correction) => two moment calls => two lessons.
        const n = calls.filter((c) => c.tier === 'moment').length;
        return {
          verdict: {
            verdict: 'ok',
            proposals: [
              n === 1
                ? {
                    lesson:
                      'When the agent runs tool output, wait for a summary before continuing.',
                    quote: Q_CORRECTION,
                  }
                : {
                    lesson:
                      'When the user repeats a correction, stop and re-read the original instruction.',
                    quote: Q_CORRECTION,
                  },
            ],
          },
          usage: { input_tokens: 400, output_tokens: 90 },
        };
      }
      if (tier === 'baseline') {
        return {
          verdict: { verdict: 'ok', proposals: ['concrete'] },
          usage: { input_tokens: 120, output_tokens: 4 },
        };
      }
      if (tier === 'topic') {
        // MM-142: the topic stub names a durable topic per lesson, keyed off
        // the lesson text so the two moment lessons get distinct topics.
        const isToolOutputLesson = /runs tool output/.test(String(input || ''));
        return {
          verdict: {
            verdict: 'ok',
            proposals: [isToolOutputLesson ? 'tool output handling' : 'repeated corrections'],
          },
          usage: { input_tokens: 90, output_tokens: 6 },
        };
      }
      if (tier === 'distill') {
        // Fold contract (parseFoldAnswer): <= inputs, every input covered by
        // some output and every output grounded in some input (word overlap
        // >= 0.4). This fold repeats both sources' content words.
        return {
          verdict: {
            verdict: 'ok',
            proposals: [
              JSON.stringify([
                'When the agent runs tool output, wait for a summary before continuing, and when the user repeats a correction, stop and re-read the original instruction.',
              ]),
            ],
          },
          usage: { input_tokens: 200, output_tokens: 60 },
        };
      }
      if (tier === 'personal') {
        return {
          verdict: {
            verdict: 'ok',
            proposals: [
              {
                statement: 'The user has been a backend engineer for twelve years.',
                quote: Q_SELF,
                subject: 'engineering background',
                scope: 'person',
              },
            ],
          },
          usage: { input_tokens: 450, output_tokens: 70 },
        };
      }
      // MM-104: the combined tier returns the TWO-SECTION envelope (D1). The
      // loop routes extraction -> proposalToRow and personal -> the personal
      // row shape with the post-hoc quote gate (D5), so the items below are
      // exactly what the separate extraction/personal stubs returned.
      if (tier === 'combined') {
        return {
          verdict: {
            verdict: 'ok',
            sections: {
              extraction: {
                proposals: [
                  {
                    lesson: 'User requires the build to be verified before a fix is claimed.',
                    kind: 'preference',
                    quote: Q_PREFERENCE,
                    scope: 'collaboration',
                  },
                ],
              },
              personal: {
                proposals: [
                  {
                    statement: 'The user has been a backend engineer for twelve years.',
                    quote: Q_SELF,
                    subject: 'engineering background',
                    scope: 'person',
                  },
                ],
              },
            },
          },
          usage: { input_tokens: 950, output_tokens: 150 },
        };
      }
      return { verdict: { verdict: 'ok', proposals: [] }, usage: {} };
    },
  };
}

// ── contract validation (ajv via MM_AJV_PATH when available) ─────────────────

function loadAjvValidator() {
  if (!process.env.MM_AJV_PATH) return null;
  try {
    const AjvCtor = require(process.env.MM_AJV_PATH);
    const Ajv = AjvCtor.default || AjvCtor;
    const ajv = new Ajv({ strict: false });
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(MM_DIR, 'contract', 'v1', 'schemas', 'ledger-row.schema.json'),
        'utf8',
      ),
    );
    const { _$schema, ...rest } = schema;
    ajv.addSchema(rest, 'ledger-row');
    return ajv.getSchema('ledger-row');
  } catch (_) {
    return null;
  }
}
const validateLedgerRow = loadAjvValidator();

function assertProposalShape(p) {
  assert.ok(p && typeof p === 'object', 'proposal is an object');
  assert.ok(typeof p.lesson === 'string' && p.lesson.length > 0, 'lesson non-empty string');
  assert.ok(
    typeof p.quote === 'string' && p.quote.length >= 15 && p.quote.length <= 200,
    `quote 15-200 chars (got ${p.quote && p.quote.length})`,
  );
  assert.strictEqual(p.verification_status, 'unverified', 'verification_status unverified');
  assert.ok(p.provenance && p.provenance.type === 'inferred', 'provenance inferred');
  assert.ok(p.entity_hint && typeof p.entity_hint === 'object', 'entity_hint present');
  assert.ok(typeof p.entity_hint.name === 'string' && p.entity_hint.name, 'entity_hint.name');
  assert.ok(typeof p.entity_hint.type === 'string' && p.entity_hint.type, 'entity_hint.type');
  assert.ok(
    ['collaboration', 'person', 'context'].includes(p.entity_hint.scope),
    `entity_hint.scope valid (got ${p.entity_hint.scope})`,
  );
}

function assertRowShape(row) {
  assert.strictEqual(row.lifecycle, 'assumption', 'lifecycle assumption');
  assert.strictEqual(row.attested, false, 'attested false');
  assert.ok(row.provenance && row.provenance.type === 'inferred', 'provenance inferred');
  assert.ok(typeof row.quote === 'string' && row.quote.length > 0, 'verbatim quote carried');
  assert.ok(
    row.entity && row.entity.name && row.entity.type && row.entity.slug && row.entity.scope,
    'entity complete',
  );
  if (validateLedgerRow) {
    const ok = validateLedgerRow(row);
    assert.ok(
      ok,
      `ledger-row schema: ${JSON.stringify((validateLedgerRow.errors || []).map((e) => `${e.instancePath}: ${e.message}`))}`,
    );
  }
}

// ── loop builder ────────────────────────────────────────────────────────────

function buildLoop({ store, modelLayer, adapter, promptStore, passesCfg, _transport }) {
  const passes = {
    agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
    personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
    runDistillSubPass: passesMod.runDistillSubPass,
  };
  if (passesCfg) {
    passes.extraction = passesCfg.extraction;
    passes.agentImprovement = passesCfg.agentImprovement;
    passes.personalLearning = passesCfg.personalLearning;
  }
  return createIngestionLoop({ store, modelLayer, ingestAdapter: adapter, promptStore, passes });
}

(async () => {
  const dbsBefore = [];
  const { MongoClient } = require(resolveDriverPath());
  const client = new MongoClient(URI);
  await client.connect();
  dbsBefore.push(...(await client.db().admin().listDatabases()).databases.map((d) => d.name));

  const libDb = client.db(DB_NAME);
  await libDb
    .collection('conversations')
    .insertMany([convoDoc(USER_A, 'conv-a-moment'), convoDoc(USER_B, 'conv-b-moment')]);
  await libDb.collection('messages').insertMany([
    ...momentConvoMessages('conv-a-moment'),
    ...momentConvoMessages('conv-b-moment').map((m) =>
      Object.assign({}, m, {
        conversationId: 'conv-b-moment',
        messageId: m.messageId.replace('conv-a-moment', 'conv-b-moment'),
      }),
    ),
  ]);

  const store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  const promptStore = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    adminEditable: true,
  });
  await promptStore.init();
  const adapter = createIngestAdapter({
    mongoClient: client,
    dbName: DB_NAME,
    stateDbName: DB_NAME,
    convCollection: 'conversations',
    msgCollection: 'messages',
  });
  await adapter.initState();

  const transport = stubTransport();
  const modelLayer = createModelLayer({ transport, tiers: ALL_TIERS });
  const loop = buildLoop({ store, modelLayer, adapter, promptStore });

  let summary;
  await test('all passes enabled: every pass produces proposals, persisted as assumption rows', async () => {
    summary = await loop.runPass({ userIds: [USER_A] });
    assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
    // MM-104 (D3): extraction AND personalLearning are both effective, so the
    // combined tier replaces the separate extraction+personal calls. Count:
    // combined 1 + moment 2 (two code-detected moments) + baseline 2 + distill 1 = 6.
    // MM-142: + topic 2 (one topic-naming call per lesson candidate) = 8.
    assert.strictEqual(
      transport.calls.length,
      8,
      `expected 8 transport calls, got ${transport.calls.length}`,
    );
    assert.strictEqual(transport.countFor('combined'), 1, 'the combined tier fired once (D3)');
    assert.strictEqual(
      transport.countFor('extraction'),
      0,
      'no separate extraction call when combined is active',
    );
    assert.strictEqual(
      transport.countFor('personal'),
      0,
      'no separate personal call when combined is active',
    );
    const rows = await store.listRows(USER_A, {});
    // CORRECT BEHAVIOUR (mirrors the TS port; MM-33): the distill fold now
    // SUCCEEDS (folded 2 -> 1), but the loop persists only res.proposals
    // filtered by the kept set, and the folded lesson has no proposal object,
    // so it is dropped. The 2 moment lessons are folded away (not persisted).
    // Persisted = extraction(1) + personal(1) = 2. The old JS reference
    // produced 4 only because its buggy parser always refused the fold.
    assert.strictEqual(
      rows.length,
      2,
      `expected 2 rows, got ${rows.length}: ${rows.map((r) => r.lesson).join(' | ')}`,
    );
    for (const r of rows) assertRowShape(r);
  });

  await test('agent-improvement proposals carry the contract shape (lesson/quote/verification_status/provenance/entity_hint)', async () => {
    const aiPass = passesMod.createAgentImprovementPass({ promptStore });
    const turns = await adapter.readConversations({ userId: USER_A, usePointers: false });
    const convTurns = turns.filter((t) => t.conversationId === 'conv-a-moment');
    const res = await aiPass.run({
      userId: USER_A,
      conversationId: 'conv-a-moment',
      turns: convTurns,
      modelLayer,
    });
    assert.ok(res.proposals.length >= 1, 'at least one proposal');
    for (const p of res.proposals) {
      assertProposalShape(p);
      // MM-142: the topic names the page; the baseline label moved off the
      // subject slot onto proposal.baseline_label (additive).
      assert.ok(
        ['tool output handling', 'repeated corrections'].includes(p.entity_hint.subject),
        `topic rides in subject (got ${p.entity_hint.subject})`,
      );
      assert.ok(
        ['concrete', 'general', 'disputed'].includes(p.baseline_label),
        `baseline label rides on baseline_label (got ${p.baseline_label})`,
      );
      assert.strictEqual(p.entity_hint.type, 'task-type');
    }
  });

  await test('personal-learning proposals carry the contract shape (statement/quote/subject/scope)', async () => {
    const plPass = passesMod.createPersonalLearningPass({ promptStore });
    const turns = await adapter.readConversations({ userId: USER_A, usePointers: false });
    const convTurns = turns.filter((t) => t.conversationId === 'conv-a-moment');
    const res = await plPass.run({
      userId: USER_A,
      conversationId: 'conv-a-moment',
      turns: convTurns,
      modelLayer,
    });
    assert.strictEqual(res.proposals.length, 1);
    const p = res.proposals[0];
    assertProposalShape(p);
    assert.strictEqual(p.entity_hint.type, 'fact');
    assert.strictEqual(p.entity_hint.scope, 'person');
    assert.strictEqual(p.entity_hint.name, 'engineering background');
  });

  await test('distill folding: >=2 lessons from one conversation run the distill tier; the fold succeeds and the loop persists neither the unfolded inputs nor the folded output', async () => {
    // The all-enabled run produced 2 moment lessons => the distill fold ran.
    // CORRECT BEHAVIOUR (mirrors the TS port; MM-33): with the fixed parser
    // the stub's fold answer SATISFIES the fold contract, so the fold
    // succeeds (folded 2 -> 1). But the loop drops the folded output (it has
    // no proposal object) and the inputs were folded away, so neither the 2
    // unfolded moment lessons nor the folded lesson persist.
    assert.strictEqual(transport.countFor('distill'), 1, 'distill called once');
    const foldReason = (summary.reasons || []).find((r) => r.phase === 'distill');
    assert.ok(foldReason, 'distill reason recorded in the run summary');
    assert.ok(
      /folded 2/.test(foldReason.reason),
      `fold success recorded (got ${foldReason.reason})`,
    );
    const rows = await store.listRows(USER_A, {});
    const kept = rows.filter(
      (r) =>
        r.lesson.startsWith('When the agent runs tool output, wait') ||
        r.lesson.startsWith('When the user repeats a correction'),
    );
    assert.strictEqual(
      kept.length,
      0,
      'no unfolded input lesson persisted after the successful fold',
    );
    const folded = rows.find((r) => r.lesson.includes('and when the user repeats a correction'));
    assert.ok(!folded, 'no folded lesson persisted: the loop drops the folded output');
  });

  await test('cost meter: per-phase accounting (combined/moment/distill/baseline separate, no fabricated split)', async () => {
    // MM-104 (D2): measure a FRESH combined run's meter in isolation. A new
    // transport + model layer (empty memo) over rewound pointers, so the
    // snapshot reflects only this run's combined routing: the suite's earlier
    // direct pass.run calls would otherwise pollute byPhase with a personal
    // phase, and a shared memo would serve the combined verdict from cache
    // (recording no new phase).
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const tM = stubTransport();
    const layerM = createModelLayer({ transport: tM, tiers: ALL_TIERS });
    const loopM = buildLoop({ store, modelLayer: layerM, adapter, promptStore });
    await loopM.runPass({ userIds: [USER_A] });
    const snap = layerM.meter.snapshot();
    // ONE attributable `combined` phase; no extraction/personal phases are
    // fabricated when the combined tier carried those calls.
    for (const phase of ['combined', 'moment', 'baseline', 'distill']) {
      assert.ok(snap.byPhase[phase], `phase ${phase} present in meter`);
      assert.ok(snap.byPhase[phase].calls > 0, `phase ${phase} has calls`);
    }
    assert.ok(!snap.byPhase.extraction, 'no extraction phase fabricated under combined routing');
    assert.ok(!snap.byPhase.personal, 'no personal phase fabricated under combined routing');
    assert.ok(snap.byUser[USER_A], 'per-user accounting present');
    assert.ok(snap.byUser[USER_A].calls >= 6);
  });

  // ── toggles ───────────────────────────────────────────────────────────────

  await test('toggle: agentImprovement disabled => skipped with reason, zero moment/baseline/distill calls', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const t2 = stubTransport();
    const layer2 = createModelLayer({ transport: t2, tiers: ALL_TIERS });
    const loop2 = buildLoop({
      store,
      modelLayer: layer2,
      adapter,
      promptStore,
      passesCfg: { agentImprovement: false },
    });
    const s = await loop2.runPass({ userIds: [USER_A] });
    assert.strictEqual(s.passes.agentImprovement.enabled, false);
    assert.strictEqual(s.passes.agentImprovement.reason, 'pass-disabled');
    assert.strictEqual(t2.countFor('moment'), 0, 'zero moment calls');
    assert.strictEqual(t2.countFor('baseline'), 0, 'zero baseline calls');
    assert.strictEqual(t2.countFor('distill'), 0, 'zero distill calls');
    // MM-104 (D3): extraction AND personalLearning are still both effective
    // (only agentImprovement was disabled), so the combined tier carries them.
    assert.strictEqual(
      t2.countFor('combined'),
      1,
      'the combined tier still fired (extraction+personal both effective)',
    );
    assert.strictEqual(
      t2.countFor('extraction'),
      0,
      'no separate extraction call under combined routing',
    );
    assert.strictEqual(
      t2.countFor('personal'),
      0,
      'no separate personal call under combined routing',
    );
  });

  await test('toggle: personalLearning disabled => skipped with reason, zero personal calls', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const t3 = stubTransport();
    const layer3 = createModelLayer({ transport: t3, tiers: ALL_TIERS });
    const loop3 = buildLoop({
      store,
      modelLayer: layer3,
      adapter,
      promptStore,
      passesCfg: { personalLearning: false },
    });
    const s = await loop3.runPass({ userIds: [USER_A] });
    assert.strictEqual(s.passes.personalLearning.enabled, false);
    assert.strictEqual(s.passes.personalLearning.reason, 'pass-disabled');
    assert.strictEqual(t3.countFor('personal'), 0, 'zero personal calls');
    // MM-104 (D3): personalLearning disabled => the combined path does NOT
    // fire (it requires BOTH passes effective); extraction runs alone.
    assert.strictEqual(
      t3.countFor('combined'),
      0,
      'combined does not fire when personalLearning is off',
    );
    assert.ok(t3.countFor('extraction') >= 1, 'extraction still ran alone');
    assert.ok(t3.countFor('moment') >= 1, 'agent-improvement still ran');
  });

  await test('toggle: extraction disabled => no extraction rows persisted, new passes unaffected', async () => {
    // Fresh user + conversation: no prior extraction row can exist, so
    // "the extraction lesson is absent" is a real assertion.
    const USER_C = 'b9-synthetic-c';
    await libDb.collection('conversations').insertOne(convoDoc(USER_C, 'conv-c-moment'));
    await libDb.collection('messages').insertMany(
      momentConvoMessages('conv-c-moment').map((m) =>
        Object.assign({}, m, {
          conversationId: 'conv-c-moment',
          messageId: m.messageId.replace('conv-a-moment', 'conv-c-moment'),
        }),
      ),
    );
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const t4 = stubTransport();
    const layer4 = createModelLayer({ transport: t4, tiers: ALL_TIERS });
    const passes = {
      agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
      personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
      runDistillSubPass: passesMod.runDistillSubPass,
    };
    const loop4 = createIngestionLoop({
      store,
      modelLayer: layer4,
      ingestAdapter: adapter,
      promptStore,
      passes,
      config: { memory: { mm: { ingest: { passes: { extraction: false } } } } },
    });
    const s = await loop4.runPass({ userIds: [USER_C] });
    assert.strictEqual(s.failedRows, 0);
    const rows = await store.listRows(USER_C, {});
    const extractionRows = rows.filter(
      (r) => r.lesson === 'User requires the build to be verified before a fix is claimed.',
    );
    assert.strictEqual(
      extractionRows.length,
      0,
      'extraction lesson not persisted when the pass is disabled',
    );
    // CORRECT BEHAVIOUR (mirrors the TS port; MM-33): the agent-improvement
    // pass still RUNS with extraction disabled (moment/baseline/distill
    // calls happen), but with the fixed parser the distill fold succeeds and
    // the loop drops the folded output, so no agent-improvement entity row
    // persists. The personal-learning pass is unaffected.
    assert.ok(t4.countFor('moment') >= 1, 'agent-improvement pass still ran (moment calls)');
    assert.ok(t4.countFor('distill') >= 1, 'distill fold ran');
    assert.ok(
      !rows.some((r) => r.entity.name === 'agent-improvement'),
      'no agent-improvement row persisted: the fold drops the moment rows',
    );
    assert.ok(
      rows.some((r) => r.entity.type === 'fact' && r.entity.scope === 'person'),
      'personal-learning rows persisted',
    );
  });

  // ── memoisation ───────────────────────────────────────────────────────────

  await test('memoisation: replay with the same prompt hash costs zero additional transport calls', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const t5 = stubTransport();
    const layer5 = createModelLayer({ transport: t5, tiers: ALL_TIERS });
    const loop5 = buildLoop({ store, modelLayer: layer5, adapter, promptStore });
    await loop5.runPass({ userIds: [USER_A] });
    const afterFirst = t5.calls.length;
    assert.ok(afterFirst > 0);
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    await loop5.runPass({ userIds: [USER_A] });
    assert.strictEqual(t5.calls.length, afterFirst, 'replay: zero new transport calls');
    assert.ok(
      layer5.meter.snapshot().cacheHits >= afterFirst,
      'every replayed call served from the memo cache',
    );
  });

  await test('memoisation: a prompt revision (appendRevision) => next run calls the transport again', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const t6 = stubTransport();
    const layer6 = createModelLayer({ transport: t6, tiers: ALL_TIERS });
    const loop6 = buildLoop({ store, modelLayer: layer6, adapter, promptStore });
    await loop6.runPass({ userIds: [USER_A] });
    const afterFirst = t6.calls.length;
    await promptStore.appendRevision(
      USER_A,
      'personal-learning',
      'Synthetic revision: also capture work constraints.',
      'admin',
    );
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    await loop6.runPass({ userIds: [USER_A] });
    // MM-104 (D6): the combined memo key hashes BOTH slot texts, so a
    // personal-learning revision rotates the combined key and the combined
    // tier is called again (the separate personal tier no longer runs).
    const combinedCalls = t6.calls.filter((c) => c.tier === 'combined').length;
    assert.strictEqual(
      combinedCalls,
      2,
      `combined tier called again after the personal-learning prompt edit (got ${combinedCalls})`,
    );
    assert.strictEqual(t6.calls.length, afterFirst + 1, 'only the combined-tier input changed');
  });

  // ── MM-58: extraction-prompt edit must invalidate cached extraction verdicts ──

  await test('MM-58: extraction memo key carries the memory-extraction promptHash and rotates on appendRevision', async () => {
    // Fresh user + conversation: this test edits a prompt, so it runs on its
    // own user (USER_A's revision trail is asserted by other tests).
    const USER_D = 'b9-synthetic-d';
    await libDb.collection('conversations').insertOne(convoDoc(USER_D, 'conv-d-memo'));
    await libDb.collection('messages').insertMany(
      momentConvoMessages('conv-d-memo').map((m) =>
        Object.assign({}, m, {
          conversationId: 'conv-d-memo',
          messageId: m.messageId.replace('conv-a-moment', 'conv-d-memo'),
        }),
      ),
    );
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});

    // ONE model layer (default in-memory memo) across all three runs: the
    // memo must survive the runs, and the edited prompt must miss it.
    const t9 = stubTransport();
    const layer9 = createModelLayer({ transport: t9, tiers: ALL_TIERS });
    const loop9 = createIngestionLoop({
      store,
      modelLayer: layer9,
      ingestAdapter: adapter,
      promptStore,
      passes: {
        agentImprovementPass: passesMod.createAgentImprovementPass({ promptStore }),
        personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
        runDistillSubPass: passesMod.runDistillSubPass,
      },
    });

    // Hash H1: the effective 'memory-extraction' prompt BEFORE any edit.
    const h1 = await promptStore.promptHash(USER_D, 'memory-extraction');

    // Run 1: every verdict (the combined call included) is memoised under its
    // key. MM-104 (D3/D6): extraction AND personalLearning are both effective,
    // so the COMBINED tier carries the extraction+personal work, and its memo
    // key joins the combinedPromptHash (sha256 of both slot texts + spec).
    await loop9.runPass({ userIds: [USER_D] });
    const ext1 = t9.calls.filter((c) => c.tier === 'combined');
    assert.strictEqual(ext1.length, 1, `one combined call in run 1 (got ${ext1.length})`);
    assert.ok(ext1[0].key, 'the transport received the memo key');
    const keyH1 = ext1[0].key;
    const callsAfterRun1 = t9.calls.length;

    // Run 2, prompts UNCHANGED, SAME layer (same memo): every verdict must
    // be a memo HIT (zero new transport calls, zero new LLM calls, the
    // meter counts the cache hits).
    // Run 2 re-reads the SAME conversation (pointers rewound, like every
    // other memo test in this suite): identical input + unchanged prompt =>
    // every verdict must be a memo HIT (zero transport calls, meter counts
    // the cache hits).
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    layer9.meter.resetRun();
    await loop9.runPass({ userIds: [USER_D] });
    assert.strictEqual(
      t9.calls.length,
      callsAfterRun1,
      `run 2: zero new transport calls, everything from the memo (got ${t9.calls.length - callsAfterRun1} new)`,
    );
    const snap9b = layer9.meter.snapshot();
    assert.strictEqual(snap9b.llmCalls, 0, 'run 2: zero LLM calls');
    assert.ok(
      snap9b.cacheHits >= callsAfterRun1,
      `run 2: every call served from the memo (cacheHits=${snap9b.cacheHits} for ${callsAfterRun1} calls)`,
    );

    // The edit: append a revision => promptHash rotates H1 -> H2.
    await promptStore.appendRevision(
      USER_D,
      'memory-extraction',
      'Synthetic revision: also capture project-state corrections.',
      'admin',
    );
    const h2 = await promptStore.promptHash(USER_D, 'memory-extraction');
    assert.notStrictEqual(h1, h2, 'the revision rotated the prompt hash');

    // Run 3, same input, edited prompt, SAME memo: the combined call must
    // be a MISS (the model layer calls the transport again) under a NEW key.
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    layer9.meter.resetRun();
    await loop9.runPass({ userIds: [USER_D] });
    const ext3 = t9.calls.filter((c) => c.tier === 'combined');
    assert.strictEqual(
      ext3.length,
      2,
      `combined called again after the prompt edit (got ${ext3.length} calls)`,
    );
    assert.notStrictEqual(ext3[1].key, keyH1, 'the memo key rotated with the prompt hash');

    // Negative control: the key material really is (tier + input + hash).
    // The pre-MM-58 key (no promptHash) differs, proving the hash is what
    // joined the key, not an incidental difference. MM-104: the tier string
    // is 'combined' and the hash is the D6 combinedPromptHash over both slots.
    const { memoKey } = require(path.join(MM_DIR, 'core', 'model.js'));
    const { combinedPromptHash } = require(path.join(MM_DIR, 'product-b', 'combined-prompt.js'));
    const shaped = ext3[0].input; // the transport already received the shaped input
    const extText = await promptStore.getEffectiveText(USER_D, 'memory-extraction');
    const perText = await promptStore.getEffectiveText(USER_D, 'personal-learning');
    const hCombined = combinedPromptHash(extText, perText);
    assert.strictEqual(
      memoKey('combined', shaped, hCombined),
      ext3[1].key,
      'run-3 key equals memoKey(combined, shaped, combinedHash)',
    );
    assert.notStrictEqual(
      memoKey('combined', shaped, undefined),
      keyH1,
      'the no-promptHash key is a different construction',
    );
  });

  // ── user isolation ────────────────────────────────────────────────────────

  await test('user isolation: user B never sees user A rows or prompts', async () => {
    // Ingest user B too (fresh pointers, own transport) so both have rows.
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const tB = stubTransport();
    const layerB = createModelLayer({ transport: tB, tiers: ALL_TIERS });
    const loopB = buildLoop({ store, modelLayer: layerB, adapter, promptStore });
    await loopB.runPass({ userIds: [USER_B] });
    const rowsA = await store.listRows(USER_A, {});
    const rowsB = await store.listRows(USER_B, {});
    assert.ok(rowsA.length > 0 && rowsB.length > 0);
    for (const r of rowsB) assert.strictEqual(r.userId, USER_B);
    for (const r of rowsA) assert.strictEqual(r.userId, USER_A);
    const idsA = new Set(rowsA.map((r) => r.id));
    for (const r of rowsB) assert.ok(!idsA.has(r.id), 'no row id shared across users');
    const histA = await promptStore.getHistory(USER_A, 'personal-learning');
    const histB = await promptStore.getHistory(USER_B, 'personal-learning');
    assert.ok(histA.every((h) => h.userId === USER_A));
    assert.ok(histB.every((h) => h.userId === USER_B));
    assert.ok(
      !histB.some((h) => h.text === 'Synthetic revision: also capture work constraints.'),
      'user B never sees user A revision',
    );
  });

  // ── zero-LLM regression ───────────────────────────────────────────────────

  await test('zero-LLM regression: no transport => all passes skip with reason codes, zero cost', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const zeroLayer = createModelLayer({}); // no transport: zero-LLM mode
    const zeroLoop = buildLoop({ store, modelLayer: zeroLayer, adapter, promptStore });
    const s = await zeroLoop.runPass({ userIds: [USER_A] });
    assert.strictEqual(s.proposals, 0, 'zero proposals without a transport');
    assert.strictEqual(s.persisted, 0);
    assert.strictEqual(zeroLayer.meter.snapshot().llmCalls, 0, 'zero LLM calls');
    const reasons = s.reasons.map((r) => r.reason).join(' | ');
    assert.ok(/zero-llm|no model transport/i.test(reasons), `zero-LLM reason recorded: ${reasons}`);
    // agentImprovement is NOT in the combined merge (D3), so it still runs and
    // records its own zero-LLM reason. personalLearning is carried by the
    // combined path (D3), which records the zero-LLM reason under pass
    // 'combined' instead of a separate personalLearning reason.
    assert.ok(
      s.reasons.some((r) => r.pass === 'agentImprovement'),
      'agent-improvement pass recorded a reason',
    );
    assert.ok(
      s.reasons.some((r) => r.pass === 'combined'),
      'the combined path recorded the zero-LLM reason (personalLearning is carried by it)',
    );
  });

  // ── pointers ──────────────────────────────────────────────────────────────

  await test('pointers: advance only for fully-processed conversations', async () => {
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const t7 = stubTransport();
    const layer7 = createModelLayer({ transport: t7, tiers: ALL_TIERS });
    const loop7 = buildLoop({ store, modelLayer: layer7, adapter, promptStore });
    const s = await loop7.runPass({ userIds: [USER_A] });
    const p = await adapter.getPointer(USER_A, 'conv-a-moment');
    assert.ok(p instanceof Date, 'fully-processed conversation pointer advanced');
    assert.strictEqual(s.users[0].pointersAdvanced, 1);

    // A failing pass over the conversation must block the pointer. MM-104
    // (D3): personalLearning is carried by the combined call, so the separate
    // pass that can still fail alongside combined is agentImprovement. Its
    // failure removes the conversation from processedConvs.
    await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
    const badPass = {
      run: async () => {
        throw new Error('synthetic pass failure');
      },
    };
    const loop8 = createIngestionLoop({
      store,
      modelLayer: layer7,
      ingestAdapter: adapter,
      promptStore,
      passes: {
        agentImprovementPass: badPass,
        personalLearningPass: passesMod.createPersonalLearningPass({ promptStore }),
        runDistillSubPass: passesMod.runDistillSubPass,
      },
    });
    const s8 = await loop8.runPass({ userIds: [USER_A] });
    assert.ok(
      s8.errors.some((e) => /synthetic pass failure/.test(e.error)),
      'pass failure recorded',
    );
    const p8 = await adapter.getPointer(USER_A, 'conv-a-moment');
    assert.strictEqual(p8, null, 'pointer NOT advanced when a pass failed');
  });

  await test('teardown: drop mm_b9_eval and print db list AFTER', async () => {
    await store.close();
    await promptStore.close();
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
