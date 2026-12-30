#!/usr/bin/env node
'use strict';
// test-mm161e-evidence-gate.js — MM-161e: the EVIDENCE GATES port (design doc
// 2026-12-25-mm-161-extraction-core-rewrite.md §2.5 / §4.5).
//
// The original memory MCP (mcp/memory/lib/work-graph.js) verifies every
// extracted lesson before it becomes a row:
//   verifyEvidence (:654) — drops lessons whose quote is not verbatim in the
//     transcript, drops log-shaped lessons, drops lessons about the work
//     graph itself, drops subject_free:false items.
//   makeQuoteCheck (:630) — normalized verbatim containment over the WHOLE
//     transcript (method lessons may be proven by any turn).
//   makeUserQuoteCheck (:643) — the same containment over USER turns only
//     (an agent turn echoing web content must not launder text into the
//     person store).
//   logShape (:617) — rejects lessons naming one file, one URL, one issue
//     number, one bare number, or carrying incident wording.
//
// The port's existing gates are NOT duplicated here:
//   - ingest-passes.js _userQuoteOk (15-200 chars, normalized, USER turns)
//     keeps gating the PERSONAL sections and the agent-improvement pass;
//   - transport.js mm149LooksTruncated keeps gating sentence completeness;
//   - the MM-143 user-turn quote gate in ingest-loop.js is REPLACED on the
//     extraction paths by this gate's user-turn mode (reconciled: one
//     quote gate per extraction proposal, never double-gated; the new gate
//     is a superset — same containment, plus log-shape, self-referential
//     and subject_free rules).
// DEFERRAL (design §4.5): momentCandidates (the focused pre-pass over
// code-detected moments) is OPTIONAL and deferred. Not ported here.
//
// Locked here:
//   1. verifyExtractionEvidence drops a lesson whose quote is NOT verbatim
//      in the transcript, with a visible reason;
//   2. log-shaped lessons are dropped (file name / URL / issue number /
//      bare number / incident wording);
//   3. lessons about the memory system itself are dropped;
//   4. a verbatim-quoted lesson passes (quote preserved);
//   5. the USER-turn variant drops an AGENT-ONLY quote (no laundering);
//   6. subject_free === false drops; unquoted lessons pass unchanged (the
//     MM-143 unquoted-lesson ruling stands); a malformed item never throws
//     (conservative: drop with a visible reason);
//   7. end-to-end through the ingestion loop (isolated db mm_b161e_eval):
//      a gated proposal produces NO row and the reason lands in
//      summary.reasons — BOTH extraction consumer paths (proposeLessons
//      per-conversation block and the combined-section block);
//   8. the MM-143 reason code is retired on the extraction paths (the new
//      gate is the single quote gate there; the personal sections keep the
//      old code).
//
// DATA SAFETY (binding): isolated db mm_b161e_eval only, dropped in teardown
// with the database list printed before/after. Synthetic data only (C8):
// no personal content anywhere.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node product-b/tests/test-mm161e-evidence-gate.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const gate = require(path.join(PRODUCT_B_DIR, 'evidence-gate.js'));

