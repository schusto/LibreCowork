#!/usr/bin/env node
'use strict';
// test-mm101-paste-hygiene.js — MM-101: per-turn input hygiene. 87% of the
// 2026-12-15 ingest tokens were pasted terminal output (docker logs, run
// summaries, JSON) inside single user turns; the `text` field was sent to
// the model unfiltered, and MIN_USER_CHARS counted raw text.
//
// What this test pins (all deterministic, NO LLM in the filter):
//   1. Per-turn paste detection in the shaping step of BOTH proposeLessons
//      (ingest.js) and the personal-learning pass (ingest-passes.js): a
//      pasted-output turn is replaced by "[user pasted terminal output:
//      N chars, omitted]" in the model input, and in the batch turns.
//   2. Hard per-turn cap (default 8,000 chars, configurable via
//      createIngestAdapter({ maxTurnChars }) / createPersonalLearningPass
//      ({ maxTurnChars })): one paste can never dominate a transcript;
//      oversized turns get the same omission marker.
//   3. The signal filter counts CLEANED text: a conversation whose signal is
//      3 real sentences amid a 75k-char paste still qualifies (extraction),
//      and the personal pass quotes the real turn, not the paste.
//   4. The whole-conversation TOOL_HEAVY_RATIO gate still works (additive,
//      not replaced).
//
// Fixture (handover §MM-101): one ~50k-char paste + 3 short real user turns.
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm101_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only (C8 gate): no personal content.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm101-paste-hygiene.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));

