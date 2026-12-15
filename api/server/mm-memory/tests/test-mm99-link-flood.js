#!/usr/bin/env node
'use strict';
// test-mm99-link-flood.js — MM-99: the token-overlap link pass must stay
// BOUNDED on a realistic shared-vocabulary corpus.
//
// The defect: TOKEN_OVERLAP_MIN=2 with all-vs-all pairing over the ENTIRE
// ledger. On the live corpus (2026-12-15): 677 slugs => 228,826 pairs =>
// 40,031 links appended in ONE run (~59 per slug). The noise rows were
// deleted; the code must not re-flood on the next run.
//
// The fix under test (all three, reported honestly in the summary):
//   - threshold: shared >= 3 significant tokens AND ratio >= 0.3
//   - per-slug cap: top-K candidates per slug (default 8, injectable)
//   - run budget: hard cap on appended links per run (default 500)
// The deterministic linkId scheme is unchanged, so the deleted noise rows
// stay deleted: a re-run must not resurrect them (asserted here).
//
// Synthetic corpus: ~50 slugs sharing technical vocabulary (the
// mm/ingest/pointer/container pattern) plus per-slug distinctive terms.
// MM-108 note: on this 50-slug corpus the default noiseThreshold (0.02 =>
// noisy iff docFreq > 1) marks EVERY shared token noisy, emptying the
// candidate set. The tests inject noiseThreshold: 1.0 (nothing noisy) so
// they keep testing the MM-99 bounds (threshold, cap, budget) on the
// all-tokens behavior; the frequency filter itself is covered by
// test-mm108-idf-filter.js on a purpose-built corpus.
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm99_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only (C8 gate).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm99-link-flood.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const linkGrowth = require(path.join(PRODUCT_B_DIR, 'link-growth.js'));

const DB_NAME = 'mm_mm99_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm99_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm99-synthetic-user';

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

// ── synthetic corpus: 50 slugs, shared technical vocabulary ────────────────

const SHARED = ['memory', 'ledger', 'pointer', 'container', 'ingest'];
const DISTINCT = [
  'amplifier',
  'basalt',
  'cinnamon',
  'delta',
  'estuary',
  'ferry',
  'granary',
  'harbour',
  'isotope',
  'jetty',
  'kiln',
  'lantern',
  'meadow',
  'nectar',
  'orchard',
  'pasture',
  'quarry',
  'reservoir',
  'saddle',
  'thicket',
  'umbrella',
  'viaduct',
  'wharf',
  'yarrow',
  'zenith',
  'anchor',
  'beacon',
  'cinder',
  'driftwood',
  'ember',
  'fjord',
  'gale',
  'hollow',
  'inlet',
  'juncture',
  'knoll',
  'lagoon',
  'moorland',
  'narrows',
  'outcrop',
  'promontory',
  'quay',
  'reef',
  'sound',
  'tundra',
  'vale',
  'wetland',
  'cove',
  'dunes',
  'marsh',
];

function lessonRow(i) {
  const name = `Synthetic Page ${String(i).padStart(2, '0')}`;
  const slug = `synthetic-page-${String(i).padStart(2, '0')}`;
  // Every row shares the 5 technical tokens; the distinctive term is unique
  // per slug. Short rows: exactly the shape that flooded under >= 2.
  return {
    id: `e99${String(i).padStart(4, '0')}`,
    conv: `conv-2026-${String(i).padStart(4, '0')}`,
    date: '2026-12-15',
    entity: {
      name,
      type: 'project',
      slug,
      scope: 'collaboration',
      keywords: [DISTINCT[i], ...SHARED],
    },
    lesson: `Synthetic note about ${DISTINCT[i]} and the ${SHARED.join(' ')}.`,
    provenance: { type: 'inferred' },
    lifecycle: 'confirmed',
  };
}

let client, db, store;
let dbsBefore = [];

async function main() {
  test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
    const { MongoClient } = require(storeMod.resolveDriverPath());
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db(DB_NAME);
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
    await db.dropDatabase();
    store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
    await store.init();
    for (let i = 0; i < 50; i++) await store.appendRow(USER, lessonRow(i));
  });

  test('50 shared-vocabulary slugs: link count stays bounded, per-slug cap holds', async () => {
    const g = linkGrowth.createLinkGrowth({ store, noiseThreshold: 1.0 });
    const summary = await g.runPass({ userId: USER });
    console.log(`SUMMARY: ${JSON.stringify(summary.link)}`);

    const links = await store.listRows(USER, { kind: 'link' });
    const CAP = linkGrowth.LINKS_PER_SLUG_CAP;

    // Bounded: under the old >= 2 rule this corpus yields C(50,2)=1225 links.
    ok(links.length < 200, `link count must stay bounded, got ${links.length}`);
    ok(links.length > 0, 'genuinely related pages still link (the pass is not disabled)');
    ok(summary.link.appended === links.length, 'summary.appended matches the ledger');

    // Per-slug cap: no slug carries more than CAP link edges.
    const degree = new Map();
    for (const r of links) {
      degree.set(r.a, (degree.get(r.a) || 0) + 1);
      degree.set(r.b, (degree.get(r.b) || 0) + 1);
    }
    for (const [slug, n] of degree) {
      ok(n <= CAP, `slug ${slug} has ${n} links, cap is ${CAP}`);
    }

    // Every link qualifies under the new threshold: >= 3 shared tokens.
    for (const r of links) {
      const tokens = String(r.why || '')
        .replace('token-overlap: ', '')
        .split(' ')
        .filter(Boolean);
      ok(tokens.length >= 3, `link ${r.a}/${r.b} shares only ${tokens.length} tokens`);
    }

    // Idempotent replay: appends zero new rows.
    const again = await g.runPass({ userId: USER });
    eq(again.link.appended, 0, 'replay appends zero new link rows');
    const links2 = await store.listRows(USER, { kind: 'link' });
    eq(links2.length, links.length, 'no duplicate link rows after replay');
  });

  test('run budget is honored and reported (never silent)', async () => {
    // Fresh db state: a full corpus with a budget below the candidate count.
    await db.dropDatabase();
    for (let i = 0; i < 50; i++) await store.appendRow(USER, lessonRow(i));
    const g = linkGrowth.createLinkGrowth({ store, runBudget: 5, noiseThreshold: 1.0 });
    const summary = await g.runPass({ userId: USER });
    console.log(`BUDGET SUMMARY: ${JSON.stringify(summary.link)}`);
    ok(
      summary.link.proposed > 5,
      `the corpus proposes more than the budget: ${summary.link.proposed}`,
    );
    eq(summary.link.appended, 5, 'budget of 5 honored exactly');
    ok(summary.link.budgetSkipped > 0, 'budget-induced drops are reported in the summary');
    eq(
      summary.link.appended + summary.link.budgetSkipped,
      summary.link.proposed,
      'every proposed row is accounted for: appended + budgetSkipped',
    );
    const links = await store.listRows(USER, { kind: 'link' });
    eq(links.length, 5, 'exactly 5 link rows in the ledger');
  });

  test('teardown: drop the isolated db, assert the db list is unchanged', async () => {
    await db.dropDatabase();
    await store.close();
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

  // ── run ───────────────────────────────────────────────────────────────────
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
