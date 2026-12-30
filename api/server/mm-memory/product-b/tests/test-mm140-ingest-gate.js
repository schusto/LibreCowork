#!/usr/bin/env node
'use strict';
// test-mm140-ingest-gate.js — MM-140 Layer 1: the ingest-time similarity
// gate (product-b/ingest-loop.js persistRow).
//
// Acceptance baseline: a REWORDED restatement of an existing fact (token
// overlap >= 0.5, the MM-99 pre-filter math via republish.js' lessonSimilarity)
// produces NO new LIVE fact for the old wording: the gate replaces it through
// the EXISTING lifecycle path (resolve.js correct: the old row is tombstoned
// with a link_invalidate audit row, the new wording is stored as a fresh row
// carrying the incoming conversation). A clearly distinct fact below 0.5
// overlap still appends as a new row.
//
// Locked here:
//   1. reworded restatement -> the old row is tombstoned, the new wording
//      exists as a fresh row with conv = the incoming conversation, a
//      link_invalidate audit row exists;
//   2. distinct fact -> appended as a new row (zero behavior change);
//   3. sub-threshold pair (ratio < 0.5) -> appended, never replaced;
//   4. the replacement NEVER auto-promotes (fresh row lifecycle = assumption,
//      provenance inferred - no attestation is supplied);
//   5. replay stability: consecutive replays reach a steady-state row
//      count (no unbounded growth);
//   6. the gate reuses the Layer-2 exports (lessonTokenSet/lessonSimilarity/
//      MM_140_SIMILARITY_THRESHOLD) — no duplicate metric.
//
// MERGE-VS-SUPERSEDE: the card option (b) - wording replacement through
// the existing correct lifecycle semantics. NOT MM-130 supersede (typed
// page-replacement edges, owner semantics). Documented at the Layer-1 block
// in ingest-loop.js.
//
// DATA SAFETY (binding): isolated db mm_b140_gate only. Dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm140-ingest-gate.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const republishMod = require(path.join(PRODUCT_B_DIR, 'republish.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

