#!/usr/bin/env node
'use strict';
// test-mm115-projection.js — MM-115: the work-graph projection must follow
// the reference rules (wg-browser/lib/cluster.js + standalone-memory/core/
// wiki-format.js):
//
//   a. buildSeeAlso caps the DERIVED cooccur projection at MAX_SEE_ALSO (5)
//      per page, evidence-ordered (n desc, to asc tiebreak). Related entries
//      are LLM-endorsed and stay uncapped.
//   b. mergeSeeAlso(existing, derived, slug, derivedKeys): with the
//      derived-edge whitelist, explicit related/cooccur entries survive ONLY
//      when the ledger backs them; explicit non-related entries (supersedes)
//      are always kept. A republish therefore PURGES stale token-overlap-era
//      edges (the reference REPLACED seeAlso, "derived, not accumulated").
//   c. Backward compat: without derivedKeys, mergeSeeAlso keeps today's
//      accumulate behaviour (direct test callers unaffected).
//   d. Full republish path: republishPageSeeAlso drops a stale explicit
//      related edge with no ledger row and keeps the ledger-backed one.
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm115_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm115-projection.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { buildSeeAlso, mergeSeeAlso, MAX_SEE_ALSO } = require(
  path.join(MM_DIR, 'core', 'see-also.js'),
);
const republishMod = require(path.join(PRODUCT_B_DIR, 'republish.js'));

const DB_NAME = 'mm_mm115_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm115_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm115-synthetic-user';

// ── tiny test harness (test-mm108-idf-filter.js pattern) ─────────────────────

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

// ── fixtures ─────────────────────────────────────────────────────────────────

