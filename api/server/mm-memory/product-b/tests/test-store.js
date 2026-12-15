#!/usr/bin/env node
'use strict';
// test-store.js — acceptance tests for product-b/store.js (MM card B1).
//
// Derived FROM THE SPEC: docs/design/mm-product-b-memory-pr.md §4 (Mongo store,
// userId scoping enforceable in code, markdown as generated read-only export),
// docs/design/mm-overview.md §4 M1(a), contract v1 (LedgerRow + PageProjection).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b1_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: node standalone-memory/product-b/tests/test-store.js
// Exit: 0 = all pass, 1 = at least one failure.

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const store = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b1_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b1_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── fixtures (synthetic, contract-shaped) ───────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      id: 'aabbccddeeff',
      conv: 'conv-2026-0001',
      date: '2026-12-01',
      entity: {
        name: 'example-method',
        type: 'task-type',
        slug: 'example-method',
        scope: 'collaboration',
      },
      lesson: 'Example lesson text for synthetic testing.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
}

function bookkeepingRow(over) {
  return Object.assign(
    {
      id: 'ff00ff00ff00',
      kind: 'cooccur',
      a: 'example-method',
      b: 'other-method',
      conv: 'conv-2026-0001',
      n: 1,
    },
    over || {},
  );
}

function page(over) {
  return Object.assign(
    {
      slug: 'example-method',
      name: 'Example Method',
      scope: 'collaboration',
      status: 'active',
      facts: [
        { text: 'Example lesson text for synthetic testing.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Example Method', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

// ── tiny test harness (same shape as core/tests) ────────────────────────────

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
async function throwsAsync(promise, label) {
  let threw = null;
  try {
    await promise;
  } catch (e) {
    threw = e;
  }
  ok(threw, `expected a throw: ${label}`);
  return threw;
}

// ── lifecycle: connect, guard, drop ─────────────────────────────────────────

let client, db, s;
let dbsBefore = [];
let tmpDir = null;

test('connect to live Mongo and record db list BEFORE', async () => {
  const { MongoClient } = require(store.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  // Start from a clean slate.
  await db.dropDatabase();
  s = store.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
});

// ── userId mandatory ────────────────────────────────────────────────────────

test('userId mandatory: appendRow without userId throws', async () => {
  await throwsAsync(s.appendRow({ id: 'aabbccddeeff' }, lessonRow()), 'appendRow no userId');
  await throwsAsync(s.appendRow(undefined, lessonRow()), 'appendRow undefined userId');
});

test('userId mandatory: getRow/listRows/upsertPage/getPage/listPages without userId throw', async () => {
  await throwsAsync(s.getRow({ id: 'aabbccddeeff' }), 'getRow no userId');
  await throwsAsync(s.listRows({}), 'listRows no userId');
  await throwsAsync(s.upsertPage({ slug: 'x' }, page()), 'upsertPage no userId');
  await throwsAsync(s.getPage({ slug: 'x' }), 'getPage no userId');
  await throwsAsync(s.listPages({}), 'listPages no userId');
  await throwsAsync(s.exportMarkdown({ outDir: os.tmpdir() }), 'exportMarkdown no userId');
});

// ── write, read, isolation ──────────────────────────────────────────────────

test('appendRow writes a contract row; getRow returns it', async () => {
  const row = lessonRow({ userId: 'user-a' });
  const stored = await s.appendRow('user-a', row);
  ok(stored, 'appendRow returned a row');
  const got = await s.getRow('user-a', { id: 'aabbccddeeff' });
  ok(got, 'getRow found the row');
  eq(got.lesson, row.lesson);
});

test('isolation: user A rows are invisible to user B (and reverse)', async () => {
  await s.appendRow('user-a', lessonRow({ id: 'aabbccddeeff' }));
  await s.appendRow('user-b', lessonRow({ id: 'aabbccddeeff', lesson: 'User B own lesson.' }));
  const bList = await s.listRows('user-b');
  eq(bList.length, 1, 'user B sees exactly one row');
  eq(bList[0].lesson, 'User B own lesson.');
  const aGetsB = await s.getRow('user-a', { id: 'abcdef000000' });
  eq(aGetsB, null, 'user A cannot read a row it does not own by id');
  const bSeesA = await s.listRows('user-b', {});
  ok(
    bSeesA.every((r) => r.lesson !== 'Example lesson text for synthetic testing.'),
    'B never sees A lesson text',
  );
});

test('idempotent replay: appendRow twice with same (userId,id) is a no-op returning the existing row', async () => {
  const row = lessonRow({ id: 'aaaaaa000001', lesson: 'First version.' });
  const first = await s.appendRow('user-a', row);
  const second = await s.appendRow('user-a', row);
  eq(second.id, first.id, 'second call returns the existing row');
  const count = await db
    .collection('mm_ledger')
    .countDocuments({ userId: 'user-a', id: 'aaaaaa000001' });
  eq(count, 1, 'exactly one stored row after replay');
});

test('different users, same id -> two distinct rows (id space is per-user)', async () => {
  await s.appendRow('user-a', lessonRow({ id: 'aaaaaa000002' }));
  await s.appendRow('user-b', lessonRow({ id: 'aaaaaa000002', lesson: 'B version.' }));
  const aCount = await db
    .collection('mm_ledger')
    .countDocuments({ userId: 'user-a', id: 'aaaaaa000002' });
  const bCount = await db
    .collection('mm_ledger')
    .countDocuments({ userId: 'user-b', id: 'aaaaaa000002' });
  eq(aCount, 1);
  eq(bCount, 1);
  const aRow = await s.getRow('user-a', { id: 'aaaaaa000002' });
  const bRow = await s.getRow('user-b', { id: 'aaaaaa000002' });
  ok(aRow.lesson !== bRow.lesson, 'the two rows are distinct');
});

test('listRows filters: kind, lifecycle, since', async () => {
  await s.appendRow(
    'user-a',
    lessonRow({ id: 'aaaaaa0000f1', date: '2026-12-01', lifecycle: 'assumption' }),
  );
  await s.appendRow(
    'user-a',
    lessonRow({ id: 'aaaaaa0000f2', date: '2026-12-10', lifecycle: 'confirmed' }),
  );
  await s.appendRow('user-a', bookkeepingRow({ id: 'aaaaaa0000f3' }));
  const lessons = await s.listRows('user-a', { kind: null }); // kind:null -> lesson class only
  ok(lessons.length >= 2 && lessons.every((r) => !r.kind), 'kind filter isolates lesson rows');
  const bk = await s.listRows('user-a', { kind: 'cooccur' });
  eq(bk.length, 1);
  eq(bk[0].kind, 'cooccur');
  const conf = await s.listRows('user-a', { lifecycle: 'confirmed' });
  eq(conf.length, 1);
  eq(conf[0].id, 'aaaaaa0000f2');
  const since = await s.listRows('user-a', { since: '2026-12-05T00:00:00Z' });
  // since compares date/valid_from; bookkeeping rows carry no date field and
  // cannot be proven "since", so the store excludes them (documented choice).
  ok(since.length >= 1 && since.every((r) => r.date), 'since keeps dated rows only');
  ok(!since.some((r) => r.id === 'aaaaaa0000f1'), 'since excludes the early lesson row');
  ok(
    since.some((r) => r.id === 'aaaaaa0000f2'),
    'since keeps the later lesson row',
  );
});

test('page upsert replaces; getPage/listPages scoped', async () => {
  await s.upsertPage('user-a', page({ userId: 'user-a' }));
  const v1 = await s.getPage('user-a', { slug: 'example-method' });
  eq(v1.name, 'Example Method');
  await s.upsertPage('user-a', page({ name: 'Example Method v2', userId: 'user-a' }));
  const v2 = await s.getPage('user-a', { slug: 'example-method' });
  eq(v2.name, 'Example Method v2', 'upsert fully replaces the projection');
  const bPages = await s.listPages('user-b');
  eq(bPages.length, 0, 'user B sees no pages');
  const aPages = await s.listPages('user-a', { status: 'active' });
  eq(aPages.length, 1);
  const none = await s.listPages('user-a', { status: 'tombstone' });
  eq(none.length, 0);
  const bGet = await s.getPage('user-b', { slug: 'example-method' });
  eq(bGet, null, 'user B cannot read user A page');
});

// ── contract validation on write ────────────────────────────────────────────

test('invalid row rejected on write: missing required contract field', async () => {
  const bad = lessonRow({ id: 'aaaaaa0000b1' });
  delete bad.lesson; // required for lesson-class rows
  await throwsAsync(s.appendRow('user-a', bad), 'appendRow invalid row');
  const count = await db.collection('mm_ledger').countDocuments({ id: 'aaaaaa0000b1' });
  eq(count, 0, 'nothing stored for the rejected row');
});

test('invalid page rejected on write', async () => {
  const bad = page({ slug: 'BAD SLUG!' });
  await throwsAsync(s.upsertPage('user-a', bad), 'upsertPage invalid page');
});

// ── indexes ─────────────────────────────────────────────────────────────────

test('indexes exist after init: compound (userId,id) + (userId,slug) + query indexes', async () => {
  const ledgerIdx = await db.collection('mm_ledger').indexes();
  const pageIdx = await db.collection('mm_pages').indexes();
  const has = (idx, key) => idx.some((i) => JSON.stringify(i.key) === JSON.stringify(key));
  ok(has(ledgerIdx, { userId: 1, id: 1 }), 'ledger (userId,id) index');
  ok(
    ledgerIdx.some(
      (i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify({ userId: 1, id: 1 }),
    ),
    'ledger (userId,id) is UNIQUE',
  );
  ok(has(pageIdx, { userId: 1, slug: 1 }), 'pages (userId,slug) index');
  ok(
    pageIdx.some(
      (i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify({ userId: 1, slug: 1 }),
    ),
    'pages (userId,slug) is UNIQUE',
  );
  ok(has(ledgerIdx, { userId: 1, kind: 1 }), 'ledger (userId,kind) query index');
  ok(has(ledgerIdx, { userId: 1, lifecycle: 1 }), 'ledger (userId,lifecycle) query index');
});

// ── markdown export ─────────────────────────────────────────────────────────

test('markdown export: one md file per page with front-matter mirror, per-user content', async () => {
  await s.upsertPage('user-a', page({ userId: 'user-a', name: 'Alpha Secret Page' }));
  await s.upsertPage(
    'user-b',
    page({ slug: 'beta-secret-page', name: 'Beta Secret Page', userId: 'user-b' }),
  );
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-b1-export-'));
  const written = await s.exportMarkdown('user-a', { outDir: tmpDir });
  ok(Array.isArray(written) && written.length >= 1, 'exportMarkdown returns written files');
  const files = fs.readdirSync(tmpDir);
  ok(files.includes('example-method.md'), `expected example-method.md in ${files.join(',')}`);
  const content = fs.readFileSync(path.join(tmpDir, 'example-method.md'), 'utf8');
  ok(content.includes('Alpha Secret Page'), 'export contains the page name');
  ok(content.includes('---'), 'export has front-matter fences');
  ok(!content.includes('Beta Secret Page'), 'user A export contains NO user B content');
  const bDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-b1-export-'));
  await s.exportMarkdown('user-b', { outDir: bDir });
  const bContent = fs.readFileSync(path.join(bDir, 'beta-secret-page.md'), 'utf8');
  ok(bContent.includes('Beta Secret Page'), 'user B export contains B content');
  ok(!bContent.includes('Alpha Secret Page'), 'user B export contains NO user A content');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b1_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b1_eval is gone');
  await client.close();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
});

// ── runner ──────────────────────────────────────────���───────────────────────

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