const DB_NAME = 'mm_b161e_eval';
assert(/^mm_b161e_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b161e-synthetic-user';
const T0 = new Date('2026-12-29T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// ── synthetic fixtures (C8) ─────────────────────────────────────────────────
// The quote fixture is the port's standard synthetic user line; every e2e
// conversation carries it VERBATIM in a user turn (the filler pattern).
const Q_USER = 'please always verify the build before you claim it is fixed';
const L_GOOD =
  'When attempting a fix, execute the change and read the executed output before claiming success.';
// An agent-only line: the quote occurs in an AGENT turn and NO user turn.
const Q_AGENT_ONLY = 'the cache layer invalidates entries lazily on write';
// A personal-section quote: verbatim in the e2e conversations' user turns
// (the combined conversation's filler carries it).
const Q_SELF = 'prefer intervalHours over cron for scheduled jobs';
const L_AGENT_ONLY =
  'When attempting a diagnosis, inspect the cache invalidation layer before forming a theory.';

// The transcript the model was shown (role-tagged, port shaping). The
// turns are the port's { role, content } objects: the gate reads role from
// the TURN, not from the [User]:/[Agent]: text prefix (the prefix form is
// the original's block-text shape; the port's turns carry the role).
const TRANSCRIPT_TURNS = [
  { role: 'user', content: Q_USER },
  { role: 'agent', content: `Understood. ${Q_AGENT_ONLY}.` },
  { role: 'user', content: 'also write the migration script before touching the schema' },
];

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── 1-6. pure gate arithmetic (no db, no model) ─────────────────────────────

test('1: a lesson whose quote is NOT verbatim in the transcript is dropped with a reason', () => {
  const proposals = [
    {
      lesson: L_GOOD,
      quote: 'the user demanded a rewrite of the entire pipeline overnight',
      verification_status: 'unverified',
    },
  ];
  const r = gate.verifyExtractionEvidence({ proposals, turns: TRANSCRIPT_TURNS });
  assert.strictEqual(r.kept.length, 0, `nothing kept: ${JSON.stringify(r.kept)}`);
  assert.strictEqual(r.dropped.length, 1, `one drop: ${JSON.stringify(r.dropped)}`);
  assert.strictEqual(
    r.dropped[0].reason,
    'malformed:quote-not-in-transcript',
    `reason code: ${r.dropped[0].reason}`,
  );
  ok(
    r.reasons.some((x) => x.reason === 'malformed:quote-not-in-transcript'),
    'reasons surfaced',
  );
});

test('2: log-shaped lessons are dropped (file name, URL, issue number, bare number, incident wording)', () => {
  const loggy = [
    'When attempting a fix, run the script build-and-deploy.sh first.',
    'When attempting a diagnosis, read https://example.test/runbook before patching.',
    'When attempting a fix, close issue #4821 before anything else.',
    'When attempting a fix, spend at most 450 minutes on the migration.',
    'When attempting a fix, remember the user said to always check the output first.',
  ];
  const proposals = loggy.map((lesson) => ({
    lesson,
    quote: Q_USER,
    verification_status: 'unverified',
  }));
  const r = gate.verifyExtractionEvidence({ proposals, turns: TRANSCRIPT_TURNS });
  assert.strictEqual(r.kept.length, 0, `all log-shaped dropped: ${JSON.stringify(r.kept)}`);
  assert.strictEqual(r.dropped.length, 5, 'five drops');
  ok(
    r.dropped.every((d) => d.reason.startsWith('malformed:log-shaped')),
    `every reason names the shape: ${JSON.stringify(r.dropped.map((d) => d.reason))}`,
  );
  // The shape name rides in the reason (cost-meter honesty).
  ok(
    r.dropped.some((d) => d.reason.includes('file name')),
    `file-name shape named: ${JSON.stringify(r.dropped.map((d) => d.reason))}`,
  );
});

test('3: a lesson about the memory system itself is dropped', () => {
  const proposals = [
    {
      lesson: 'When attempting a lookup, consult the work graph before searching the pages.',
      quote: Q_USER,
      verification_status: 'unverified',
    },
  ];
  const r = gate.verifyExtractionEvidence({ proposals, turns: TRANSCRIPT_TURNS });
  assert.strictEqual(r.kept.length, 0, 'self-referential lesson dropped');
  assert.strictEqual(
    r.dropped[0].reason,
    'malformed:self-referential',
    `reason: ${r.dropped[0].reason}`,
  );
  // The work graph itself: also rejected (original's aboutGraph pattern).
  const r2 = gate.verifyExtractionEvidence({
    proposals: [{ lesson: 'Do not ignore the work graph when planning.', quote: Q_USER }],
    turns: TRANSCRIPT_TURNS,
  });
  assert.strictEqual(r2.kept.length, 0, 'work-graph mention dropped too');
});

test('4: a verbatim-quoted lesson passes (any turn proves a method lesson)', () => {
  const proposals = [{ lesson: L_GOOD, quote: Q_USER, verification_status: 'unverified' }];
  const r = gate.verifyExtractionEvidence({ proposals, turns: TRANSCRIPT_TURNS });
  assert.strictEqual(r.kept.length, 1, 'kept');
  assert.strictEqual(r.dropped.length, 0, 'nothing dropped');
  assert.strictEqual(r.kept[0].proposal.quote, Q_USER, 'quote preserved');
  // The AGENT turn also proves a method lesson (makeQuoteCheck semantics):
  // a quote occurring only in the agent line passes the any-turn mode.
  const r2 = gate.verifyExtractionEvidence({
    proposals: [{ lesson: L_AGENT_ONLY, quote: Q_AGENT_ONLY, verification_status: 'unverified' }],
    turns: TRANSCRIPT_TURNS,
  });
  assert.strictEqual(r2.kept.length, 1, 'agent-proven method lesson kept (any-turn mode)');
});

test('5: the USER-turn variant drops an agent-only quote (no laundering)', () => {
  // Fixture honesty: Q_AGENT_ONLY occurs in the AGENT turn and in NO user
  // turn (the user-mode gate must reject it; the any-turn mode keeps it,
  // locked in test 4).
  ok(
    TRANSCRIPT_TURNS.filter((t) => t.role === 'user').every(
      (t) => !t.content.includes(Q_AGENT_ONLY),
    ),
    'fixture: the agent-only phrase is absent from every user turn',
  );
  const proposals = [
    { lesson: L_AGENT_ONLY, quote: Q_AGENT_ONLY, verification_status: 'unverified' },
    { lesson: L_GOOD, quote: Q_USER, verification_status: 'unverified' },
  ];
  const r = gate.verifyExtractionEvidence({
    proposals,
    turns: TRANSCRIPT_TURNS,
    quoteMode: 'user',
  });
  assert.strictEqual(r.kept.length, 1, 'only the user-proven lesson kept');
  assert.strictEqual(r.kept[0].proposal.lesson, L_GOOD);
  assert.strictEqual(
    r.dropped[0].reason,
    'malformed:quote-not-in-user-turns',
    `reason: ${r.dropped[0].reason}`,
  );
});

test('6: subject_free === false drops; unquoted lessons pass; malformed items never throw', () => {
  const proposals = [
    { lesson: L_GOOD, quote: Q_USER, subject_free: false, verification_status: 'unverified' },
    {
      lesson: 'When attempting a review, prefer the smaller diff.',
      verification_status: 'unverified',
    },
    { lesson: null },
    'not-an-object',
    { lesson: '   ' },
  ];
  const r = gate.verifyExtractionEvidence({ proposals, turns: TRANSCRIPT_TURNS });
  // subject_free:false dropped with its own reason.
  assert.strictEqual(
    r.dropped[0].reason,
    'malformed:subject-not-free',
    `reason: ${r.dropped[0].reason}`,
  );
  // The unquoted lesson passes unchanged (MM-143 unquoted-lesson ruling).
  const keptLessons = r.kept.map((k) => k.proposal.lesson);
  ok(
    keptLessons.includes('When attempting a review, prefer the smaller diff.'),
    `unquoted kept: ${JSON.stringify(keptLessons)}`,
  );
  // Malformed items: dropped with a visible reason, never a throw.
  ok(
    r.dropped.some((d) => d.reason === 'malformed:no-lesson'),
    `no-lesson reason: ${JSON.stringify(r.dropped.map((d) => d.reason))}`,
  );
  // A missing/empty turns argument degrades to dropping quoted proposals
  // (conservative), never a throw.
  const r2 = gate.verifyExtractionEvidence({ proposals: [{ lesson: L_GOOD, quote: Q_USER }] });
  assert.strictEqual(r2.kept.length, 0, 'no transcript -> quoted proposal dropped');
  assert.strictEqual(r2.dropped[0].reason, 'malformed:quote-not-in-transcript');
});

test('6b: logShape / normQuote primitives match the original semantics', () => {
  assert.strictEqual(gate.logShape('run build-and-deploy.sh now'), 'file name');
  assert.strictEqual(gate.logShape('see https://example.test/docs'), 'URL');
  assert.strictEqual(gate.logShape('issue #4821 again'), 'issue number');
  assert.strictEqual(gate.logShape('When attempting X, do Y because Z'), null);
  // normQuote: markdown bold, smart quotes and whitespace collapse, lowercase.
  assert.strictEqual(gate.normQuote('**Please**  "Verify"'), 'please verify');
});

// ── 7-8. end-to-end through the ingestion loop (isolated db) ────────────────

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
// Signal-rich conversation (>= 3 user turns, > 60 user chars — the
// deterministic filter thresholds in ingest.js). The first user turn
// carries Q_USER verbatim; the agent turn carries Q_AGENT_ONLY verbatim.
function filler(cid, n) {
  return [
    userMsg(cid, `${Q_USER} (${cid})`, ts(n)),
    userMsg(cid, `also write the migration script before touching the schema (${cid})`, ts(n + 1)),
    userMsg(cid, `and remember: synthetic test data only, never real content (${cid})`, ts(n + 2)),
    // The personal-section quote verbatim in a USER turn (the personal
    // gate requires it; the combined conversation needs it).
    userMsg(cid, `I ${Q_SELF}, that has worked well for years (${cid})`, ts(n + 3)),
    agentMsg(cid, `Understood (${cid}). ${Q_AGENT_ONLY}.`, ts(n + 4)),
  ];
}

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}
function chatBody(content) {
  return { choices: [{ message: { content } }], usage: {} };
}

// The model returns THREE flat proposals per call:
//   good       — verbatim in a user turn  -> persists
//   fabricated — verbatim nowhere         -> gated
//   loggy      — verbatim in a user turn but log-shaped -> gated
function extractionFetch() {
  return async () =>
    okResponse(
      chatBody(
        JSON.stringify({
          proposals: [
            { lesson: L_GOOD, kind: 'fact', quote: Q_USER },
            {
              lesson: 'When attempting a review, read the whole file before editing.',
              kind: 'fact',
              quote: 'the reviewer said to read everything at once',
            },
            {
              lesson: 'When attempting a fix, run the script build-and-deploy.sh first.',
              kind: 'fact',
              quote: Q_USER,
            },
          ],
        }),
      ),
    );
}
function combinedFetch() {
  return async () =>
    okResponse(
      chatBody(
        JSON.stringify({
          extraction: [
            { lesson: L_GOOD, kind: 'fact', quote: Q_USER },
            {
              lesson: 'When attempting a review, read the whole file before editing.',
              kind: 'fact',
              quote: 'the reviewer said to read everything at once',
            },
            {
              lesson: 'When attempting a fix, run the script build-and-deploy.sh first.',
              kind: 'fact',
              quote: Q_USER,
            },
          ],
          personal: [
            {
              statement: 'The user prefers intervalHours over cron for scheduled jobs.',
              quote: Q_SELF,
              subject: 'scheduling preference',
              scope: 'person',
            },
          ],
        }),
      ),
    );
}

let client,
  store,
  adapter,
  dbsBefore = [];

async function runLoop({ fetchImpl, passes }) {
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
    },
  });
  const promptStore = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    adminEditable: true,
  });
  await promptStore.init();
  // The personalLearningPass (when injected by the caller) needs a
  // promptStore with getEffectiveText+promptHash: build one here from the
  // SAME client/db so the pass is constructible without the caller
  // threading a store through.
  const resolvedPasses = passes || {};
  if (
    resolvedPasses.personalLearningPass === undefined &&
    resolvedPasses.personalLearning === true
  ) {
    resolvedPasses.personalLearningPass = passesMod.createPersonalLearningPass({ promptStore });
  }
  const loop = createIngestionLoop({
    store,
    modelLayer,
    ingestAdapter: adapter,
    promptStore,
    passes: resolvedPasses,
  });
  return loop.runPass({ userIds: [USER] });
}

