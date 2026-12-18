#!/usr/bin/env node
'use strict';
// test-mm140-republish-collapse.js — MM-140 Layer 2: republish-time
// similarity collapse of near-duplicate facts in the page projection.
//
// The projection's "one fact per distinct statement" rule was EXACT-text
// dedup; it now ALSO collapses near-duplicate lessons (token-overlap ratio
// >= 0.5, the MM-99 pre-filter math with core/search.js tokenization) into
// ONE displayed fact per similarity cluster, strongest state winning.
// This test locks:
//   1. a near-duplicate pair (reworded restatement, ratio >= 0.5) collapses
//      into ONE fact and the strongest-state winner is chosen (confirmed
//      beats assumption);
//   2. a clearly distinct fact survives untouched, and output ORDER follows
//      first occurrence in the live list;
//   3. exact-text dedup still works (the floor, zero behavior change);
//   4. a sub-threshold pair (ratio < 0.5) does NOT collapse;
//   5. the exported helper surface (collapseSimilarFacts, lessonSimilarity,
//      MM_140_SIMILARITY_THRESHOLD) exists and the module's original exports
//      are intact;
//   6. the LEDGER keeps every row (the collapse is projection-side only).
//
// DATA SAFETY (binding): isolated db mm_b140_collapse only. Dropped in
// teardown with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm140-republish-collapse.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const republishMod = require(path.join(PRODUCT_B_DIR, 'republish.js'));

const DB_NAME = 'mm_b140_collapse'; // isolated test db, never anything else
const DB_GUARD = /^mm_b140_collapse/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b140-synthetic-user';

// ── fixtures (synthetic; contract v1 shapes) ────────────────────────────────
// Verified token-overlap ratios with core/search.js tokenization:
//   L1 vs L2 (reworded restatement): ratio 1.000 (>= 0.5, MUST collapse)
//   L3 (distinct):                   ratio 0.000 vs both
//   L4 vs L5 (sub-threshold pair):   ratio 0.429 (< 0.5, MUST NOT collapse)
const L1 =
  'When attempting the deployment pipeline, always run the automated tests first, because a failed build wastes the whole release window.';
const L2 =
  'When attempting the deployment pipeline, run the automated tests first, because a failed build wastes the release window.';
const L3 = 'The quarterly budget review happens every October and is chaired by the finance team.';
const L4 = 'The quarterly budget review deck was circulated before the meeting.';
const L5 = 'Team retro meetings are scheduled for Friday afternoons in the collaboration room.';

