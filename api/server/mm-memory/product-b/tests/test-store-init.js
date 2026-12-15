#!/usr/bin/env node
'use strict';
// test-store-init.js — MM-79: store.init() must be wired in production paths.
//
// The defect: appendRow's duplicate-replay idempotency (store.js, catches
// Mongo code 11000) only fires when the UNIQUE (userId,id) index exists.
// init() creates it, but init() had zero production callers, so a replayed
// appendRow silently landed as a duplicate ledger row — breaking the
// "re-running is free" claim of rebuild/ingest.
//
// This test proves the guarantee gap WITHOUT the index and the guarantee WITH
// it, and that init() is idempotent (safe to call twice).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b79_eval. The db is dropped in teardown and the database list is printed
// before/after to prove the live Mongo is untouched. Synthetic data only.
//
// Usage: node product-b/tests/test-store-init.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const store = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b79_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b79_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── fixture (synthetic, contract-shaped) ────────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      id: 'b79b79b7979',
      conv: 'conv-2026-0001',
      date: '2026-12-01',
      entity: {
        name: 'example-method',
        type: 'task-type',
        slug: 'example-method',
        scope: 'collaboration',
      },
      lesson: 'Synthetic lesson text for MM-79 index wiring test.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
}

// ── tiny test harness (same shape as the other product-b suites) ────────────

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

// ── lifecycle: connect, record db list ──────────────────────────────────────

let client, db, s;
let dbsBefore = [];

test('connect to live Mongo and record db list BEFORE', async () => {
  const { MongoClient } = require(store.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = store.createStore({ mongoClient: client, dbName: DB_NAME });
});

// ── the guarantee gap: WITHOUT init() a replay lands as a duplicate ─────────

test('WITHOUT init(): replayed appendRow (same userId+id) lands as DUPLICATE rows', async () => {
  // Separate collection: the gap demo must run BEFORE any unique index exists
  // on mm_ledger, otherwise init() itself would fail on pre-existing dupes.
  const row = lessonRow({ id: 'b79000000001' });
  await db.collection('mm_ledger_gapdemo').insertOne(Object.assign({}, row, { userId: 'user-a' }));
  await db.collection('mm_ledger_gapdemo').insertOne(Object.assign({}, row, { userId: 'user-a' }));
  // No unique index on this collection -> Mongo accepts the replay silently.
  // appendRow's 11000 catch never fires; the duplicate simply lands.
  const count = await db
    .collection('mm_ledger_gapdemo')
    .countDocuments({ userId: 'user-a', id: 'b79000000001' });
  eq(count, 2, 'GAP: without the unique index the replay duplicated (this is the defect)');
});

// ── WITH init(): the same replay is free ────────────────────────────────────

test('init() is idempotent: calling it twice does not throw', async () => {
  await s.init();
  await s.init(); // createIndexes on existing identical indexes: no-op, no throw
});

test('WITH init(): replayed appendRow returns the existing row, single stored row', async () => {
  const row = lessonRow({ id: 'b79000000002', lesson: 'First version.' });
  const first = await s.appendRow('user-a', row);
  const second = await s.appendRow('user-a', row); // unique index -> 11000 -> idempotent path
  ok(second, 'second append did not throw (idempotent path)');
  eq(second.id, first.id, 'second call returns the existing row');
  const count = await db
    .collection('mm_ledger')
    .countDocuments({ userId: 'user-a', id: 'b79000000002' });
  eq(count, 1, 'exactly one stored row after replay (re-running is free)');
});

// ── wiring evidence: production call sites must call store.init() ───────────

test('wiring: mcp-server.js main path calls store.init() after buildStore', async () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(PRODUCT_B_DIR, 'mcp-server.js'), 'utf8');
  const mainBlock = src.slice(src.indexOf('if (require.main === module)'));
  // Prettier (MM-82) reflows the call to a chained `store\n  .init()` form;
  // match both the single-line and the chain-across-lines shape.
  ok(
    /store\s*\.\s*init\s*\(\s*\)/.test(mainBlock),
    'mcp-server.js require.main block must await store.init() after buildStore',
  );
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b79_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b79_eval is gone');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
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