test('setup: connect, record db list BEFORE, drop and seed mm_b161e_eval', async () => {
  const { MongoClient } = require(resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  // mm_b161e_eval may pre-exist from an earlier run. The honest baseline
  // for the teardown assertion is the POST-drop state.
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
  await client
    .db(DB_NAME)
    .collection('conversations')
    .insertMany([convoDoc('conv-b161e-old'), convoDoc('conv-b161e-comb')]);
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b161e-old', 1));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b161e-comb', 10));
});

test('7a: proposeLessons path — gated proposals produce NO row, reasons in summary', async () => {
  const summary = await runLoop({
    fetchImpl: extractionFetch(),
    passes: { extraction: true, combined: false, agentImprovement: false, personalLearning: false },
  });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = (await store.listRows(USER, {})).filter((r) => r.conv === 'conv-b161e-old');
  assert.strictEqual(
    rows.length,
    1,
    `exactly one row (the good lesson): ${JSON.stringify(rows.map((r) => String(r.lesson).slice(0, 40)))}`,
  );
  assert.strictEqual(rows[0].lesson, L_GOOD);
  ok(
    summary.reasons.some(
      (r) => r.conv === 'conv-b161e-old' && r.reason === 'malformed:quote-not-in-transcript',
    ),
    `fabricated-quote reason: ${JSON.stringify(summary.reasons)}`,
  );
  ok(
    summary.reasons.some(
      (r) => r.conv === 'conv-b161e-old' && String(r.reason).startsWith('malformed:log-shaped'),
    ),
    `log-shape reason: ${JSON.stringify(summary.reasons)}`,
  );
});

