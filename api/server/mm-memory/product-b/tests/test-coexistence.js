#!/usr/bin/env node
'use strict';
// test-coexistence.js — acceptance tests for product-b/coexistence.js (MM card B4).
//
// Derived FROM THE SPEC: docs/design/mm-product-b-memory-pr.md §3 (coexistence
// and migration, LOCKED), docs/design/mm-overview.md §2 decision 10 and §4 M1(f).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b4_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched. The "upstream
// memory" side is simulated with fake write-target collections inside
// mm_b4_eval (upstream_memory_sim); real upstream collections are never touched.
//
// Usage: node standalone-memory/product-b/tests/test-coexistence.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const coex = require(path.join(PRODUCT_B_DIR, 'coexistence.js'));
const { createStore, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b4_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b4_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

let pass = 0,
  fail = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail++;
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

// Fake upstream write-target: a collection-shaped object with the write
// methods the live sites need. Records every call that gets through.
function fakeUpstreamCollection(db, name) {
  const col = db.collection(name);
  const calls = { writes: 0, reads: 0 };
  const record = () => {
    calls.writes++;
  };
  return {
    calls,
    insertOne: async (doc) => {
      record();
      return col.insertOne(doc);
    },
    updateOne: async (f, u) => {
      record();
      return col.updateOne(f, u);
    },
    updateMany: async (f, u) => {
      record();
      return col.updateMany(f, u);
    },
    deleteOne: async (f) => {
      record();
      return col.deleteOne(f);
    },
    deleteMany: async (f) => {
      record();
      return col.deleteMany(f);
    },
    bulkWrite: async (ops) => {
      record();
      return col.bulkWrite(ops);
    },
    findOne: async (f) => {
      calls.reads++;
      return col.findOne(f);
    },
    find: async (f) => {
      calls.reads++;
      return col.find(f).toArray();
    },
  };
}

async function main() {
  const { MongoClient } = require(resolveDriverPath());
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);

  console.log(
    `db list BEFORE: ${(await client.db().admin().listDatabases()).databases
      .map((d) => d.name)
      .sort()
      .join(', ')}`,
  );

  // ── 1. default off: upstream writes pass through, MM store untouched ──────
  const store = createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();

  await test('default off: mmEnabled=false, upstreamReadable=true', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    const state = await sw.readCoexistenceState();
    assert.strictEqual(state.mmEnabled, false);
    assert.strictEqual(state.upstreamReadable, true);
    assert.strictEqual(state.frozenAt, undefined);
  });

  await test('default off: upstream write passes through untouched', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    const upstream = fakeUpstreamCollection(db, 'upstream_memory_sim');
    const guarded = sw.wrapUpstreamWriter(upstream.insertOne.bind(upstream));
    await guarded({ _id: 'w1', text: 'pass-through' });
    assert.strictEqual(upstream.calls.writes, 1);
    const doc = await db.collection('upstream_memory_sim').findOne({ _id: 'w1' });
    assert.ok(doc, 'write must have landed in the fake upstream collection');
    // MM store untouched: no coexistence log for a pass-through write
    const log = await db.collection('mm_coexistence_log').find({}).toArray();
    assert.strictEqual(log.length, 0, 'a write with MM off must not create log entries');
  });

  // ── 2. flip on: upstream write rejected with MM_ACTIVE, read allowed ──────
  await test('flip on: upstream write rejected with MM_ACTIVE error', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    const upstream = fakeUpstreamCollection(db, 'upstream_memory_sim');
    const guarded = sw.wrapUpstreamWriter(upstream.insertOne.bind(upstream));
    await sw.setMmEnabled(true, { by: 'test-flip' });
    const state = await sw.readCoexistenceState();
    assert.strictEqual(state.mmEnabled, true);
    assert.ok(state.frozenAt instanceof Date, 'frozenAt must be a timestamp');
    let err = null;
    try {
      await guarded({ _id: 'w2', text: 'must fail' });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'write must be rejected while MM is active');
    assert.ok(
      /MM_ACTIVE/.test(err.message),
      `error must carry MM_ACTIVE code, got: ${err && err.message}`,
    );
    assert.ok(/frozen/.test(err.message), 'error must say upstream memory writes are frozen');
    const doc = await db.collection('upstream_memory_sim').findOne({ _id: 'w2' });
    assert.strictEqual(doc, null, 'rejected write must not land');
    assert.strictEqual(upstream.calls.writes, 0, 'underlying writer must not be invoked');
  });

  await test('flip on: upstream READ still allowed', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    const upstream = fakeUpstreamCollection(db, 'upstream_memory_sim');
    const guardedRead = sw.wrapUpstreamReader(upstream.findOne.bind(upstream));
    const doc = await guardedRead({ _id: 'w1' });
    assert.ok(doc, 'read must return the pre-freeze document');
    assert.ok(upstream.calls.reads >= 1);
    const state = await sw.readCoexistenceState();
    assert.strictEqual(state.upstreamReadable, true);
  });

  // ── 3. guard checks state at CALL time, not wrap time ─────────────────────
  await test('guard checks state at call time: wrap first, flip after, write rejected', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    const upstream = fakeUpstreamCollection(db, 'upstream_memory_sim');
    const guarded = sw.wrapUpstreamWriter(upstream.insertOne.bind(upstream));
    await guarded({ _id: 'w3', text: 'wrapped while off' }); // passes
    await sw.setMmEnabled(true, { by: 'test-flip' }); // flip AFTER wrap
    let err = null;
    try {
      await guarded({ _id: 'w4', text: 'after flip' });
    } catch (e) {
      err = e;
    }
    assert.ok(
      err && /MM_ACTIVE/.test(err.message),
      'post-flip write through the same guard must be rejected',
    );
    assert.ok(
      await db.collection('upstream_memory_sim').findOne({ _id: 'w3' }),
      'pre-flip write must persist',
    );
  });

  // ── 4. flip off: writes pass again; frozenAt history preserved ────────────
  await test('flip off: writes pass through again; frozenAt preserved in state', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    const upstream = fakeUpstreamCollection(db, 'upstream_memory_sim');
    const guarded = sw.wrapUpstreamWriter(upstream.insertOne.bind(upstream));
    await sw.setMmEnabled(true, { by: 'test-flip' });
    const frozen = (await sw.readCoexistenceState()).frozenAt;
    await sw.setMmEnabled(false, { by: 'test-flip' });
    const state2 = await sw.readCoexistenceState();
    assert.strictEqual(state2.mmEnabled, false);
    assert.deepStrictEqual(
      new Date(state2.frozenAt).getTime(),
      new Date(frozen).getTime(),
      're-disable must NOT erase the freeze history (monotonic frozenAt)',
    );
    await guarded({ _id: 'w5', text: 'passes after re-disable' });
    assert.strictEqual(upstream.calls.writes, 1);
    assert.ok(await db.collection('upstream_memory_sim').findOne({ _id: 'w5' }));
  });

  // ── 5. audit log records every flip with timestamps ───────────────────────
  await test('audit log: every flip recorded with timestamps in mm_coexistence_log', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    await sw.setMmEnabled(true, { by: 'audit-test' });
    await sw.setMmEnabled(false, { by: 'audit-test' });
    await sw.setMmEnabled(true, { by: 'audit-test' });
    const log = await db
      .collection('mm_coexistence_log')
      .find({ by: 'audit-test' })
      .sort({ at: 1 })
      .toArray();
    assert.strictEqual(log.length, 3, `expected 3 flip entries, got ${log.length}`);
    for (const e of log) {
      assert.ok(e.at instanceof Date, 'each entry needs an at timestamp');
      assert.ok(typeof e.mmEnabled === 'boolean', 'each entry needs the new mmEnabled value');
    }
    assert.deepStrictEqual(
      log.map((e) => e.mmEnabled),
      [true, false, true],
    );
  });

  // ── 6. assertNoDualWrite ──────────────────────────────────────────────────
  await test('assertNoDualWrite: clean state passes', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: true },
    });
    await sw.assertNoDualWrite(); // must not throw
  });

  await test('assertNoDualWrite: MM off => never throws (nothing frozen)', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: {
        mmEnabled: false,
        upstreamWriteProbe: async () => [{ at: new Date(Date.now() + 60000), site: 'sim' }],
      },
    });
    await sw.assertNoDualWrite();
  });

  await test('assertNoDualWrite: newer upstream write activity after frozenAt throws', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    await sw.setMmEnabled(true, { by: 'dual-test' });
    const frozen = (await sw.readCoexistenceState()).frozenAt;
    // injectable probe reports an upstream write AFTER the freeze: forbidden state
    sw.setWriteProbe(async () => [
      { at: new Date(new Date(frozen).getTime() + 5000), site: 'sim:add_to_memory' },
    ]);
    let err = null;
    try {
      await sw.assertNoDualWrite();
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'dual write detection must throw');
    assert.ok(
      /MM_ACTIVE/.test(err.message),
      `error must carry MM_ACTIVE code, got: ${err && err.message}`,
    );
    assert.ok(
      /dual|two active/i.test(err.message),
      `error must name the forbidden state, got: ${err && err.message}`,
    );
  });

  // ── 7. collection-level guard ─────────────────────────────────────────────
  await test('collection-level guard: writes to guarded collection rejected, others pass', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    await sw.setMmEnabled(true, { by: 'coll-test' });
    // guard predicate: only upstream memory collections are frozen; the
    // helper never guesses by name, the caller names the targets.
    const isUpstream = (name) => name === 'upstream_memory_sim';
    const real = db.collection('upstream_memory_sim');
    const guarded = sw.guardMongoCollectionWrite(real, {
      collectionName: 'upstream_memory_sim',
      guard: isUpstream,
    });
    let err = null;
    try {
      await guarded.insertOne({ _id: 'c1', text: 'guarded collection' });
    } catch (e) {
      err = e;
    }
    assert.ok(err && /MM_ACTIVE/.test(err.message), 'guarded collection write must be rejected');
    // a collection outside the guard predicate passes through untouched
    const other = sw.guardMongoCollectionWrite(db.collection('upstream_other_sim'), {
      collectionName: 'upstream_other_sim',
      guard: isUpstream,
    });
    await other.insertOne({ _id: 'c2' });
    assert.ok(
      await db.collection('upstream_other_sim').findOne({ _id: 'c2' }),
      'non-upstream collection write must pass',
    );
    assert.strictEqual(await real.findOne({ _id: 'c1' }), null, 'rejected write must not land');
    // reads on the guarded collection still pass while frozen
    const readDoc = await guarded.findOne({ _id: 'c1' });
    assert.strictEqual(readDoc, null); // readable, just empty — not an error
  });

  // ── 8. userId scoping: GLOBAL by design (stated, tested) ──────────────────
  // Design decision: the switch is a PROCESS-GLOBAL deployment flag, not
  // per-user. Enabling MM freezes upstream writes for the whole deployment;
  // a per-user freeze would leave two active systems for every other user,
  // which is exactly the forbidden state. State shape carries no userId.
  await test('userId scoping: switch state is global (no per-user state exists)', async () => {
    const sw = coex.createCoexistenceSwitch({
      mmStore: store,
      dbRef: db,
      config: { mmEnabled: false },
    });
    await sw.setMmEnabled(true, { by: 'scope-test' });
    const s1 = await sw.readCoexistenceState();
    const s2 = await sw.readCoexistenceState({ userId: 'user-A' });
    const s3 = await sw.readCoexistenceState({ userId: 'user-B' });
    assert.deepStrictEqual(s1, s2);
    assert.deepStrictEqual(s2, s3);
    assert.strictEqual(s1.userId, undefined, 'global state must not carry a userId');
    // and the audit log has no userId dimension
    const withUser = await db
      .collection('mm_coexistence_log')
      .countDocuments({ userId: { $exists: true } });
    assert.strictEqual(withUser, 0);
  });

  // ── 9. teardown: drop mm_b4_eval, prove db list identical ─────────────────
  await test('teardown: drop mm_b4_eval; db list before/after identical', async () => {
    const before = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    assert.ok(before.includes(DB_NAME), 'isolated db must exist before teardown');
    await db.dropDatabase();
    const after = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    assert.deepStrictEqual(
      after,
      before.filter((n) => n !== DB_NAME),
      'database list after teardown must equal the pre-test list (isolated db gone)',
    );
    console.log(
      `db list AFTER drop: ${after.join(', ')} (${DB_NAME} absent: ${!after.includes(DB_NAME)})`,
    );
  });

  await client.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('failures: ' + failures.join('; '));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