const DB_NAME = 'mm_mm101_eval'; // isolated test db, never anything else
assert(/^mm_mm101_eval/.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm101-synthetic-user';
const CONV = 'mm101-synthetic-conv';

const PASTE_MARKER = '[user pasted terminal output:';

// ── fixtures ────────────────────────────────────────────────────────────────

// ~50k chars of deterministic docker-log-shaped text with terminal prompt
// markers: this is the paste the filter must recognize.
const PASTE = (() => {
  const lines = [];
  for (let i = 0; i < 200; i++) {
    lines.push(`erik@host:/srv/app$ docker logs --tail 20 cowork-api-${i}`);
    lines.push(
      `{"level":"info","ts":"2026-12-15T19:4${i % 6}:00.000Z","msg":"request handled","route":"/api/${i}","status":200,"dur_ms":${i % 97}}`,
    );
    lines.push(`npm warn deprecated inflight@1.0.6: ${'x'.repeat(40)}${i}`);
  }
  return lines.join('\n');
})();

const REAL_TURNS = [
  'please always verify the build before you claim it is fixed',
  'the nightly ingest must never run against the live database',
  'keep the review UI as the gate for every assumption',
];

const T0 = new Date('2026-12-15T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

function turnsWithPaste() {
  return [
    { role: 'user', content: REAL_TURNS[0], createdAt: ts(0), conversationId: CONV },
    {
      role: 'agent',
      content: 'Understood. I will verify before claiming.',
      createdAt: ts(1),
      conversationId: CONV,
    },
    { role: 'user', content: PASTE, createdAt: ts(2), conversationId: CONV },
    {
      role: 'agent',
      content: 'The log shows the ingest completed normally.',
      createdAt: ts(3),
      conversationId: CONV,
    },
    { role: 'user', content: REAL_TURNS[1], createdAt: ts(4), conversationId: CONV },
    {
      role: 'agent',
      content: 'Noted: never against the live database.',
      createdAt: ts(5),
      conversationId: CONV,
    },
    { role: 'user', content: REAL_TURNS[2], createdAt: ts(6), conversationId: CONV },
  ];
}

// Counting model-layer stub: records the shaped input per tier.
function recordingLayer(verdictFor) {
  const layer = {
    calls: [],
    async call(tier, req) {
      layer.calls.push({ tier, input: String(req.input || '') });
      return { verdict: verdictFor(tier) };
    },
  };
  return layer;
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

let client, promptStore;
let dbsBefore = [];

async function main() {
  // ── setup ─────────────────────────────────────────────────────────────────
  test('connect to live Mongo, record db list BEFORE, seed prompt store', async () => {
    const { MongoClient } = require(storeMod.resolveDriverPath());
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
    await client.db(DB_NAME).dropDatabase();
    promptStore = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
    await promptStore.init();
    ok(
      PASTE.length > 40000 && PASTE.length < 60000,
      `paste fixture is ~50k chars (got ${PASTE.length})`,
    );
  });

  // ── 1. extraction pass (ingest.js proposeLessons) ─────────────────────────
  test('(1a) proposeLessons: shaped input is under the cap and the paste is marked', async () => {
    const { createIngestAdapter } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
    const adapter = createIngestAdapter({
      mongoClient: client,
      dbName: DB_NAME,
      stateDbName: DB_NAME,
    });
    const layer = recordingLayer(() => ({ verdict: 'ok', proposals: [] }));
    const out = await adapter.proposeLessons({
      modelLayer: layer,
      userId: USER,
      conversations: turnsWithPaste(),
    });
    eq(out.length, 1, `conversation NOT skipped (got ${out.length} batches)`);
    const input = layer.calls[0].input;
    ok(
      input.length < 2000,
      `shaped input must be small, not dominated by the paste (got ${input.length} chars)`,
    );
    ok(
      input.includes(PASTE_MARKER),
      `the paste must be replaced by the omission marker in the shaped input (got:\n${input.slice(0, 400)}...)`,
    );
    for (const t of REAL_TURNS) {
      ok(input.includes(t), `real user turn survived shaping: "${t}"`);
    }
  });

  test('(1b) proposeLessons: batch turns carry the marker instead of the paste', async () => {
    const { createIngestAdapter } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
    const adapter = createIngestAdapter({
      mongoClient: client,
      dbName: DB_NAME,
      stateDbName: DB_NAME,
    });
    const layer = recordingLayer(() => ({ verdict: 'ok', proposals: [] }));
    const out = await adapter.proposeLessons({
      modelLayer: layer,
      userId: USER,
      conversations: turnsWithPaste(),
    });
    const pasteTurn = out[0].batch.turns.find((t) => t.text.includes(PASTE_MARKER));
    ok(pasteTurn, 'batch turn for the paste carries the omission marker');
    ok(
      pasteTurn.text === `${PASTE_MARKER} ${PASTE.length} chars, omitted]`,
      `marker carries the original char count (got "${pasteTurn.text}")`,
    );
    for (const t of REAL_TURNS) {
      ok(
        out[0].batch.turns.some((bt) => bt.text.includes(t)),
        `real turn kept in batch: "${t}"`,
      );
    }
  });

  test('(1c) signal filter counts CLEANED text: 3 real sentences amid a 75k paste still qualify', async () => {
    const { createIngestAdapter } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
    const adapter = createIngestAdapter({
      mongoClient: client,
      dbName: DB_NAME,
      stateDbName: DB_NAME,
    });
    // 75k of paste: cleaned user chars are only the 3 real turns (~140 chars),
    // above MIN_USER_CHARS=60; raw counting would pass too, so ALSO pin that
    // the helper measures cleaned text directly.
    const bigPaste = PASTE + '\n' + PASTE.slice(0, 20000); // ~75k
    const turns = [
      { role: 'user', content: REAL_TURNS[0], createdAt: ts(0), conversationId: 'c-clean' },
      { role: 'user', content: bigPaste, createdAt: ts(1), conversationId: 'c-clean' },
      { role: 'user', content: REAL_TURNS[1], createdAt: ts(2), conversationId: 'c-clean' },
      { role: 'user', content: REAL_TURNS[2], createdAt: ts(3), conversationId: 'c-clean' },
    ];
    const layer = recordingLayer(() => ({ verdict: 'ok', proposals: [] }));
    const out = await adapter.proposeLessons({
      modelLayer: layer,
      userId: USER,
      conversations: turns,
    });
    eq(out.length, 1, 'conversation with 3 real sentences amid a 75k paste is NOT skipped');
    // Direct helper check: cleaned chars, not raw.
    const cleaned = adapter._signalFilter(turns);
    eq(cleaned.skip, false, '_signalFilter: qualifies on cleaned text');
    if (typeof adapter._cleanedUserChars === 'function') {
      const n = adapter._cleanedUserChars(turns);
      ok(n < 300, `cleaned user chars must exclude the paste (got ${n})`);
      ok(n >= 60, `cleaned user chars still above MIN_USER_CHARS (got ${n})`);
    }
  });

  test('(1d) TOOL_HEAVY_RATIO gate still skips a tool-heavy conversation (additive)', async () => {
    const { createIngestAdapter } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
    const adapter = createIngestAdapter({
      mongoClient: client,
      dbName: DB_NAME,
      stateDbName: DB_NAME,
    });
    const turns = [];
    for (let i = 0; i < 3; i++) {
      turns.push({
        role: 'user',
        content: REAL_TURNS[i],
        createdAt: ts(i),
        conversationId: 'c-tool',
      });
      turns.push({
        role: 'agent',
        content: `{"result":"raw json tool output ${i}","ok":true}`,
        createdAt: ts(i + 10),
        conversationId: 'c-tool',
      });
    }
    const layer = recordingLayer(() => ({ verdict: 'ok', proposals: [] }));
    const out = await adapter.proposeLessons({
      modelLayer: layer,
      userId: USER,
      conversations: turns,
    });
    eq(out.length, 0, 'tool-heavy conversation still skipped by the whole-conversation gate');
    eq(layer.calls.length, 0, 'no model call for a skipped conversation');
  });

  // ── 2. hard per-turn cap, configurable ────────────────────────────────────
  test('(2) per-turn cap: an oversized NON-paste turn is truncated with the marker; cap is configurable', async () => {
    const { createIngestAdapter } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
    const longProse = 'the deployment runs inside the container and never on the host. '.repeat(
      1000,
    ); // ~76k chars, no paste signal
    const turns = [
      { role: 'user', content: REAL_TURNS[0], createdAt: ts(0), conversationId: 'c-cap' },
      { role: 'user', content: longProse, createdAt: ts(1), conversationId: 'c-cap' },
      { role: 'user', content: REAL_TURNS[2], createdAt: ts(2), conversationId: 'c-cap' },
    ];
    const layer = recordingLayer(() => ({ verdict: 'ok', proposals: [] }));
    const adapter = createIngestAdapter({
      mongoClient: client,
      dbName: DB_NAME,
      stateDbName: DB_NAME,
    });
    const out = await adapter.proposeLessons({
      modelLayer: layer,
      userId: USER,
      conversations: turns,
    });
    eq(out.length, 1, 'capped conversation still qualifies');
    const cappedTurn = out[0].batch.turns.find((t) => t.text.startsWith('[turn truncated:'));
    ok(
      cappedTurn,
      `oversized turn is capped with the truncation marker (got turn lengths: ${out[0].batch.turns.map((t) => t.text.length).join(',')})`,
    );
    ok(
      cappedTurn.text.includes(`${longProse.length} chars, omitted`),
      'marker carries the original length',
    );
    // The cap is PER TURN: the capped turn contributes marker + cap chars;
    // the transcript as a whole stays bounded by turns x cap, not by the paste.
    ok(
      layer.calls[0].input.length < 8400,
      `shaped input bounded by the per-turn cap (got ${layer.calls[0].input.length} chars)`,
    );

    // Configurable: a small cap changes the outcome for a medium turn.
    const adapter2 = createIngestAdapter({
      mongoClient: client,
      dbName: DB_NAME,
      stateDbName: DB_NAME,
      maxTurnChars: 200,
    });
    const medium = 'x'.repeat(500); // below default cap, above configured 200
    const turns2 = [
      { role: 'user', content: REAL_TURNS[0], createdAt: ts(0), conversationId: 'c-cap2' },
      { role: 'user', content: medium, createdAt: ts(1), conversationId: 'c-cap2' },
      { role: 'user', content: REAL_TURNS[2], createdAt: ts(2), conversationId: 'c-cap2' },
    ];
    const layer2 = recordingLayer(() => ({ verdict: 'ok', proposals: [] }));
    await adapter2.proposeLessons({ modelLayer: layer2, userId: USER, conversations: turns2 });
    ok(layer2.calls[0].input.includes('[turn truncated:'), 'maxTurnChars option takes effect');
    ok(
      !layer2.calls[0].input.includes(medium),
      'oversized content is not in the input under the configured cap',
    );
  });

  // ── 3. personal pass (ingest-passes.js) ────────────���──────────────────────
  test('(3) personal pass: paste is marked in the transcript, real turns survive, quote gate works', async () => {
    const pass = passesMod.createPersonalLearningPass({ promptStore });
    const quote = REAL_TURNS[1]; // 15-200 chars: passes the quote gate
    const layer = recordingLayer(() => ({
      verdict: 'ok',
      proposals: [
        {
          statement: 'The nightly ingest must never run against the live database.',
          quote,
          subject: 'ingest safety rule',
          scope: 'person',
        },
      ],
    }));
    const res = await pass.run({
      userId: USER,
      conversationId: CONV,
      turns: turnsWithPaste(),
      modelLayer: layer,
    });
    const input = layer.calls[0].input;
    ok(
      input.includes(PASTE_MARKER),
      `personal-pass transcript must mark the paste (got input tail:\n${input.slice(-600)})`,
    );
    ok(!input.includes('docker logs'), 'raw paste content must not reach the model');
    ok(
      input.length < 20000,
      `personal-pass input not dominated by the paste (got ${input.length} chars)`,
    );
    for (const t of REAL_TURNS) {
      ok(input.includes(t), `real user turn survived in personal transcript: "${t}"`);
    }
    eq(res.reasons.length, 0, `no reasons expected, got ${JSON.stringify(res.reasons)}`);
    eq(res.proposals.length, 1, 'the proposal quoting the real turn survives');
    eq(res.proposals[0].quote, quote, 'quote verbatim from the real turn');
  });

  test('(3b) personal pass: cap is configurable via createPersonalLearningPass({ maxTurnChars })', async () => {
    const pass = passesMod.createPersonalLearningPass({ promptStore, maxTurnChars: 100 });
    const medium = 'y'.repeat(400);
    const layer = recordingLayer(() => ({ verdict: 'ok', proposals: [] }));
    await pass.run({
      userId: USER,
      conversationId: CONV,
      turns: [
        { role: 'user', content: REAL_TURNS[0], createdAt: ts(0), conversationId: CONV },
        { role: 'user', content: medium, createdAt: ts(1), conversationId: CONV },
      ],
      modelLayer: layer,
    });
    ok(layer.calls[0].input.includes('[turn truncated:'), 'personal pass honours maxTurnChars');
  });

  // ── teardown ───────────────────────────────────────────────────────────────
  test('teardown: drop the isolated db, assert the db list is unchanged', async () => {
    await client.db(DB_NAME).dropDatabase();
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

  // ── run ────────────────────────────────────────────────────────────────────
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
