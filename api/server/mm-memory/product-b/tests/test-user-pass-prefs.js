#!/usr/bin/env node
'use strict';
// test-user-pass-prefs.js — acceptance tests for
// product-b/user-pass-prefs.js (MM card MM-48): per-user ingestion pass
// preferences under the deployment-config ceiling.
//
// Semantics under test (binding): memory.mm.ingest.passes is the ADMIN
// CEILING — a config-disabled pass is ALWAYS false regardless of the user
// doc; a config-enabled pass is user-choosable; a user with no doc gets the
// ceiling values as effective state (lazy seed, nothing written). Writes are
// last-write-wins (NO revisions, unlike prompt-store.js — documented in the
// store header).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b48_prefs. The db is dropped in the teardown test and the database list
// is printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/product-b/tests/test-user-pass-prefs.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const prefsMod = require(path.join(PRODUCT_B_DIR, 'user-pass-prefs.js'));

const DB_NAME = 'mm_b48_prefs'; // isolated test db, never anything else
const DB_GUARD = /^mm_b48_prefs/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const _KEYS = ['extraction', 'agentImprovement', 'personalLearning'];

// ── tiny test harness (same shape as product-b/tests) ───────────────────────

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(
    a,
    b,
    msg || 'values differ: ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b),
  );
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

let client, db;
let store; // ceiling: all three passes enabled (the default deployment)
let cappedStore; // ceiling: extraction disabled by config
let dbsBefore = [];

test('connect to live Mongo and record db list BEFORE', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  store = prefsMod.createPassPrefsStore({ mongoClient: client, dbName: DB_NAME });
  cappedStore = prefsMod.createPassPrefsStore({
    mongoClient: client,
    dbName: DB_NAME,
    config: { ingest: { passes: { extraction: false } } },
  });
  await store.init();
});

// ── pure functions: effective-state semantics ───────────────────────────────

test('ceilingFromConfig: only an explicit false disables a pass (default true)', () => {
  eq(prefsMod.ceilingFromConfig(undefined), {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
  });
  eq(prefsMod.ceilingFromConfig({}), {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
  });
  eq(prefsMod.ceilingFromConfig({ extraction: false }), {
    extraction: false,
    agentImprovement: true,
    personalLearning: true,
  });
  eq(prefsMod.ceilingFromConfig({ agentImprovement: true }), {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
  });
});

test('effective: no user doc -> ceiling values (lazy seed)', () => {
  eq(prefsMod.effective({}, null), {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
  });
  eq(prefsMod.effective({ extraction: false }, null), {
    extraction: false,
    agentImprovement: true,
    personalLearning: true,
  });
  eq(
    prefsMod.effective({}, { userId: 'x' }),
    { extraction: true, agentImprovement: true, personalLearning: true },
    'a doc without passes falls back to the ceiling',
  );
});

test('effective: config-disabled pass is ALWAYS false, whatever the user doc says', () => {
  eq(
    prefsMod.effective(
      { extraction: false },
      { passes: { extraction: true, agentImprovement: true, personalLearning: true } },
    ),
    { extraction: false, agentImprovement: true, personalLearning: true },
    'ceiling overrides the user choice',
  );
  eq(
    prefsMod.effective(
      { personalLearning: false },
      { passes: { extraction: false, personalLearning: true } },
    ),
    { extraction: false, agentImprovement: true, personalLearning: false },
    'the second case caps personalLearning; the user doc extraction:false still applies',
  );
});

test('effective: config-enabled pass follows the user boolean (opt-out and opt-in)', () => {
  eq(
    prefsMod.effective({}, { passes: { extraction: false } }),
    { extraction: false, agentImprovement: true, personalLearning: true },
    'user opts out',
  );
  eq(
    prefsMod.effective({ agentImprovement: false }, { passes: { agentImprovement: false } }),
    { extraction: true, agentImprovement: false, personalLearning: true },
    'user opt-out under an enabled ceiling stays false',
  );
});