function page(over) {
  return Object.assign(
    {
      slug: 'hub-team',
      name: 'Hub Team',
      scope: 'collaboration',
      status: 'active',
      facts: [
        { text: 'Synthetic lesson about projection caps.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Hub Team', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

const cooccurRow = (b, conv, n) => ({
  id: `a115c0${String(n).padStart(2, '0')}`,
  kind: 'cooccur',
  a: 'hub-team',
  b,
  conv,
  n,
  date: '2026-12-21',
});

let client,
  db,
  store,
  dbsBefore = [];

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
  });

  // ── a. buildSeeAlso caps cooccur at MAX_SEE_ALSO, evidence-ordered ────────

  test('a: buildSeeAlso caps cooccur at 5 per page, highest n first', () => {
    eq(MAX_SEE_ALSO, 5, 'the exported cap is the reference value (wiki-format.js)');
    const rows = [];
    // 8 cooccur rows hub-team <-> page-01..page-08 with n = 8..1.
    for (let i = 1; i <= 8; i++) {
      rows.push(cooccurRow(`page-${String(i).padStart(2, '0')}`, `conv-a-${i}`, 9 - i));
    }
    const map = buildSeeAlso(rows);
    const hub = map['hub-team'];
    ok(Array.isArray(hub), 'hub-team projected');
    const cooccur = hub.filter((e) => e.type === 'cooccur');
    eq(
      cooccur.length,
      5,
      `exactly MAX_SEE_ALSO cooccur entries survive the cap, got ${cooccur.length}`,
    );
    // Evidence order: n desc (n=8,7,6,5,4 kept; n=3,2,1 dropped).
    eq(
      cooccur.map((e) => e.to),
      ['page-01', 'page-02', 'page-03', 'page-04', 'page-05'],
      'kept cooccur entries are the 5 highest-n rows, n desc then to asc',
    );
    eq(
      cooccur.map((e) => e.why),
      [
        'co-occurred in 8 conversations',
        'co-occurred in 7 conversations',
        'co-occurred in 6 conversations',
        'co-occurred in 5 conversations',
        'co-occurred in 4 conversations',
      ],
      'the why text carries the kept evidence counts',
    );
    // The cap is bidirectional: the far side of a kept pair carries the
    // same capped projection (page-01 is the n=8 partner; its only edge is
    // the hub pair, so exactly one cooccur entry).
    const side = map['page-01'];
    eq(side.filter((e) => e.type === 'cooccur').length, 1, 'the far side carries the kept edge');
    // A far side with more than 5 kept pairs is capped the same way.
    const rows2 = [];
    for (let i = 1; i <= 8; i++) {
      rows2.push({
        ...cooccurRow('hub-team', `conv-b-${i}`, 9 - i),
        b: 'shared-hub',
        a: `far-${String(i).padStart(2, '0')}`,
      });
    }
    const map2 = buildSeeAlso(rows2);
    eq(
      map2['shared-hub'].filter((e) => e.type === 'cooccur').length,
      5,
      'a far side with 8 partners is capped at MAX_SEE_ALSO too',
    );
    // Determinism: same ledger in any input order -> byte-identical JSON.
    const a = JSON.stringify(buildSeeAlso(rows));
    const b = JSON.stringify(buildSeeAlso(rows.slice().reverse()));
    eq(b, a, 'projection is byte-identical for the same ledger');
    // No internal marker leaks into the projected shape.
    for (const e of hub) ok(e.__n === undefined, `no __n leak: ${JSON.stringify(e)}`);
  });

  // ── b. related entries are uncapped ────────────────────────────────────────

  test('b: buildSeeAlso leaves related entries uncapped', () => {
    const rows = [];
    for (let i = 1; i <= 9; i++) {
      rows.push({
        id: `a115f0${String(i).padStart(2, '0')}`,
        kind: 'link',
        a: 'hub-team',
        b: `rel-${String(i).padStart(2, '0')}`,
        an: 'Hub Team',
        bn: `Rel ${i}`,
        why: 'shared rare vocabulary',
        date: '2026-12-21',
      });
    }
    const map = buildSeeAlso(rows);
    const related = map['hub-team'].filter((e) => e.type === 'related');
    eq(
      related.length,
      9,
      `all 9 related entries survive (LLM-endorsed, uncapped), got ${related.length}`,
    );
  });

  // ── c. mergeSeeAlso whitelist semantics ───────────────────────────────────

  test('c: mergeSeeAlso with derivedKeys purges unbacked explicit related, keeps supersedes', () => {
    const existing = page({
      see_also: [
        { type: 'related', to: 'stale-page', why: 'token-overlap era, no ledger row' },
        { type: 'related', to: 'backed-page', why: 'explicit copy of a ledger-backed edge' },
        { type: 'supersedes', to: 'old-page', why: 'wiki-parsed, never ledger-derived' },
      ],
    });
    const derived = [
      { type: 'related', to: 'backed-page', why: 'ledger why' },
      { type: 'cooccur', to: 'co-page', why: 'co-occurred in 2 conversations' },
    ];
    const derivedKeys = new Set(derived.map((e) => `${e.type}|${e.to}`));
    const merged = mergeSeeAlso(existing, derived, 'hub-team', derivedKeys);
    const keys = merged.map((e) => `${e.type}:${e.to}`);
    ok(
      !keys.includes('related:stale-page'),
      `stale explicit related purged: ${JSON.stringify(keys)}`,
    );
    ok(keys.includes('related:backed-page'), 'ledger-backed explicit related kept');
    ok(keys.includes('supersedes:old-page'), 'explicit non-related entry always kept');
    ok(keys.includes('cooccur:co-page'), 'derived entry projected');
    // On the (type,to) collision the explicit copy still wins.
    const backed = merged.find((e) => e.to === 'backed-page');
    eq(backed.why, 'explicit copy of a ledger-backed edge', 'explicit wins the collision');
  });

  test('d: mergeSeeAlso without derivedKeys keeps the old accumulate behaviour', async () => {
    const existing = page({
      see_also: [{ type: 'related', to: 'stale-page', why: 'no ledger row' }],
    });
    const derived = [{ type: 'related', to: 'backed-page', why: 'ledger why' }];
    const merged = mergeSeeAlso(existing, derived, 'hub-team');
    const keys = merged.map((e) => `${e.type}:${e.to}`);
    ok(keys.includes('related:stale-page'), 'backward compat: stale explicit related kept');
    ok(keys.includes('related:backed-page'), 'derived entry projected');
  });

  // ── e. full republish path purges the stale edge ───────────────────────────

  test('e: republishPageSeeAlso purges a stale explicit related edge, keeps the fresh one', async () => {
    await db.dropDatabase();
    // One ledger row: the fresh related edge hub-team <-> fresh-page.
    await store.appendRow(USER, {
      id: 'a115f0000001',
      kind: 'link',
      a: 'hub-team',
      b: 'fresh-page',
      an: 'Hub Team',
      bn: 'Fresh Page',
      why: 'shared rare vocabulary',
      date: '2026-12-21',
    });
    // MM-141 Layer 2b: the fresh edge's target needs live presence (a page
    // projection) or the edge-integrity drop removes it. Give fresh-page a
    // projection so this test keeps testing the stale-edge purge, not the
    // new drop rule (the drop rule has its own suite, test-mm141-edge-integrity).
    await store.upsertPage(USER, page({ slug: 'fresh-page', name: 'Fresh Page' }));
    // The page carries a STALE explicit related edge (no ledger row) plus
    // the fresh one and a supersedes entry.
    await store.upsertPage(
      USER,
      page({
        see_also: [
          { type: 'related', to: 'stale-page', why: 'token-overlap era, no ledger row' },
          { type: 'related', to: 'fresh-page', why: 'ledger-backed' },
          { type: 'supersedes', to: 'old-page', why: 'wiki-parsed' },
        ],
      }),
    );
    const allRows = await store.listRows(USER, {});
    const r = await republishMod.republishPageSeeAlso(store, USER, 'hub-team', allRows);
    ok(r && r.slug === 'hub-team', 'republish returned the page');
    const stored = await store.getPage(USER, { slug: 'hub-team' });
    const keys = stored.see_also.map((e) => `${e.type}:${e.to}`);
    ok(
      !keys.includes('related:stale-page'),
      `stale edge purged by republish: ${JSON.stringify(keys)}`,
    );
    ok(keys.includes('related:fresh-page'), 'ledger-backed edge present');
    ok(keys.includes('supersedes:old-page'), 'supersedes entry kept');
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
