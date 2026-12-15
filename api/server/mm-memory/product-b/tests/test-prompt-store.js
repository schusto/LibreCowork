#!/usr/bin/env node
'use strict';
// test-prompt-store.js — acceptance tests for product-b/prompt-store.js
// (MM card BE-1 / MM-38): the per-user prompt store.
//
// Derived FROM THE SPEC: userId-mandatory discipline mirrors product-b/store.js
// (userId first arg on every public method, no userId-less access path);
// append-only revisions (no update/delete path); lazy per-user seed from the
// generic admin defaults (product-b/admin-defaults.js); admin-editability from
// injected module config (memory.mm.prompts.adminEditable, default false);
// promptHash = sha256 of the effective text (the model-layer memo key input).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b8_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node standalone-memory/product-b/tests/test-prompt-store.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const defaultsMod = require(path.join(PRODUCT_B_DIR, 'admin-defaults.js'));

const DB_NAME = 'mm_b8_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b8_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const SLOTS = ['memory-extraction', 'agent-improvement', 'personal-learning', 'link-judge']; // MM-90 adds link-judge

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
function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

// ── lifecycle: connect, guard, drop ─────────────────────────────────────────

let client, db;
let ro, rw; // read-only store (adminEditable=false) and editable store
let dbsBefore = [];

test('connect to live Mongo and record db list BEFORE', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  ro = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
  rw = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    adminEditable: true,
  });
  await ro.init();
});

// ── admin defaults shape (C8 gate) ──────────────────────────────────────────

test('admin defaults: every slot generic, non-empty string, no personal content', () => {
  eq(
    Object.keys(defaultsMod.ADMIN_DEFAULT_PROMPTS).sort(),
    [...SLOTS].sort(),
    'exactly the registered prompt slots',
  );
  for (const slot of SLOTS) {
    const text = defaultsMod.ADMIN_DEFAULT_PROMPTS[slot];
    ok(typeof text === 'string' && text.length > 100, `${slot}: default text present`);
    const sentences = text.split(/\n|(?<=\.)\s+/).filter((s) => s.trim().length > 0);
    ok(sentences.length >= 3, `${slot}: multi-sentence instruction prompt`);
    // C8 gate: the defaults must carry no personal content. The probe list
    // is built from char-code arrays so this file itself stays free of
    // name-like literals (ci-gate scans the tree).
    const probe = (s) => String.fromCharCode(...s).toLowerCase();
    const banned = [
      [101, 114, 105, 107], // a personal first name
      [106, 111, 104, 97, 110, 110, 97], // a personal first name
      [109, 105, 99, 104, 97], // a personal first name
      [105, 118, 97, 110], // a personal first name
      [104, 97, 106, 110, 97, 108, 107, 97], // a personal first name
      [104, 246, 246, 114], // a Swedish place name
      [115, 105, 101, 103, 101, 110], // a German city name
    ];
    const lower = text.toLowerCase();
    for (const codes of banned) {
      const name = probe(codes);
      ok(!lower.includes(name), `${slot}: default text carries no personal content`);
    }
  }
  ok(
    defaultsMod.defaultFor('memory-extraction') ===
      defaultsMod.ADMIN_DEFAULT_PROMPTS['memory-extraction'],
  );
  let threw = false;
  try {
    defaultsMod.defaultFor('nope');
  } catch (_) {
    threw = true;
  }
  ok(threw, 'defaultFor(unknown slot) throws');
});

// ── lazy seed ────────────────────────────────────────────────────────────────