test('effective-state purity: same inputs -> same output, inputs not mutated', () => {
  const cfg = { extraction: false };
  const doc = { passes: { extraction: true, personalLearning: false } };
  const cfgSnap = JSON.stringify(cfg);
  const docSnap = JSON.stringify(doc);
  const a = prefsMod.effective(cfg, doc);
  const b = prefsMod.effective(cfg, doc);
  eq(a, b, 'deterministic');
  eq(JSON.stringify(cfg), cfgSnap, 'config not mutated');
  eq(JSON.stringify(doc), docSnap, 'user doc not mutated');
  const c = prefsMod.clampToCeiling(cfg, { extraction: true, agentImprovement: true });
  const d = prefsMod.clampToCeiling(cfg, { extraction: true, agentImprovement: true });
  eq(c, d, 'clamp is deterministic');
});

test('clampToCeiling: booleans only, unknown keys dropped, disabled passes forced off', () => {
  const r = prefsMod.clampToCeiling(
    { agentImprovement: false },
    {
      extraction: true,
      agentImprovement: true,
      hacker: true,
      personalLearning: 'yes',
    },
  );
  eq(
    r.passes,
    { extraction: true, agentImprovement: false, personalLearning: true },
    'hacker dropped, non-boolean falls to the ceiling, disabled pass forced off',
  );
  eq(r.clamped, ['agentImprovement'], 'clamped names the forced-off passes');
  const none = prefsMod.clampToCeiling({}, { extraction: false });
  eq(none.clamped, [], 'nothing clamped when the ceiling allows the request');
  eq(none.passes, { extraction: false, agentImprovement: true, personalLearning: true });
});

// ── store: lazy seed + isolation ────────────────────────────────────────────

test('lazy seed: constructing and init writes NOTHING; a read of a doc-less user writes nothing', async () => {
  eq(
    await db.collection('mm_user_pass_prefs').countDocuments({}),
    0,
    'collection empty before any write (enabling the module wrote nothing up front)',
  );
  const out = await store.getEffective('lazy-user');
  eq(out.ceiling, { extraction: true, agentImprovement: true, personalLearning: true });
  eq(
    out.user,
    { extraction: true, agentImprovement: true, personalLearning: true },
    'doc-less user gets the ceiling as effective state',
  );
  eq(
    await db.collection('mm_user_pass_prefs').countDocuments({}),
    0,
    'a read never writes (the seed is lazy: values come from the ceiling, not from a doc)',
  );
});

test('isolation: user A preference never affects user B', async () => {
  await store.setPasses('user-a', { extraction: false });
  const a = await store.getEffective('user-a');
  eq(a.user, { extraction: false, agentImprovement: true, personalLearning: true });
  const b = await store.getEffective('user-b');
  eq(
    b.user,
    { extraction: true, agentImprovement: true, personalLearning: true },
    'user B still sees the ceiling, not A preference',
  );
  const docA = await db.collection('mm_user_pass_prefs').findOne({ userId: 'user-a' });
  const docB = await db.collection('mm_user_pass_prefs').findOne({ userId: 'user-b' });
  eq(docB, null, 'B has no doc at all (nothing was written for B)');
  ok(docA && docA.passes.extraction === false, 'A doc stored its choice');
});

test('last-write-wins: a second write replaces the first (no revisions)', async () => {
  await store.setPasses('lww-user', { extraction: false, personalLearning: false });
  await store.setPasses('lww-user', { extraction: true });
  const out = await store.getEffective('lww-user');
  eq(
    out.user,
    { extraction: true, agentImprovement: true, personalLearning: true },
    'the latest write wins entirely',
  );
  eq(
    await db.collection('mm_user_pass_prefs').countDocuments({ userId: 'lww-user' }),
    1,
    'exactly one doc: no revision trail',
  );
  const doc = await db.collection('mm_user_pass_prefs').findOne({ userId: 'lww-user' });
  ok(
    typeof doc.updatedAt === 'string' && !Number.isNaN(Date.parse(doc.updatedAt)),
    'updatedAt stamped',
  );
});

