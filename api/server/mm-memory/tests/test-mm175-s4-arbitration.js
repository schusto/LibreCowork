#!/usr/bin/env node
'use strict';
// test-mm175-s4-arbitration.js — MM-175 S4/M-R3 (owner expansion): merge
// arbitration ORDER, origin ATTRIBUTION, capture/flush discipline, and the
// alias-merge ATTESTATION GUARD.
//
// NAMED COUNTER-PROOF ASSERTIONS (each names the mechanism it disables):
//   ORDER-ENTITY-FIRST: swap the pass order in merge-arbitration.js -> fails
//     (the recorded invocation log shows alias before entity).
//   RECORDER-MIRROR-FRESH-STATE: break createCapturingStore.listRows mirroring
//     -> fails (pass 2 does not see pass 1's recorded appends).
//   ATTRIBUTION-MARKERS: garble proposerOf()'s regexes -> 'unknown-this-run'
//     appears where 'entity'/'alias' is required.
//   APPLY-FLUSHES-ONCE / DRYRUN-ZERO-WRITES: make dryRun flush (or apply skip
//     flushing) -> the named count assertions fail. The decision phase also
//     asserts the LIVE store is never touched mid-decision (its appendRow
//     throws on purpose).
//   ATTESTED-GUARD-SKIP: remove the attestedBySlug guard added to
//     alias-merge.js -> the heuristic merges the attested-side pair
//     (skippedAttested disappears) and THIS TEST FAILS RED. CONTROL within the
//     same test proves specificity: the identical unattested pair DOES merge.
//
// DATA SAFETY: isolated db mm_mm175_s4_eval ONLY (guard asserted); synthetic
// data; teardown drops the db and asserts the database list deep-equals the
// pre-test list (mm144 pattern). Orchestration tests inject fake runners via
// entityDeps/aliasDeps + the module's documented test seam
// (__lastRecorderForTests); the guard test uses the REAL alias-merge module
// against the real isolated store.
//
// Usage: CI=1 MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm175-s4-arbitration.js

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..', 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const arb = require(path.join(PRODUCT_B_DIR, 'merge-arbitration.js'));

const DB_NAME = 'mm_mm175_s4_eval';
assert(/^mm_mm175_s4_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
process.env.MM_HOST_DB_NAME = DB_NAME;

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'f0175a00000000aa';

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function poisonedLiveStore() {
  return {
    listRows: async () => [],
    listPages: async () => [],
    appendRow: async () => {
      throw new Error('live store must NOT be touched during the decision phase');
    },
  };
}

let client, db, store, dbsBefore;

test('setup: seed isolated db mm_mm175_s4_eval', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await db.dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
});

test('ORDER-ENTITY-FIRST + RECORDER-MIRROR-FRESH-STATE + ATTRIBUTION-MARKERS + DRYRUN-ZERO-WRITES', async () => {
  const log = [];
  const res = await arb.runArbitratedMerge({
    userId: USER_A,
    store: poisonedLiveStore(),
    entityDeps: {
      runner: {
        runPass: async () => {
          log.push('entity');
          const rec = arb.__lastRecorderForTests;
          ok(rec, 'recorder seam present for the entity pass');
          await rec.appendRow(USER_A, {
            id: 'entrow0000000001',
            kind: 'alias',
            date: '2026-12-26',
            old: 'zeta-page',
            new: 'alpha-page',
            why: 'auto-merge: duplicate collaboration page (identity >= 0.9, lesson >= 0.7); survivor by sources/age: alpha-page',
          });
          // Replay of the SAME row (idempotence mirror of store dedupe):
          const again = await rec.appendRow(USER_A, { id: 'entrow0000000001', kind: 'alias' });
          ok(again && again.old === 'zeta-page', 'recorder dedupes replays like the real store');
          return {
            mode: 'keyword',
            merged: [
              { survivor: 'alpha-page', absorbed: 'zeta-page', sources: 3, survivorAligned: true },
            ],
            errors: [],
          };
        },
      },
    },
    aliasDeps: {
      runner: {
        runPass: async () => {
          log.push('alias');
          const rec = arb.__lastRecorderForTests;
          const rows = await rec.listRows(USER_A, {});
          const saw = rows.some((r) => r.id === 'entrow0000000001');
          if (saw) {
            await rec.appendRow(USER_A, {
              id: 'aliasrow000000002',
              kind: 'alias',
              date: '2026-12-26',
              old: 'delta-x',
              new: 'bravo-y',
              why: 'auto-merge: same subject "shared subject here", low source counts',
            });
          }
          return { proposed: saw ? 1 : 0, merged: saw ? 1 : 0, skipped: 0, slugs: [], errors: [] };
        },
      },
    },
    dryRun: true,
  });
  assert.deepStrictEqual(
    log,
    ['entity', 'alias'],
    'ORDER-ENTITY-FIRST: passes ran entity THEN alias',
  );
  ok(
    res.alias.proposed === 1,
    'RECORDER-MIRROR-FRESH-STATE: pass 2 saw pass 1\u0027s recorded row through the listRows mirror',
  );
  const props = res.pairs.map((p) => p.proposer);
  assert.deepStrictEqual(
    props,
    ['entity', 'alias'],
    'ATTRIBUTION-MARKERS: origins read from each row\u0027s own why-text',
  );
  ok(res.flushed.length === 0, 'DRYRUN-ZERO-WRITES: nothing flushed');
  ok(
    res.pairs[0].pair === 'alpha-page|zeta-page',
    'pair keys canonicalized regardless of direction',
  );
});