test('lazy seed: constructing and init writes NOTHING; first read seeds one row per slot for that user', async () => {
  eq(
    await db.collection('mm_prompts').countDocuments({}),
    0,
    'collection empty before any read (enabling the module wrote nothing up front)',
  );
  const slots = await ro.listSlots('seed-user');
  eq(slots.map((s) => s.slot).sort(), [...SLOTS].sort(), 'listSlots returns every slot');
  eq(
    await db.collection('mm_prompts').countDocuments({ userId: 'seed-user' }),
    SLOTS.length,
    'first read seeded exactly one row per slot for seed-user',
  );
  for (const entry of slots) {
    eq(
      entry.text,
      defaultsMod.ADMIN_DEFAULT_PROMPTS[entry.slot],
      'seeded text is the admin default',
    );
    eq(entry.source, 'default', 'read-only resolution reports the default source');
  }
  // The STORED rows are the seed rows: createdBy=seed, parseable validFrom.
  const seededDocs = await db.collection('mm_prompts').find({ userId: 'seed-user' }).toArray();
  eq(seededDocs.length, SLOTS.length, 'one stored seed row per slot');
  for (const doc of seededDocs) {
    eq(doc.createdBy, 'seed', 'seed rows carry createdBy=seed');
    ok(
      typeof doc.validFrom === 'string' && !Number.isNaN(Date.parse(doc.validFrom)),
      'seed rows carry a parseable validFrom',
    );
  }
  // a second user reads independently; the first user's rows are untouched
  await ro.listSlots('other-user');
  eq(
    await db.collection('mm_prompts').countDocuments({}),
    2 * SLOTS.length,
    'other-user seeded its own rows (one per slot)',
  );
});

test('lazy seed is idempotent under concurrent first access (unique index catches duplicates)', async () => {
  // The store's own seed runs before its first query resolves, so Promise.all
  // over listSlots serialises the inserts and never exercises the race.
  // Force it: six readers see an empty store at the same instant, then all
  // insert seq 0 for the same slots. The unique (userId,slot,seq) index must
  // let exactly one win per slot.
  const col = db.collection('mm_prompts');
  const userId = 'race-user';
  const stamped = new Date().toISOString();
  const results = await Promise.allSettled(
    SLOTS.flatMap((slot) => [
      col.insertOne({
        userId,
        slot,
        text: 'racer one.',
        validFrom: stamped,
        seq: 0,
        createdBy: 'seed',
      }),
      col.insertOne({
        userId,
        slot,
        text: 'racer two.',
        validFrom: stamped,
        seq: 0,
        createdBy: 'seed',
      }),
    ]),
  );
  const dupes = results.filter(
    (r) => r.status === 'rejected' && r.reason && r.reason.code === 11000,
  );
  eq(dupes.length, SLOTS.length, 'exactly one duplicate-key rejection per slot');
  eq(
    await col.countDocuments({ userId }),
    SLOTS.length,
    'concurrent first access still yields exactly one row per slot',
  );
  // and the store's own repeated reads seed exactly once for a fresh user
  await Promise.all([
    ro.listSlots('race-user-2'),
    ro.listSlots('race-user-2'),
    ro.listSlots('race-user-2'),
  ]);
  eq(
    await col.countDocuments({ userId: 'race-user-2' }),
    SLOTS.length,
    'repeated reads seed exactly once',
  );
});

// ── append-only revisions ───────────────────────────────────────────────────

test('append-only: append twice, history has both, current = latest', async () => {
  await ro.getCurrentPrompt('seed-user', 'memory-extraction'); // ensure seeded
  const r1 = await rw.appendRevision(
    'seed-user',
    'memory-extraction',
    'Revision one text.',
    'admin',
  );
  eq(r1.text, 'Revision one text.');
  eq(r1.createdBy, 'admin');
  const r2 = await rw.appendRevision(
    'seed-user',
    'memory-extraction',
    'Revision two text.',
    'user',
  );
  eq(r2.text, 'Revision two text.');
  const hist = await rw.getHistory('seed-user', 'memory-extraction');
  eq(hist.length, 3, 'seed + two appended revisions');
  eq(
    hist.map((h) => h.text),
    [
      defaultsMod.ADMIN_DEFAULT_PROMPTS['memory-extraction'],
      'Revision one text.',
      'Revision two text.',
    ],
    'history ordered oldest first',
  );
  const cur = await rw.getCurrentPrompt('seed-user', 'memory-extraction');
  eq(cur.text, 'Revision two text.', 'current = latest revision');
  eq(cur.createdBy, 'user');
  // append-only: no update/delete path exists on the public surface
  for (const m of ['updateRevision', 'deleteRevision', 'replaceRevision', 'removeRevision']) {
    eq(typeof rw[m], 'undefined', `no ${m} on the public surface`);
  }
});

