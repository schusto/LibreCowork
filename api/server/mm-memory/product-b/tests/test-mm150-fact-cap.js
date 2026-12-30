#!/usr/bin/env node
'use strict';
// test-mm150-fact-cap.js — MM-150 Part A: projection size cap on the page
// facts projection.
//
// Measured defect (live store, 2026-12-28): hub pages accumulated agent-
// improvement lessons without bound (one page carried fact_count 58).
// MM-140 Layer 2 collapses NEAR-DUPLICATES only; distinct-but-related
// lessons all survive. capFacts bounds what the projection DISPLAYS:
//   - <= MM_150_FACT_CAP winners: all shown, truncated 0, order untouched;
//   - > cap: strongest-first (rowStronger tie-break: confirmed > attested >
//     newest > longest), first CAP winners kept, the rest dropped from the
//     display only; the page stamps facts_truncated: N.
// The LEDGER keeps every row (pages are projections). TOMBSTONES are pushed
// after capped.facts and are NOT bounded by the cap: a rejected fact stays
// visible as a tombstone no matter how large the live projection is
// (current behavior, locked here by test 5).
// This test locks:
//   1. capFacts pure: under cap returns all rows + truncated 0; over cap
//      returns exactly CAP strongest-first rows + correct truncated count;
//   2. stable order for equal-rank rows (Array.prototype.sort stability);
//   3. empty and undefined input -> { facts: [], truncated: 0 };
//   4. republishPage e2e: 30 live rows project fact_count 25 and
//      facts_truncated 5; the ledger still holds all 30 rows; a within-cap
//      page carries NO facts_truncated field;
//   5. tombstone rows are appended BELOW the cap (2 tombstones + 25 capped
//      facts = 27 displayed facts) and stamped lifecycle 'tombstone';
//   6. the exported helper surface (capFacts, MM_150_FACT_CAP) exists.
//
// DATA SAFETY (binding): isolated db mm_b150_factcap only, guarded by
// DB_GUARD below (asserted before any drop). Dropped in teardown with the
// database list printed before/after. NEVER mm_memory_test. Synthetic data
// only.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm150-fact-cap.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const republishMod = require(path.join(PRODUCT_B_DIR, 'republish.js'));

const DB_NAME = 'mm_b150_factcap'; // isolated test db, never anything else
const DB_GUARD = /^mm_b150_factcap/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b150-synthetic-user';
const CAP = republishMod.MM_150_FACT_CAP;

// ── fixtures ────────────────────────────────────────────────────────────────
// 30 lessons with DISJOINT token vocabularies: pairwise token-overlap ratio
// is 0 (no shared tokens), so collapseSimilarFacts cannot merge any of them
// and the cap is exercised on 30 distinct winners.
// Equal-length, fully-unique tokens. Each lesson is 6 tokens of the form
// `tokNNNN` (NNNN = a zero-padded global index), so:
//   - every token is unique across all lessons (tok0000 vs tok0001 differ),
//     giving a pairwise token-overlap ratio of 0 — the MM-140 similarity
//     collapse cannot merge any two fixture lessons;
//   - every lesson has EXACTLY the same character length (6 * 7 + 5 spaces),
//     so the rowStronger tie-break (d) "longest" can never fire and the
//     stable sort preserves first-occurrence order for equal-rank rows.
// (Verified: max pairwise ratio 0.000 over all 435 pairs, all lengths equal.)
function distinctLesson(i) {
  const toks = [];
  for (let j = 0; j < 6; j++) {
    toks.push(`tok${String(i * 6 + j).padStart(4, '0')}`);
  }
  return toks.join(' ');
}