function lessonRow(id, lesson, over) {
  return Object.assign(
    {
      id,
      conv: 'conv-b140-0001',
      date: '2026-12-18',
      entity: {
        name: 'Alpha Team',
        type: 'project',
        slug: 'alpha-team',
        scope: 'collaboration',
      },
      lesson,
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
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

// ── lifecycle ───────────────────────────────────────────────────────────────

let client,
  s,
  dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b140_collapse', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
});

test('1: module surface — MM-140 exports added, original exports intact', async () => {
  assert.strictEqual(typeof republishMod.republishPage, 'function', 'republishPage exported');
  assert.strictEqual(typeof republishMod.republishPageSeeAlso, 'function');
  assert.strictEqual(typeof republishMod.republishAllPages, 'function');
  assert.strictEqual(typeof republishMod.projectSeeAlso, 'function');
  assert.strictEqual(
    typeof republishMod.collapseSimilarFacts,
    'function',
    'collapseSimilarFacts exported',
  );
  assert.strictEqual(typeof republishMod.lessonSimilarity, 'function', 'lessonSimilarity exported');
  assert.strictEqual(republishMod.MM_140_SIMILARITY_THRESHOLD, 0.5, 'threshold is 0.5 (MM-136)');
});

test('2: seed the fixture ledger (near-dup pair, distinct, exact-dup, sub-threshold)', async () => {
  // Near-dup pair: L2 (assumption, older) appended FIRST so the winner test
  // exercises the tie-break, not list order. L1 is confirmed.
  await s.appendRow(
    USER,
    lessonRow('b140a0000001', L2, { lifecycle: 'assumption', date: '2026-12-10' }),
  );
  await s.appendRow(
    USER,
    lessonRow('b140a0000002', L1, { lifecycle: 'confirmed', date: '2026-12-18' }),
  );
  // Distinct fact.
  await s.appendRow(USER, lessonRow('b140a0000003', L3, { lifecycle: 'confirmed' }));
  // Exact-text floor: identical lowercased lesson text (recurrence rows).
  await s.appendRow(
    USER,
    lessonRow('b140a0000004', L3, { lifecycle: 'confirmed', conv: 'conv-b140-0002' }),
  );
  // Sub-threshold pair: both lessons share tokens but ratio 0.429 < 0.5.
  await s.appendRow(USER, lessonRow('b140a0000005', L4, { lifecycle: 'confirmed' }));
  await s.appendRow(USER, lessonRow('b140a0000006', L5, { lifecycle: 'assumption' }));
});

test('3: republish collapses the near-dup pair; strongest-state winner shown', async () => {
  const page = await republishMod.republishPage(s, USER, 'alpha-team', null);
  ok(page && page.slug === 'alpha-team', 'republishPage returned a page');
  const texts = page.facts.map((f) => f.text);
  // ONE near-dup fact: the confirmed L1 (tie-break (a): confirmed beats
  // assumption), NOT the assumption-worded L2.
  ok(
    texts.filter((t) => t === L1 || t === L2).length === 1,
    `near-dup pair collapsed to one fact, got ${JSON.stringify(texts)}`,
  );
  ok(texts.includes(L1), `winner is the confirmed row (L1), got ${JSON.stringify(texts)}`);
  ok(!texts.includes(L2), 'the weaker (assumption) restatement is not displayed');
  // The distinct fact survives exactly once (exact-text floor dedups L3's
  // recurrence row).
  ok(
    texts.filter((t) => t === L3).length === 1,
    `distinct fact shown once: ${JSON.stringify(texts)}`,
  );
  // Sub-threshold pair does NOT collapse: both L4 and L5 displayed.
  ok(texts.includes(L4), `sub-threshold L4 kept: ${JSON.stringify(texts)}`);
  ok(texts.includes(L5), `sub-threshold L5 kept: ${JSON.stringify(texts)}`);
  // ORDER: first occurrence in the live list. listRows sorts by (date, id):
  // L2 (2026-12-10) first, then L1, L3, L4, L5. The cluster's winner takes
  // the FIRST member's position, so L1/L2's cluster leads.
  assert.deepStrictEqual(
    texts,
    [L1, L3, L4, L5],
    `facts in first-occurrence order: ${JSON.stringify(texts)}`,
  );
  // fact_count reflects the collapsed projection.
  assert.strictEqual(page.fact_count, 4, 'fact_count = collapsed fact count');
  // The winner fact carries the confirmed lifecycle stamp.
  const winner = page.facts.find((f) => f.text === L1);
  assert.strictEqual(winner.lifecycle, 'confirmed', 'winner stamped confirmed');
});

test('4: the LEDGER keeps every row (collapse is projection-side only)', async () => {
  const rows = await s.listRows(USER, { entitySlug: 'alpha-team' });
  const lessonRows = rows.filter((r) => r.lesson !== undefined);
  assert.strictEqual(lessonRows.length, 6, `all 6 ledger rows survive: ${lessonRows.length}`);
});

test('5: unit check — lessonSimilarity/collapseSimilarFacts on pure rows', async () => {
  const sim = republishMod.lessonSimilarity;
  const tok = (t) => new Set(require(path.join(MM_DIR, 'core', 'search.js')).tokenize(t));
  ok(sim(tok(L1), tok(L2)) >= 0.5, 'near-dup pair ratio >= 0.5');
  ok(sim(tok(L1), tok(L3)) < 0.5, 'distinct pair ratio < 0.5');
  ok(sim(tok(L4), tok(L5)) < 0.5, 'sub-threshold pair ratio < 0.5');
  // collapseSimilarFacts is pure and order-preserving on synthetic rows.
  const winners = republishMod.collapseSimilarFacts([
    { lesson: L2, lifecycle: 'assumption', date: '2026-12-10' },
    { lesson: L1, lifecycle: 'confirmed', date: '2026-12-18' },
    { lesson: L3, lifecycle: 'confirmed', date: '2026-12-18' },
    { lesson: L4, lifecycle: 'confirmed', date: '2026-12-18' },
    { lesson: L5, lifecycle: 'assumption', date: '2026-12-18' },
  ]);
  assert.deepStrictEqual(
    winners.map((w) => w.lesson),
    [L1, L3, L4, L5],
    'pure collapse: near-dup merged, sub-threshold kept, order preserved',
  );
});

test('teardown: drop mm_b140_collapse, print db list AFTER, assert unchanged', async () => {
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
      console.log(`FAIL ${name}\n     ${e.message}`);
    }
  }
  console.log(`\n${results.length} tests: ${results.length - failures} ok, ${failures} failed.`);
  process.exit(failures ? 1 : 0);
})();