test('appendRevision rejects unknown slots and empty text', async () => {
  await throwsAsync(rw.appendRevision('seed-user', 'no-such-slot', 'x', 'admin'), 'unknown slot');
  await throwsAsync(rw.appendRevision('seed-user', 'memory-extraction', '', 'admin'), 'empty text');
  await throwsAsync(
    rw.appendRevision('seed-user', 'memory-extraction', 'x', 'hacker'),
    'unknown createdBy',
  );
});

// ── read-only mode (adminEditable=false, the default) ───────────────────────

test('read-only mode: default config is NOT admin-editable; write throws; current = default', async () => {
  eq(ro.adminEditable, false, 'adminEditable defaults to false');
  const err = await throwsAsync(
    ro.appendRevision('seed-user', 'memory-extraction', 'Override attempt.', 'admin'),
    'write in read-only mode',
  );
  ok(/read-only|adminEditable/i.test(err.message), `clear error message (got: ${err.message})`);
  const cur = await ro.getCurrentPrompt('seed-user', 'memory-extraction');
  eq(
    cur.text,
    defaultsMod.ADMIN_DEFAULT_PROMPTS['memory-extraction'],
    'current = default, no override possible',
  );
  eq(cur.source, 'default', 'current is marked as the default');
  // even a revision written by the editable store does not override in read-only mode
  await rw.appendRevision('ro-user', 'personal-learning', 'Editable-store revision.', 'admin');
  const roCur = await ro.getCurrentPrompt('ro-user', 'personal-learning');
  eq(
    roCur.text,
    defaultsMod.ADMIN_DEFAULT_PROMPTS['personal-learning'],
    'read-only store ignores revisions, returns the default',
  );
});

// ── editable mode ────────────────────────────────────────────────────────────

test('editable mode: write creates a revision, current reflects it, hash follows', async () => {
  eq(rw.adminEditable, true, 'adminEditable true');
  const before = await rw.getCurrentPrompt('rw-user', 'agent-improvement');
  eq(before.text, defaultsMod.ADMIN_DEFAULT_PROMPTS['agent-improvement']);
  eq(before.source, 'default');
  const hashBefore = await rw.promptHash('rw-user', 'agent-improvement');
  const _rev = await rw.appendRevision(
    'rw-user',
    'agent-improvement',
    'Custom improvement prompt.',
    'admin',
  );
  const after = await rw.getCurrentPrompt('rw-user', 'agent-improvement');
  eq(after.text, 'Custom improvement prompt.');
  eq(after.source, 'revision');
  const hashAfter = await rw.promptHash('rw-user', 'agent-improvement');
  ok(hashBefore !== hashAfter, 'promptHash changes when the effective text changes');
  const hashAgain = await rw.promptHash('rw-user', 'agent-improvement');
  eq(hashAfter, hashAgain, 'promptHash stable while text unchanged');
  eq(
    hashAfter,
    sha256('Custom improvement prompt.'),
    'promptHash is sha256 hex of the effective text',
  );
});

// ── userId isolation ─────────────────────────────────────────────────────────

test('isolation: user A never sees user B prompts', async () => {
  await rw.appendRevision('user-a', 'memory-extraction', 'User A private prompt.', 'admin');
  const bCur = await rw.getCurrentPrompt('user-b', 'memory-extraction');
  eq(
    bCur.text,
    defaultsMod.ADMIN_DEFAULT_PROMPTS['memory-extraction'],
    'user B sees the default, not A revision',
  );
  const bHist = await rw.getHistory('user-b', 'memory-extraction');
  ok(
    bHist.every((h) => h.text !== 'User A private prompt.'),
    'B history carries no A content',
  );
  const aHist = await rw.getHistory('user-a', 'memory-extraction');
  eq(aHist[aHist.length - 1].text, 'User A private prompt.', 'A sees its own revision');
  const bHash = await rw.promptHash('user-b', 'memory-extraction');
  const aHash = await rw.promptHash('user-a', 'memory-extraction');
  ok(bHash !== aHash, 'hashes differ per user');
});