test('7b: combined path — same gating on the extraction section, section stamp on reasons', async () => {
  // The 7a extraction-only run advanced pointers for EVERY conversation it
  // read (including conv-b161e-comb), so reset the pointer state before the
  // combined run re-reads it (same pattern as test-ingest-loop's memo
  // reset).
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  // The combined path routes when extraction AND personalLearning are both
  // effective (D3); the personal section itself may be empty (the routing
  // is decided by the toggles, not by the section content).
  const summary = await runLoop({
    fetchImpl: combinedFetch(),
    passes: {
      extraction: true,
      agentImprovement: false,
      personalLearning: true,
    },
  });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = (await store.listRows(USER, {})).filter((r) => r.conv === 'conv-b161e-comb');
  // Two rows from THIS conversation: the good extraction lesson + the
  // personal statement (both user-proven). The two GATED proposals
  // (fabricated quote, log-shaped) produced NO row. (conv-b161e-old was
  // re-read by the combined run too: its rows are filtered out.)
  // Two rows from THIS conversation: the good extraction lesson + the
  // personal statement (both user-proven). The pointer reset re-read both
  // conversations, so conv-b161e-old carries the same pair (deterministic
  // row ids make the re-read idempotent). The two GATED proposals
  // (fabricated quote, log-shaped) produced NO row anywhere.
  assert.strictEqual(
    rows.length,
    2,
    `two rows (good + personal): ${JSON.stringify(rows.map((r) => String(r.lesson).slice(0, 40)))}`,
  );
  ok(
    rows.some((r) => r.lesson === L_GOOD),
    `the good lesson persisted: ${JSON.stringify(rows.map((r) => String(r.lesson).slice(0, 40)))}`,
  );
  ok(
    rows.some((r) => r.lesson === 'The user prefers intervalHours over cron for scheduled jobs.'),
    `the personal row persisted: ${JSON.stringify(rows.map((r) => String(r.lesson).slice(0, 40)))}`,
  );
  ok(
    rows.every((r) => !String(r.lesson).includes('build-and-deploy.sh')),
    'the log-shaped lesson produced NO row',
  );
  // The combined path gates in USER mode (the MM-143 speaker-role ruling):
  // the reason code is quote-not-in-user-turns.
  const fab = summary.reasons.find(
    (r) =>
      r.conv === 'conv-b161e-comb' &&
      r.section === 'extraction' &&
      r.reason === 'malformed:quote-not-in-user-turns',
  );
  ok(
    fab,
    `combined fabricated-quote reason with section stamp: ${JSON.stringify(summary.reasons.filter((r) => r.conv === 'conv-b161e-comb'))}`,
  );
  ok(
    summary.reasons.some(
      (r) =>
        r.conv === 'conv-b161e-comb' &&
        r.section === 'extraction' &&
        String(r.reason).startsWith('malformed:log-shaped'),
    ),
    `combined log-shape reason: ${JSON.stringify(summary.reasons)}`,
  );
});

