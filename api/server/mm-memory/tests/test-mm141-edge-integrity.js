#!/usr/bin/env node
'use strict';
// test-mm141-edge-integrity.js — MM-141 Layer 2b: projection-time edge
// integrity. A page projection must never render a see_also target that has
// neither a page projection nor live ledger rows.
//
// Surfaces under test:
//   1. dropDeadTargets (pure): an edge to a slug with a page projection
//      survives; an edge to a slug with live ledger rows survives; an edge to
//      a slug with NEITHER is dropped; the page's own slug is never dropped.
//   2. republishPageSeeAlso end-to-end: a seeded ledger with a link row
//      pointing at a dead slug (no page, no live rows) projects WITHOUT the
//      dead edge; a link to a live slug survives.
//   3. republishPage end-to-end: same drop through the full projection path.
//   4. Idempotency: republishing twice over unchanged state is byte-identical
//      (the drop does not add stamps or churn).
//
// DATA SAFETY (binding): isolated db mm_mm141b_eval ONLY (guard regex asserted
// below); synthetic data only. Teardown drops the db and asserts the database
// list before/after deep-equal.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { dropDeadTargets, liveTargetSlugs } = require(path.join(PRODUCT_B_DIR, 'republish.js'));

const DB_NAME = 'mm_mm141b_eval';
assert(/^mm_mm141b_eval$/.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm141b-synthetic-user';
const CONV = 'conv-mm141b-0001';

function lessonRow(over) {
  return Object.assign(
    {
      conv: CONV,
      date: '2026-12-18',
      entity: { name: 'Alpha Team', type: 'project', slug: 'alpha-team', scope: 'collaboration' },
      lesson: 'Synthetic lesson about planning cadence.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

function page(over) {
  return Object.assign(
    {
      slug: 'alpha-team',
      name: 'Alpha Team',
      scope: 'collaboration',
      status: 'active',
      facts: [{ text: 'Synthetic lesson about planning cadence.' }],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

const results = [];
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, msg);
}

let client,
  s,
  dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_mm141b_eval', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();

  // alpha-team: the page under test.
  await s.appendRow(USER, lessonRow({ id: 'aaaaaaaa0001' }));
  // live-target: has live rows AND a page projection -> edges to it survive.
  await s.appendRow(
    USER,
    lessonRow({
      id: 'aaaaaaaa0002',
      entity: { name: 'Live Target', type: 'project', slug: 'live-target', scope: 'collaboration' },
      lesson: 'Synthetic lesson on a live target page.',
    }),
  );
  await s.upsertPage(
    USER,
    page({
      slug: 'live-target',
      name: 'Live Target',
      facts: [{ text: 'Synthetic lesson on a live target page.' }],
    }),
  );
  // rows-only target: live ledger rows but NO page projection -> edges survive
  // (the target has live presence even before its projection catches up).
  await s.appendRow(
    USER,
    lessonRow({
      id: 'aaaaaaaa0003',
      entity: { name: 'Rows Only', type: 'project', slug: 'rows-only', scope: 'collaboration' },
      lesson: 'Synthetic lesson on a rows-only slug.',
    }),
  );
  // dead-target: NO page, NO live rows (only a tombstoned row) -> dropped.
  await s.appendRow(
    USER,
    lessonRow({
      id: 'aaaaaaaa0004',
      entity: { name: 'Dead Target', type: 'project', slug: 'dead-target', scope: 'collaboration' },
      lesson: 'Synthetic lesson that was tombstoned away.',
      lifecycle: 'tombstone',
      invalid_at: '2026-12-18T00:00:00Z',
    }),
  );
  // Link rows: alpha-team <-> live-target (survives), alpha-team <-> rows-only
  // (survives), alpha-team <-> dead-target (dropped).
  await s.appendRow(USER, {
    id: 'aaaaaaaa0005',
    kind: 'link',
    a: 'alpha-team',
    b: 'dead-target',
    why: 'synthetic dead link',
  });
  await s.appendRow(USER, {
    id: 'aaaaaaaa0006',
    kind: 'link',
    a: 'alpha-team',
    b: 'live-target',
    why: 'synthetic live link',
  });
  await s.appendRow(USER, {
    id: 'aaaaaaaa0007',
    kind: 'link',
    a: 'alpha-team',
    b: 'rows-only',
    why: 'synthetic rows-only link',
  });
  // The page under test.
  await s.upsertPage(USER, page({ slug: 'alpha-team' }));
});

test('case 1: dropDeadTargets (pure) keeps live targets, drops dead ones', () => {
  const allRows = [
    { kind: undefined, entity: { slug: 'live-target' }, lifecycle: 'confirmed' },
    { kind: undefined, entity: { slug: 'rows-only' }, lifecycle: 'assumption' },
    { kind: undefined, entity: { slug: 'dead-target' }, lifecycle: 'tombstone' },
  ];
  const pageSlugs = new Set(['alpha-team', 'live-target']);
  const links = [
    { type: 'related', to: 'live-target', why: 'w' },
    { type: 'related', to: 'rows-only', why: 'w' },
    { type: 'related', to: 'dead-target', why: 'w' },
    { type: 'related', to: 'alpha-team', why: 'self' },
  ];
  const kept = dropDeadTargets(links, 'alpha-team', allRows, pageSlugs);
  const keptTos = kept.map((l) => l.to).sort();
  eq(keptTos, ['alpha-team', 'live-target', 'rows-only'], 'dead target dropped, live kept');
  // liveTargetSlugs: tombstoned rows do not count as live presence.
  const live = liveTargetSlugs(allRows);
  ok(live.has('live-target') && live.has('rows-only'), 'live rows count');
  ok(!live.has('dead-target'), 'tombstoned rows do not count as live');
});

test('case 2: republishPageSeeAlso drops the dead edge end-to-end', async () => {
  const { republishPageSeeAlso } = require(path.join(PRODUCT_B_DIR, 'republish.js'));
  const allRows = await s.listRows(USER, {});
  const r = await republishPageSeeAlso(s, USER, 'alpha-team', allRows, null);
  ok(r, 'projection ran');
  const tos = r.links.map((l) => l.to).sort();
  ok(!tos.includes('dead-target'), `dead edge dropped: ${JSON.stringify(tos)}`);
  ok(tos.includes('live-target'), 'live-target edge survives');
  ok(tos.includes('rows-only'), 'rows-only edge survives (live ledger presence)');
  const stored = await s.getPage(USER, { slug: 'alpha-team' });
  const storedTos = stored.see_also.map((l) => l.to);
  ok(!storedTos.includes('dead-target'), 'the STORED projection carries no dead edge');
});

test('case 3: republishPage (full projection) also drops the dead edge', async () => {
  const { republishPage } = require(path.join(PRODUCT_B_DIR, 'republish.js'));
  const p = await republishPage(s, USER, 'alpha-team', null);
  ok(p, 'full projection ran');
  const tos = p.see_also.map((l) => l.to);
  ok(!tos.includes('dead-target'), `dead edge dropped in full projection: ${JSON.stringify(tos)}`);
  ok(tos.includes('live-target') && tos.includes('rows-only'), 'live edges survive');
});

test('case 4: idempotency (second republish byte-identical)', async () => {
  const { republishPageSeeAlso } = require(path.join(PRODUCT_B_DIR, 'republish.js'));
  const before = await s.getPage(USER, { slug: 'alpha-team' });
  const allRows = await s.listRows(USER, {});
  await republishPageSeeAlso(s, USER, 'alpha-team', allRows, null);
  const after = await s.getPage(USER, { slug: 'alpha-team' });
  // The surgical path adds no stamps: the projection must be byte-identical.
  eq(JSON.stringify(after), JSON.stringify(before), 'byte-identical over unchanged state');
});

test('teardown: drop mm_mm141b_eval and assert the db list is unchanged', async () => {
  await client.db(DB_NAME).dropDatabase();
  await s.close();
  await client.close();
  const probe = new (require(storeMod.resolveDriverPath()).MongoClient)(URI, {
    serverSelectionTimeoutMS: 5000,
  });
  await probe.connect();
  const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await probe.close();
  eq(dbsAfter, dbsBefore, 'db list unchanged after teardown');
  console.log('DROP CONFIRMED:', DB_NAME, 'dropped.');
});

(async () => {
  let failures = 0;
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