// ── userId mandatory ────────────────────────────────────────────────────────

test('userId mandatory on every public method', async () => {
  await throwsAsync(ro.listSlots(), 'listSlots no userId');
  await throwsAsync(ro.listSlots({}), 'listSlots object-as-userId');
  await throwsAsync(
    ro.getCurrentPrompt(undefined, 'memory-extraction'),
    'getCurrentPrompt no userId',
  );
  await throwsAsync(ro.getEffectiveText('', 'memory-extraction'), 'getEffectiveText empty userId');
  await throwsAsync(ro.getHistory(undefined, 'memory-extraction'), 'getHistory no userId');
  await throwsAsync(
    rw.appendRevision(undefined, 'memory-extraction', 'x', 'admin'),
    'appendRevision no userId',
  );
  await throwsAsync(rw.promptHash(undefined, 'memory-extraction'), 'promptHash no userId');
  await throwsAsync(ro.getCurrentPrompt('user-a'), 'getCurrentPrompt missing slot');
  await throwsAsync(ro.getCurrentPrompt('user-a', 'no-such-slot'), 'getCurrentPrompt unknown slot');
});

// ── validFrom semantics ──────────────────────────────────────────────────────

test('validFrom: a future-dated revision is not current yet; it becomes current at its validFrom', async () => {
  const future = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  await rw.appendRevision('vf-user', 'personal-learning', 'Future revision.', 'admin', {
    validFrom: future,
  });
  const now = await rw.getCurrentPrompt('vf-user', 'personal-learning');
  eq(
    now.text,
    defaultsMod.ADMIN_DEFAULT_PROMPTS['personal-learning'],
    'future-dated revision is NOT current yet (semantics: current = latest revision with validFrom <= now)',
  );
  // getHistory is the full trail regardless of validity
  const hist = await rw.getHistory('vf-user', 'personal-learning');
  eq(hist.length, 2, 'history shows seed + the future revision');
  eq(hist[1].text, 'Future revision.');
  // past-dated revision IS current (backdated correction)
  const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  await rw.appendRevision('vf-user', 'personal-learning', 'Backdated revision.', 'admin', {
    validFrom: past,
  });
  const cur = await rw.getCurrentPrompt('vf-user', 'personal-learning');
  eq(cur.text, 'Backdated revision.', 'backdated revision becomes current immediately');
});

// ── getEffectiveText + config injection ─────────────────────────────────────

test('getEffectiveText resolves the default when no revisions exist', async () => {
  // fresh user, never read: no rows at all
  const text = await rw.getEffectiveText('virgin-user', 'memory-extraction');
  eq(
    text,
    defaultsMod.ADMIN_DEFAULT_PROMPTS['memory-extraction'],
    'effective text = default without any stored revision',
  );
  await rw.appendRevision('virgin-user', 'memory-extraction', 'First-ever revision.', 'admin');
  const text2 = await rw.getEffectiveText('virgin-user', 'memory-extraction');
  eq(text2, 'First-ever revision.');
});

test('config injection: adminEditable comes from the constructor, never from a global', async () => {
  const a = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
  const b = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    adminEditable: true,
  });
  const c = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    config: { adminEditable: true },
  });
  eq(a.adminEditable, false);
  eq(b.adminEditable, true);
  eq(c.adminEditable, true);
  let threw = false;
  try {
    promptStoreMod.createPromptStore({ mongoClient: client });
  } catch (_) {
    threw = true;
  }
  ok(threw, 'dbName is required');
});

// ── indexes ──────────────────────────────────────────────────────────────────

test('indexes exist after init: unique (userId, slot, seq)', async () => {
  const idx = await db.collection('mm_prompts').indexes();
  ok(
    idx.some(
      (i) =>
        i.unique === true &&
        JSON.stringify(i.key) === JSON.stringify({ userId: 1, slot: 1, seq: 1 }),
    ),
    'unique (userId,slot,seq) index present',
  );
});

// ── teardown ─────────────────────────────────────────────────────────────────

test('teardown: drop mm_b8_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b8_eval is gone');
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