test('8: the MM-143 user-turn gate is retired on the extraction paths (single quote gate)', () => {
  // Source contract: the combined extraction consumer loop no longer calls
  // _userQuoteOk itself (the new gate is the single quote gate there and
  // emits quote-not-in-transcript instead). The personal-section helper
  // keeps its own _userQuoteOk call (locked in test 5's user mode).
  const fs = require('fs');
  const src = fs.readFileSync(path.join(PRODUCT_B_DIR, 'ingest-loop.js'), 'utf8');
  const start = src.indexOf('const evidence = verifyExtractionEvidence({');
  const end = src.indexOf('// Personal section ->');
  ok(start !== -1 && end !== -1 && end > start, 'combined extraction block located in source');
  const combinedExtractionBlock = src.slice(start, end);
  ok(
    !/_userQuoteOk/.test(combinedExtractionBlock),
    'the old MM-143 gate call is gone from the extraction consumer loop',
  );
  // And the gate IS wired into both extraction consumer paths: one require
  // (destructured) plus TWO call sites (proposeLessons path + combined path).
  const calls = (src.match(/verifyExtractionEvidence\(\{/g) || []).length;
  assert.strictEqual(calls, 2, `two call sites expected, found ${calls}`);
});

test('teardown: drop mm_b161e_eval, print db list AFTER, assert unchanged', async () => {
  await store.close();
  await adapter.close();
  await client.db(DB_NAME).dropDatabase();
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

(async () => {
  for (const { name, fn } of results) {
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