test('APPLY-FLUSHES-ONCE: recorded ids reach the live store exactly once, ruled order preserved', async () => {
  const live = [];
  const liveStore = {
    listRows: async () => [],
    listPages: async () => [],
    appendRow: async (uid, row) => {
      live.push(row.id);
      return row;
    },
  };
  const res = await arb.runArbitratedMerge({
    userId: USER_A,
    store: liveStore,
    entityDeps: {
      runner: {
        runPass: async () => {
          const rec = arb.__lastRecorderForTests;
          await rec.appendRow(USER_A, {
            id: 'entrow0000000001',
            kind: 'alias',
            date: '2026-12-26',
            old: 'zeta-page',
            new: 'alpha-page',
            why: 'duplicate collaboration page marker',
          });
          return { mode: 'keyword', merged: [{}], errors: [] };
        },
      },
    },
    aliasDeps: {
      runner: {
        runPass: async () => ({ proposed: 0, merged: 0, skipped: 0, slugs: [], errors: [] }),
      },
    },
    dryRun: false,
  });
  assert.deepStrictEqual(
    res.flushed,
    ['entrow0000000001'],
    'APPLY-FLUSHES-ONCE: recorder content returned as flushed',
  );
  assert.deepStrictEqual(
    live,
    ['entrow0000000001'],
    'APPLY-FLUSHES-ONCE: live store received exactly the recorded rows, once',
  );
});

// ── REAL modules, real isolated store: the attestation guard ────────────────
function lessonRow(id, conv, slug, name, subject, lesson, extra) {
  return Object.assign(
    {
      id,
      conv,
      date: '2026-12-26',
      entity: { name, type: 'fact', slug, scope: 'collaboration', subject },
      lesson,
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
      userId: USER_A,
    },
    extra || {},
  );
}

test('ATTESTED-GUARD-SKIP: an attested side never rides a subject-coincidence merge; the unattested control twin does', async () => {
  const { createAliasMerge } = require(path.join(PRODUCT_B_DIR, 'alias-merge.js'));
  const am = createAliasMerge({ store });
  // Pair 1 (guarded): same normalized subject (case differs only), distinct
  // slugs, one side ATTESTED.
  await store.appendRow(
    USER_A,
    lessonRow(
      'ae175a0000000001',
      'c1',
      'guard-alpha',
      'Guard Alpha',
      'keep backups before upgrades',
      'Always snapshot the database before a schema upgrade.',
    ),
  );
  await store.appendRow(
    USER_A,
    lessonRow(
      'ae175a0000000002',
      'c2',
      'guard-beta',
      'Guard Beta',
      'Keep Backups Before Upgrades',
      'Take a full backup before upgrading the schema.',
      { attested: true },
    ),
  );
  // Pair 2 (control): identical shape, NOTHING attested.
  await store.appendRow(
    USER_A,
    lessonRow(
      'ae175a0000000003',
      'c3',
      'free-alpha',
      'Free Alpha',
      'log decisions in writing',
      'Write down architectural decisions before implementing them.',
    ),
  );
  await store.appendRow(
    USER_A,
    lessonRow(
      'ae175a0000000004',
      'c4',
      'free-beta',
      'Free Beta',
      'Log Decisions In Writing',
      'Record architecture decisions in writing before coding.',
    ),
  );
  const republish = require(path.join(PRODUCT_B_DIR, 'republish.js'));
  for (const slug of ['guard-alpha', 'guard-beta', 'free-alpha', 'free-beta']) {
    await republish.republishPage(store, USER_A, slug);
  }
  const r = await am.runPass({ userId: USER_A });
  ok(!r.errors.length, 'no errors: ' + JSON.stringify(r.errors));
  const rows = await store.listRows(USER_A, {});
  const aliases = rows.filter((x) => x.kind === 'alias');
  const guardedMerged = aliases.some(
    (a) =>
      a.old === 'guard-alpha' ||
      a.new === 'guard-alpha' ||
      a.old === 'guard-beta' ||
      a.new === 'guard-beta',
  );
  ok(
    !guardedMerged,
    'ATTESTED-GUARD-SKIP: the attested-side pair produced NO alias row (got ' +
      JSON.stringify(aliases.map((a) => [a.old, a.new])) +
      ')',
  );
  ok(
    (r.skippedAttested || 0) >= 1,
    'ATTESTED-GUARD-SKIP counted visibly (skippedAttested=' + r.skippedAttested + ')',
  );
  const freePair = aliases.find((a) => a.old === 'free-beta' && a.new === 'free-alpha');
  ok(
    freePair,
    'CONTROL: the identical UNATTESTED pair DID merge, resolver direction old=lex-larger/free-beta new=canonical/free-alpha (specificity, not a blanket off-switch)',
  );
});

test('teardown: drop mm_mm175_s4_eval; db list unchanged', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  assert.deepStrictEqual(dbsAfter, dbsBefore, 'database list must be unchanged');
  await client.close();
});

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