test('ceiling store: a config-disabled pass stays false even when the user doc says true', async () => {
  // Write directly through the capped store's clamp, then force a raw doc
  // with extraction:true to prove the READ path still clamps.
  await cappedStore.setPasses('capped-user', { extraction: true, personalLearning: false });
  const out = await cappedStore.getEffective('capped-user');
  eq(out.ceiling, { extraction: false, agentImprovement: true, personalLearning: true });
  eq(
    out.user,
    { extraction: false, agentImprovement: true, personalLearning: false },
    'the clamp stored extraction=false and the requested personalLearning=false',
  );
  // hostile doc: extraction true in the db anyway
  await db
    .collection('mm_user_pass_prefs')
    .updateOne({ userId: 'capped-user' }, { $set: { 'passes.extraction': true } });
  const out2 = await cappedStore.getEffective('capped-user');
  eq(
    out2.user.extraction,
    false,
    'effective() forces a config-disabled pass off even against a stored true',
  );
  // and the unconstrained store sees the same doc as extraction:true
  const out3 = await store.getEffective('capped-user');
  eq(out3.user.extraction, true, 'the ceiling is per-store config, not per-doc');
});

// ── wrapPass: the ingest-loop hook ──────────────────────────────────────────

test('wrapPass: a pass runs only when the effective state allows it for that user', async () => {
  await store.setPasses('wrap-user', { personalLearning: false });
  let runs = 0;
  const fakePass = {
    async run() {
      runs++;
      return { proposals: [], reasons: [] };
    },
  };
  const wrapped = store.wrapPass(fakePass, 'wrap-user');
  const r1 = await wrapped.run({ userId: 'wrap-user', passKey: 'personalLearning' });
  eq(runs, 0, 'disabled pass never ran');
  eq(r1.skipped, true);
  eq(r1.reasons[0].reason, 'pass-disabled (personalLearning)');
  const r2 = await wrapped.run({ userId: 'wrap-user', passKey: 'extraction' });
  eq(runs, 1, 'enabled pass ran');
  eq(r2.skipped, undefined);
  const _r3 = await wrapped.run({ userId: 'other-user', passKey: 'personalLearning' });
  eq(runs, 2, 'a doc-less user keeps the ceiling: pass ran');
  // capped store: config-disabled even for a doc-less user
  const wrapped2 = cappedStore.wrapPass(fakePass, 'x');
  const r4 = await wrapped2.run({ userId: 'x', passKey: 'extraction' });
  eq(r4.skipped, true, 'config-disabled pass skipped for everyone');
  eq(runs, 2);
});

// ── userId mandatory + guards ───────────────────────────────────────────────

test('userId mandatory on every public method; dbName required', async () => {
  await throwsAsync(store.getDoc(), 'getDoc no userId');
  await throwsAsync(store.getDoc(''), 'getDoc empty userId');
  await throwsAsync(store.getEffective(undefined), 'getEffective no userId');
  await throwsAsync(store.setPasses(null, {}), 'setPasses no userId');
  let threw = false;
  try {
    prefsMod.createPassPrefsStore({ mongoClient: client });
  } catch (_) {
    threw = true;
  }
  ok(threw, 'dbName is required');
  threw = false;
  try {
    store.wrapPass({}, 'x');
  } catch (_) {
    threw = true;
  }
  ok(threw, 'wrapPass requires a pass with run()');
});

test('indexes exist after init: unique (userId)', async () => {
  const idx = await db.collection('mm_user_pass_prefs').indexes();
  ok(
    idx.some((i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify({ userId: 1 })),
    'unique (userId) index present',
  );
});

// ── teardown ─────────────────────────────────────────────────────────────────

test('teardown: drop mm_b48_prefs and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  // MM-104: assert THIS test's footprint, not exact global list identity. The
  // shared Mongo carries dbs left by other suites (mm_b48_prefs is also used
  // by tests/test-pass-pref-routes.js, and an exact-list comparison made this
  // teardown fail on unrelated drift during the full module sweep). Assert
  // instead: this test's db is gone, and no NEW db appeared that this test did
  // not drop. Same discipline as test-pass-pref-routes.js teardown.
  ok(!dbsAfter.includes(DB_NAME), 'mm_b48_prefs is gone');
  const created = dbsAfter.filter((n) => !dbsBefore.includes(n));
  eq(created, [], 'no new database appeared that this test did not drop');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
});

// ── runner ───────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}\n     ${e && e.stack ? e.stack : e}`);
    }
  }
  console.log(`\n${results.length} tests: ${results.length - failures} ok, ${failures} failed.`);
  process.exit(failures ? 1 : 0);
})();
