#!/usr/bin/env node
'use strict';
// test-mm144-per-statement-promotion.js — MM-144: the two-source promotion
// SIGNAL is per-statement, not per-bucket.
//
// Surfaces under test (the card's binding test requirement):
//   1. A subject bucket with 3 DISTINCT lessons, each seen in only 1 distinct
//      conversation, is NOT ready_to_promote — even though the bucket's
//      headline sources count is >= 2 (bucket inflation must not read as
//      one high-source statement).
//   2. A bucket where ONE lesson TEXT appears in 2 distinct conversations IS
//      ready_to_promote (per-statement recurrence fires), while the headline
//      sources/seen_in stay the bucket-wide counts (unchanged shape).
//
// DATA SAFETY (binding): isolated db mm_mm144_eval ONLY (guard regex asserted
// below); synthetic data only. Teardown drops the db and asserts the database
// list before/after deep-equal (test-mm141-subject-grouping.js pattern).
//
// Usage: CI=1 MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm144-per-statement-promotion.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { MongoClient: _MC } = require(storeMod.resolveDriverPath());
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

const DB_NAME = 'mm_mm144_eval';
assert(/^mm_mm144_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
process.env.MM_HOST_DB_NAME = DB_NAME;

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'cccccccccccccccc';
const CONV_1 = 'conv-mm144-0001';
const CONV_2 = 'conv-mm144-0002';

function assumptionRow(over) {
  return Object.assign(
    {
      conv: CONV_1,
      date: '2026-12-19',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        subject: 'Example Person',
      },
      lesson: 'Example Person lesson one.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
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

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s, tools;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  tools = mcpTools.createMcpTools({ store: s, libDb: () => db });

  // Bucket 1: THREE distinct lessons, one conversation each, sharing ONE
  // grouping key (entity.name 'inflate-page'; no entity.subject, so the
  // subjectKey falls to the name). Bucket-wide sources = 3 distinct convs,
  // but no single statement recurred.
  const inflateEntity = {
    name: 'inflate-page',
    type: 'fact',
    slug: 'inflate-page',
    scope: 'collaboration',
  };
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'cccccccc0001',
      lesson: 'Inflate page lesson alpha about builds.',
      conv: CONV_1,
      entity: inflateEntity,
    }),
  );
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'cccccccc0002',
      lesson: 'Inflate page lesson beta about reviews.',
      conv: CONV_2,
      entity: inflateEntity,
    }),
  );
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'cccccccc0003',
      lesson: 'Inflate page lesson gamma about deploys.',
      conv: 'conv-mm144-0003',
      entity: inflateEntity,
    }),
  );

  // Bucket 2 (entity.name 'recurrence-page'): one lesson TEXT in 2 distinct
  // conversations (per-statement recurrence), plus one unrelated single-source
  // lesson in the same bucket.
  const recEntity = {
    name: 'recurrence-page',
    type: 'fact',
    slug: 'recurrence-page',
    scope: 'collaboration',
  };
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'cccccccc0004',
      lesson: 'Recurrence page prefers verifying builds before claims.',
      conv: CONV_1,
      entity: recEntity,
    }),
  );
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'cccccccc0005',
      lesson: 'Recurrence page prefers verifying builds before claims.',
      conv: CONV_2,
      entity: recEntity,
    }),
  );
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'cccccccc0006',
      lesson: 'Recurrence page unrelated single-source note.',
      conv: 'conv-mm144-0004',
      entity: recEntity,
    }),
  );
});

test('case 1: 3 distinct lessons / 3 convs in one bucket is NOT ready_to_promote', async () => {
  const res = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  const bucket = res.assumptions.find((a) => a.ids.includes('cccccccc0001'));
  ok(bucket, 'the inflated bucket surfaces as one assumption group');
  eq(bucket.ids.length, 3, 'all three distinct lessons are in ONE subject bucket');
  eq(bucket.sources, 3, 'headline sources stays the bucket-wide conv count');
  eq(
    bucket.ready_to_promote,
    false,
    `bucket inflation is not per-statement evidence: ${JSON.stringify(bucket.reason)}`,
  );
  eq(bucket.reason, 'single source, no attestation', 'strongest statement has one source');
});

test('case 2: one lesson TEXT in 2 convs IS ready_to_promote, shape unchanged', async () => {
  const res = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  const bucket = res.assumptions.find((a) => a.ids.includes('cccccccc0004'));
  ok(bucket, 'the recurrence bucket surfaces');
  eq(bucket.ready_to_promote, true, 'per-statement recurrence fires the two-source signal');
  eq(bucket.reason, 'two-source', 'reason is the two-source rule');
  // The headline counts stay bucket-wide (MM-144 changes the SIGNAL only).
  eq(bucket.sources, 3, 'headline sources still counts all bucket convs');
  eq(bucket.seen_in.length, 3, 'seen_in still lists every bucket conversation');
  ok(
    bucket.ids.includes('cccccccc0005') && bucket.ids.includes('cccccccc0006'),
    'all bucket rows are carried',
  );
  // Payload shape: no new fields leak into the response.
  ok(!('by_text' in bucket), 'the internal per-text map never reaches the payload');
});

test('teardown: drop mm_mm144_eval and assert the db list is unchanged', async () => {
  await db.dropDatabase();
  await s.close();
  await client.close();
  const probe = new _MC(URI, { serverSelectionTimeoutMS: 5000 });
  await probe.connect();
  const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await probe.close();
  eq(dbsAfter, dbsBefore, 'db list unchanged after teardown');
  console.log('DROP CONFIRMED:', DB_NAME, 'dropped.');
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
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
})();