function lessonRow(id, lesson, over) {
  return Object.assign(
    {
      id,
      conv: 'conv-b150-0001',
      date: '2026-12-20',
      entity: {
        name: 'Beta Team',
        type: 'project',
        slug: 'beta-team',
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

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b150_factcap', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
});

test('1: module surface — MM-150 exports added', async () => {
  assert.strictEqual(typeof republishMod.capFacts, 'function', 'capFacts exported');
  assert.strictEqual(CAP, 25, 'MM_150_FACT_CAP is 25');
  // Original surface intact.
  assert.strictEqual(typeof republishMod.republishPage, 'function');
  assert.strictEqual(typeof republishMod.collapseSimilarFacts, 'function');
});

test('2: capFacts pure — under cap returns all rows, truncated 0, order untouched', async () => {
  const rows = [];
  for (let i = 0; i < CAP; i++) rows.push({ lesson: `fact ${i}`, lifecycle: 'assumption' });
  const out = republishMod.capFacts(rows);
  assert.strictEqual(out.facts.length, CAP, 'all rows returned');
  assert.strictEqual(out.truncated, 0, 'truncated 0 within cap');
  assert.deepStrictEqual(
    out.facts.map((r) => r.lesson),
    rows.map((r) => r.lesson),
    'within-cap order untouched (no sort)',
  );
});

test('3: capFacts pure — over cap returns CAP strongest-first + correct truncated', async () => {
  // 30 rows: rows 0-4 are assumption (weaker), rows 5-29 confirmed (stronger).
  const rows = [];
  const pad = (n) => String(n).padStart(2, '0');
  for (let i = 0; i < 5; i++) rows.push({ lesson: `weak ${pad(i)}`, lifecycle: 'assumption' });
  for (let i = 5; i < 30; i++) rows.push({ lesson: `strong ${pad(i)}`, lifecycle: 'confirmed' });
  const out = republishMod.capFacts(rows);
  assert.strictEqual(out.facts.length, CAP, 'exactly CAP rows kept');
  assert.strictEqual(out.truncated, 30 - CAP, 'truncated = rows - CAP');
  // Strongest-first: ALL 25 confirmed rows kept (they outrank the 5
  // assumptions), the 5 dropped rows are exactly the weaker assumptions.
  const keptLessons = out.facts.map((r) => r.lesson);
  for (let i = 5; i < 30; i++) {
    ok(keptLessons.includes(`strong ${pad(i)}`), `confirmed row strong ${pad(i)} kept`);
  }
  for (let i = 0; i < 5; i++) {
    ok(!keptLessons.includes(`weak ${pad(i)}`), `weaker assumption weak ${pad(i)} dropped`);
  }
  // Within the confirmed rank (all equal lifecycle/attested/date/length),
  // the stable sort keeps first-occurrence order.
  assert.deepStrictEqual(
    keptLessons,
    Array.from({ length: 25 }, (_, i) => `strong ${pad(i + 5)}`),
    'kept rows are the 25 confirmed rows in input order',
  );
});

test('4: capFacts pure — stable order for equal ranks; empty/undefined input', async () => {
  // 30 equal-rank rows (same lifecycle, same date): stable sort keeps
  // first-occurrence order, so the first CAP rows are kept verbatim.
  const rows = [];
  const pad = (n) => String(n).padStart(2, '0');
  for (let i = 0; i < 30; i++) {
    rows.push({ lesson: `equal ${pad(i)}`, lifecycle: 'assumption', date: '2026-12-20' });
  }
  const out = republishMod.capFacts(rows);
  assert.deepStrictEqual(
    out.facts.map((r) => r.lesson),
    rows.slice(0, CAP).map((r) => r.lesson),
    'equal ranks keep first-occurrence order',
  );
  // (the same fixture re-checked: all 30 lessons are equal length, so the
  // (d) longest tie-break cannot fire and only sort stability can decide)
  assert.strictEqual(out.truncated, 5);
  // Empty and undefined input.
  const empty = republishMod.capFacts([]);
  assert.deepStrictEqual(empty, { facts: [], truncated: 0 }, 'empty input');
  const undef = republishMod.capFacts(undefined);
  assert.deepStrictEqual(undef, { facts: [], truncated: 0 }, 'undefined input');
});

test('5: seed the fixture ledger (30 distinct live rows + 2 tombstones)', async () => {
  for (let i = 0; i < 30; i++) {
    await s.appendRow(
      USER,
      lessonRow(`b150a00000${String(i).padStart(2, '0')}`, distinctLesson(i), {
        lifecycle: 'assumption',
      }),
    );
  }
  // Two rejected rows: tombstones must stay visible below the cap.
  await s.appendRow(
    USER,
    lessonRow(
      'b150b0000001',
      'A rejected lesson about cuscus bennett tree kangaroo cuscus printania.',
      {
        lifecycle: 'tombstone',
        invalid_at: '2026-12-21T00:00:00Z',
      },
    ),
  );
  await s.appendRow(
    USER,
    lessonRow('b150b0000002', 'Another rejected lesson about cuscus quokka woylie burukui.', {
      lifecycle: 'tombstone',
      invalid_at: '2026-12-21T00:00:00Z',
    }),
  );
});

test('6: republishPage e2e — fact_count capped at 25, facts_truncated 5, tombstones kept', async () => {
  const page = await republishMod.republishPage(s, USER, 'beta-team', null);
  ok(page && page.slug === 'beta-team', 'republishPage returned a page');
  // MM-152: fact_count counts LIVE facts only; the 2 tombstones stay visible
  // in the facts array but are not counted.
  assert.strictEqual(
    page.fact_count,
    25,
    'fact_count = 25 capped live facts (tombstones not counted)',
  );
  assert.strictEqual(
    page.facts.filter((f) => f.lifecycle === 'tombstone').length,
    2,
    'the 2 tombstones remain visible in the facts array',
  );
  assert.strictEqual(page.facts_truncated, 5, 'facts_truncated stamps the 5 dropped live facts');
  const texts = page.facts.map((f) => f.text);
  // The 25 displayed live facts are DISTINCT (no collapse, no dup).
  assert.strictEqual(
    new Set(texts.filter((t) => !t.includes('kangaroo') && !t.includes('woylie'))).size,
    25,
    'the 25 displayed live facts are distinct',
  );
  // Strongest-first ranking: all fixture rows are equal-rank assumptions,
  // so the stable sort keeps first-occurrence order: the FIRST 25 rows of
  // the ledger are displayed, rows 25-29 are the ones dropped.
  for (let i = 0; i < 25; i++) {
    ok(texts.includes(distinctLesson(i)), `first-25 live fact ${i} displayed`);
  }
  for (let i = 25; i < 30; i++) {
    ok(!texts.includes(distinctLesson(i)), `dropped live fact ${i} not displayed`);
  }
  // Tombstones: appended BELOW the cap, stamped lifecycle 'tombstone'.
  const tombstones = page.facts.filter((f) => f.lifecycle === 'tombstone');
  assert.strictEqual(tombstones.length, 2, 'both tombstones survive below the cap');
  ok(
    tombstones[0].text.includes('kangaroo') && tombstones[1].text.includes('woylie'),
    'both tombstone lessons displayed',
  );
  // The first 25 displayed facts are live facts (tombstones come after).
  ok(
    !page.facts.slice(0, 25).some((f) => f.lifecycle === 'tombstone'),
    'tombstones are appended after the capped live facts',
  );
});

test('7: the LEDGER keeps every row (the cap is projection-side only)', async () => {
  const rows = await s.listRows(USER, { entitySlug: 'beta-team' });
  const lessonRows = rows.filter((r) => r.lesson !== undefined);
  assert.strictEqual(lessonRows.length, 32, `all 32 ledger rows survive: ${lessonRows.length}`);
});

test('8: within-cap page carries NO facts_truncated field', async () => {
  // Second user with 3 rows: under the cap, the stamp must be absent.
  for (let i = 0; i < 3; i++) {
    await s.appendRow(
      'b150-second-user',
      lessonRow(
        `b150c00000${i}`,
        `Small page entry ${['gamma', 'delta', 'epsilon'][i]}${i} theta${i} iota${i} kappa${i} lambda${i} mu${i}.`,
        {
          lifecycle: 'confirmed',
        },
      ),
      {},
    );
  }
  const page = await republishMod.republishPage(s, 'b150-second-user', 'beta-team', null);
  assert.strictEqual(page.fact_count, 3, '3 facts displayed');
  ok(
    !('facts_truncated' in page),
    'facts_truncated absent when within the cap (no zero-stamp noise)',
  );
});

test('teardown: drop mm_b150_factcap, print db list AFTER, assert unchanged', async () => {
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