const DB_NAME = 'mm_b140_gate'; // isolated test db, never anything else
assert(/^mm_b140_gate$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b140-gate-synthetic-user';
const T0 = new Date('2026-12-10T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// ── fixtures (synthetic; contract v1 shapes) ────────────────────────────────
// Token-overlap ratios verified with the LIVE tokenizer (core/search.js)
// before writing this file:
//   L1 vs L2 (reworded restatement): ratio 1.000 (>= 0.5, MUST merge)
//   L3 (distinct):                   ratio 0.000 vs both (MUST append)
//   L4 vs L5 (sub-threshold pair):   ratio 0.375 (< 0.5, MUST append)
const L1 =
  'When attempting the deployment pipeline, always run the automated tests first, because a failed build wastes the whole release window.';
const L2 =
  'When attempting the deployment pipeline, run the automated tests first, because a failed build wastes the release window.';
const L3 = 'The quarterly budget review happens every October and is chaired by the finance team.';
const L4 =
  'The quarterly budget review deck was circulated before the meeting and the retro notes are posted in the collaboration room.';
const L5 = 'Team retro meetings are scheduled for Friday afternoons in the collaboration room.';
// MM-153: a REWORDED restatement of L1 proposed from the SAME conversation
// that already holds L1. Ratio verified with the live tokenizer (>= 0.5).
// Pre-MM-153 this escaped the gate through the convSeen replay branch.
const L6 =
  'When attempting the deployment pipeline, run the automated tests first, because a failed build wastes the entire release window.';

// The subject every fixture row carries: the gate groups candidate rows by
// entity.subject (proposalToRow's slug is lesson-derived and differs per
// rewording, so the subject is the stable page key).
const SUBJECT = 'release engineering';

// ── LibreChat message shape (mirrors test-ingest-loop.js) ───────────────────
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

// ── stub transport: each conversation's transcript decides the proposal ─────
// The conversations carry conversation-specific filler text so the shaped
// input discriminates them (identical filler would memo-collide AND defeat
// the stub's per-conversation proposal choice).
function stubTransport() {
  const calls = [];
  return {
    calls,
    async call({ tier, model, input }) {
      calls.push({ tier, model, input });
      const shaped = JSON.stringify(input);
      let lesson = L1;
      // The shaped input is role-tagged transcript text (no conv id); the
      // agent acknowledgment line carries the per-conversation marker.
      if (shaped.includes('Understood (conv-b140-merge)'))
        lesson = L2; // reworded restatement
      else if (shaped.includes('Understood (conv-b140-distinct)')) lesson = L3;
      else if (shaped.includes('Understood (conv-b140-sub-a)')) lesson = L4;
      else if (shaped.includes('Understood (conv-b140-sub-b)')) lesson = L5;
      else if (shaped.includes('Understood (conv-b140-replay-reword)')) lesson = L6;
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson,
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

// ── tiny test harness (same shape as the other suites) ──────────────────────
const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// Signal-rich conversation fixture (>= 3 user turns, > 60 chars each — the
// deterministic filter thresholds in ingest.js). The conversation-specific
// markers let the stub transport pick the per-conversation proposal.
function filler(cid, n) {
  return [
    userMsg(cid, `please always verify the build before you claim it is fixed (${cid})`, ts(n)),
    userMsg(cid, `also write the migration script before touching the schema (${cid})`, ts(n + 1)),
    userMsg(cid, `and remember: synthetic test data only, never real content (${cid})`, ts(n + 2)),
    agentMsg(cid, `Understood (${cid}).`, ts(n + 3)),
  ];
}
async function insertConv(cid, n) {
  await client.db(DB_NAME).collection('conversations').insertOne(convoDoc(cid));
  await client.db(DB_NAME).collection('messages').insertMany(filler(cid, n));
}

// Run the loop over the user's UNPROCESSED conversations (pointers persist
// across loops within the test, so each test's run only sees the
// conversations it inserted).
async function runUnprocessed() {
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop2 = createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
  return loop2.runPass({ userIds: [USER] });
}

// ── lifecycle ───────────────────────────────────────────────────────────────

let client, store, adapter, transport;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b140_gate', async () => {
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
  // Signal-rich conversations (>= 3 user turns, > 60 chars each — the
  // deterministic filter thresholds in ingest.js).
  await client
    .db(DB_NAME)
    .collection('conversations')
    .insertMany([
      convoDoc('conv-b140-seed'),
      convoDoc('conv-b140-merge'),
      convoDoc('conv-b140-distinct'),
      convoDoc('conv-b140-sub-a'),
      convoDoc('conv-b140-sub-b'),
    ]);
  // note-conv-b140-* markers: the stub transport discriminates conversations.
  // Only the SEED conversation is inserted here; each later test inserts its
  // own conversation before running the loop over it (the seed run must
  // produce exactly one row).
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b140-seed', 1));
  transport = stubTransport();
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
});

test('1: module surface — the gate reuses the Layer-2 exports, no duplicate metric', async () => {
  assert.strictEqual(typeof republishMod.lessonTokenSet, 'function', 'lessonTokenSet exported');
  assert.strictEqual(typeof republishMod.lessonSimilarity, 'function', 'lessonSimilarity exported');
  assert.strictEqual(republishMod.MM_140_SIMILARITY_THRESHOLD, 0.5, 'threshold is 0.5');
  // Fixture ratios under the LIVE metric.
  const sim = (a, b) =>
    republishMod.lessonSimilarity(republishMod.lessonTokenSet(a), republishMod.lessonTokenSet(b));
  ok(sim(L1, L2) >= 0.5, `reworded pair ratio >= 0.5 (got ${sim(L1, L2)})`);
  ok(sim(L1, L3) < 0.5, `distinct pair ratio < 0.5 (got ${sim(L1, L3)})`);
  ok(sim(L4, L5) < 0.5, `sub-threshold pair ratio < 0.5 (got ${sim(L4, L5)})`);
});

test('2: seed run — the original fact (L1) appends as the first row', async () => {
  const summary = await runUnprocessed();
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  assert.strictEqual(rows.length, 1, `seed produced exactly 1 row, got ${rows.length}`);
  assert.strictEqual(rows[0].lesson, L1, 'seed row carries L1');
  assert.strictEqual(rows[0].entity.subject, SUBJECT, 'row carries the subject key');
});

test('3: reworded restatement (ratio >= 0.5) -> old wording tombstoned, new wording fresh row', async () => {
  await insertConv('conv-b140-merge', 5);
  // Pointers persist across loops: this run processes ONLY the merge
  // conversation: a second conversation states the same fact with
  // different wording.
  const summary = await runUnprocessed();
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  // The ledger holds: the seed row now TOMBSTONED, the fresh replacement
  // row L2, and the link_invalidate audit row. The old wording has NO live
  // row: the page shows ONE live fact.
  const live = rows.filter((r) => r.lifecycle !== 'tombstone' && r.kind === undefined);
  assert.strictEqual(live.length, 1, `one live fact after replacement, got ${live.length}`);
  const fresh = live.find((r) => r.lesson === L2);
  const old = rows.find((r) => r.lesson === L1);
  ok(
    fresh,
    `fresh row carries the new wording L2: ${JSON.stringify(rows.map((r) => String(r.lesson || r.kind || String(r.lifecycle)).slice(0, 20)))}`,
  );
  ok(old && old.lifecycle === 'tombstone', `old row tombstoned: ${old && old.lifecycle}`);
  assert.strictEqual(fresh.conv, 'conv-b140-merge', 'fresh row carries the incoming conversation');
  assert.strictEqual(fresh.lifecycle, 'assumption', 'replacement never auto-promotes');
  ok(fresh.attested !== true, 'fresh row is not attested: no owner decision');
  ok(
    fresh.provenance && fresh.provenance.type === 'user',
    `provenance stays non-attested (user): ${JSON.stringify(fresh.provenance)}`,
  );
  // The link_invalidate audit row exists: the ledger stays append-only honest.
  const audit = rows.find((r) => r.kind === 'link_invalidate');
  ok(audit, `link_invalidate audit row present: ${JSON.stringify(rows.map((r) => r.kind))}`);
  assert.strictEqual(audit.fact_id, old.id, 'audit row points at the tombstoned row');
  // NOT a supersede: no superseded lifecycle, no supersedes edge anywhere.
  for (const r of rows) {
    assert.notStrictEqual(r.lifecycle, 'superseded', 'replacement is not a supersede');
    ok(!(r.entity && r.entity.supersedes), 'no supersedes edge fabricated at ingest');
  }
});
test('4: replay stability - consecutive replays reach a steady-state row count', async () => {
  // Reset pointers to force a re-read of BOTH conversations, then re-run
  // three times. The gate matches only LIVE rows: after the first
  // replacement the old wording is a tombstone, so a replay re-proposing it
  // appends a new live row, which the NEXT replay replaces again. The honest
  // claim is a FIXPOINT: the ledger stops growing between consecutive replays.
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  const s1 = await runUnprocessed();
  assert.strictEqual(s1.failedRows, 0, `no failed rows on replay 1`);
  await store.listRows(USER, {});
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  const s2 = await runUnprocessed();
  assert.strictEqual(s2.failedRows, 0, `no failed rows on replay 2`);
  const r2 = (await store.listRows(USER, {})).length;
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  const s3 = await runUnprocessed();
  assert.strictEqual(s3.failedRows, 0, `no failed rows on replay 3`);
  const rows3 = await store.listRows(USER, {});
  // Fixpoint: replay 2 -> replay 3 must not grow the ledger.
  assert.ok(rows3.length <= r2, `steady state: ${r2} -> ${rows3.length}`);
  // And at most ONE live L2 fact: no unbounded accumulation of live duplicates.
  const liveL2 = rows3.filter((r) => r.lesson === L2 && r.lifecycle !== 'tombstone');
  assert.ok(liveL2.length <= 1, `at most one live L2 fact: ${liveL2.length}`);
});

test('5: distinct fact (ratio < 0.5) -> appends as a new row (zero behavior change)', async () => {
  await insertConv('conv-b140-distinct', 9);
  const summary = await runUnprocessed();
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  const distinct = rows.filter((r) => r.lesson === L3);
  assert.strictEqual(
    distinct.length,
    1,
    `distinct fact appended exactly once, got ${distinct.length}`,
  );
  assert.strictEqual(distinct[0].conv, 'conv-b140-distinct');
});

test('6: sub-threshold pair (ratio 0.375 < 0.5) -> appends, never replaced', async () => {
  await insertConv('conv-b140-sub-a', 13);
  await insertConv('conv-b140-sub-b', 17);
  const summary = await runUnprocessed();
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  const l4 = rows.filter((r) => r.lesson === L4);
  const l5 = rows.filter((r) => r.lesson === L5);
  assert.strictEqual(l4.length, 1, `sub-threshold L4 appended: ${l4.length}`);
  assert.strictEqual(l5.length, 1, `sub-threshold L5 appended: ${l5.length}`);
  // Total ledger: seed tombstoned + fresh L2 + link_invalidate audit +
  // L3 + L4 + L5 = 6 rows.
  assert.strictEqual(rows.length, 6, `ledger holds all 6 rows: ${rows.length}`);
});

test('7: MM-153 — same-conv reworded restatement faces the similarity gate (no replay bypass)', async () => {
  // The ledger already holds L1 live under conv-b140-seed (test 2). Re-run
  // that same conversation with the stub emitting L6: a reworded restatement
  // of L1 (ratio 0.929) from the SAME conversation. Pre-MM-153 the convSeen
  // replay branch appended it beside L1; post-fix it must REPLACE L1.
  // Same-conv construction: the seed conversation keeps its id (so the
  // incoming row's conv matches the ledger row's conv), one extra agent
  // message carries the replay-reword marker so the stub emits L6 (a
  // reworded restatement of L1, ratio 0.929), and the state pointer is reset
  // so the conversation is re-processed.
  await client
    .db(DB_NAME)
    .collection('messages')
    .insertOne(agentMsg('conv-b140-seed', 'Understood (conv-b140-replay-reword).', ts(25)));
  await client
    .db(DB_NAME)
    .collection('mm_ingest_state')
    .deleteMany({ userId: USER, conversationId: 'conv-b140-seed' });
  const summary = await runUnprocessed();
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  // By this point the ledger holds L2 live (tests 3-4 replaced L1 with L2;
  // L6 is a 1.000-ratio sibling of L2 as well as of tombstoned L1). The
  // candidate matches BOTH a live row and a tombstoned row: the anti-ping-
  // pong guard must SKIP it (replacing would flip the pair forever). Pre-
  // MM-153 the replay branch appended L6 beside L2 unconditionally.
  const liveL6 = rows.filter((r) => r.lesson === L6 && r.lifecycle !== 'tombstone');
  assert.strictEqual(
    liveL6.length,
    0,
    `pingpong guard skipped the replay, live L6: ${liveL6.length}`,
  );
  // The ledger did not grow with a live duplicate: the guard held.
  const liveCount = rows.filter((r) => r.kind === undefined && r.lifecycle !== 'tombstone').length;
  ok(liveCount >= 1, `ledger still holds live facts: ${liveCount}`);

  // The PURE replacement case: a fresh subject group with one live row, then
  // a same-conv reworded restatement that matches NO tombstone. The gate
  // must REPLACE, not append beside.
  const L7 =
    'When writing the migration script, always dry-run it against a copy first, because a bad migration corrupts the production database.';
  const L8 =
    'When writing the migration script, dry-run it against a copy first, because a bad migration corrupts the production database.';
  const SUBJECT2 = 'database migrations';
  const sim = (a, b) =>
    republishMod.lessonSimilarity(republishMod.lessonTokenSet(a), republishMod.lessonTokenSet(b));
  ok(sim(L7, L8) >= 0.5, `L7/L8 ratio >= 0.5 (got ${sim(L7, L8)})`);
  // Conversation A states L7 under SUBJECT2; conversation B (same conv id
  // cannot repeat, so: reset the seed conv pointer with a stub emitting L8
  // under SUBJECT2 is not possible without a new marker path). Instead:
  // insert conversation A, run, then insert the replay-reword marker into
  // conversation A itself and reset its pointer, with the stub emitting L8
  // for a second marker.
  await client.db(DB_NAME).collection('conversations').insertOne(convoDoc('conv-b140-mig'));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b140-mig', 31));
  // Stub: conv-b140-mig -> L7 normally; the marker line switches it to L8.
  // The stub keys on transcript markers, so add the L8 marker message now
  // and a second stub branch.
  await client
    .db(DB_NAME)
    .collection('messages')
    .insertOne(agentMsg('conv-b140-mig', 'Understood (conv-b140-mig-reword).', ts(35)));
  const stub2 = stubTransport();
  const origCall = stub2.call;
  stub2.call = async (req) => {
    const shaped = JSON.stringify(req.input);
    if (shaped.includes('Understood (conv-b140-mig-reword)')) {
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson: L8,
              kind: 'fact',
              quote: 'please always verify the build before you claim it is fixed',
              entity_hint: {
                name: SUBJECT2,
                type: 'fact',
                scope: 'collaboration',
                subject: SUBJECT2,
              },
            },
          ],
        },
        usage: { input_tokens: 400, output_tokens: 60 },
      };
    }
    if (shaped.includes('Understood (conv-b140-mig)')) {
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson: L7,
              kind: 'fact',
              quote: 'please always verify the build before you claim it is fixed',
              entity_hint: {
                name: SUBJECT2,
                type: 'fact',
                scope: 'collaboration',
                subject: SUBJECT2,
              },
            },
          ],
        },
        usage: { input_tokens: 400, output_tokens: 60 },
      };
    }
    return origCall(req);
  };
  transport = stub2;
  await runUnprocessed(); // processes conv-b140-mig -> L7 appended
  // Now reset ONLY conv-b140-mig's pointer and re-run: the stub sees the
  // reword marker and proposes L8, same conv, same subject group.
  await client
    .db(DB_NAME)
    .collection('mm_ingest_state')
    .deleteMany({ userId: USER, conversationId: 'conv-b140-mig' });
  await runUnprocessed();
  const rows2 = await store.listRows(USER, {});
  const liveL7 = rows2.filter((r) => r.lesson === L7 && r.lifecycle !== 'tombstone');
  const liveL8 = rows2.filter((r) => r.lesson === L8 && r.lifecycle !== 'tombstone');
  assert.strictEqual(
    liveL7.length,
    0,
    `old wording L7 tombstoned by the replay gate, live: ${liveL7.length}`,
  );
  assert.strictEqual(liveL8.length, 1, `new wording L8 appended once, got ${liveL8.length}`);
  assert.strictEqual(liveL8[0].conv, 'conv-b140-mig', 'replacement carries the same conv');
});

test('teardown: drop mm_b140_gate, print db list AFTER, assert unchanged', async () => {
  await store.close();
  await adapter.close();
  await client.db(DB_NAME).dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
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
