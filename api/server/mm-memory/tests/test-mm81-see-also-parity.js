#!/usr/bin/env node
'use strict';
// test-mm81-see-also-parity.js — MM-81: the rebuild path and the
// resolve/republish path must produce IDENTICAL see_also projections for the
// same ledger state.
//
// Defect: product-b/rebuild.js merged see_also with a plain
// [...explicit, ...links] (no dedupe on (type,to), no explicit-related
// retention, no sort), while its comment claimed parity with republishPage
// (product-b/mcp-tools.js). The parity comment was false; rebuild-produced
// projections drifted from resolve-produced ones.
//
// This test seeds ONE state that exercises every divergence axis:
//   1. a derived edge (kind:link) that ALSO sits on the page as a stale
//      related entry with a different `why` (dedupe must keep one entry);
//   2. an explicit related entry to a page with no ledger edge (republish
//      keeps it via explicitRel; the old rebuild dropped it);
//   3. an explicit non-related entry (supersedes) that both paths keep;
//   4. ordering: the merged list must be sorted (type, to), not
//      insertion-order.
// Then it runs BOTH paths over the same state and deep-compares.
//
// DATA SAFETY (binding): isolated db mm_b81_eval only. Dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm81-see-also-parity.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const { createRebuild } = require(path.join(PRODUCT_B_DIR, 'rebuild.js'));

const DB_NAME = 'mm_b81_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b81_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b81-synthetic-user';

// ── fixtures (synthetic; contract v1 shapes) ────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      conv: 'conv-b81-0001',
      date: '2026-12-18',
      entity: {
        name: 'Alpha Team',
        type: 'project',
        slug: 'alpha-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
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
      userId: USER,
      scope: 'collaboration',
      status: 'active',
      facts: [
        { text: 'Synthetic lesson about planning cadence.', provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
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

// ── lifecycle: connect, guard, drop, seed ───────────────────────────────────

let client,
  s,
  dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b81_eval', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();

  // One lesson row so republishPage has something to project.
  await s.appendRow(USER, lessonRow({ id: 'b81a00000001' }));

  // The ledger edge alpha-team <-> beta-project (undirected, both sides).
  await s.appendRow(USER, {
    id: 'b81a00000002',
    kind: 'link',
    a: 'alpha-team',
    b: 'beta-project',
    an: 'Alpha Team',
    bn: 'Beta Project',
    why: 'token-overlap: planning',
    date: '2026-12-18',
  });
  // A cooccur edge alpha-team <-> zeta-team (second derived entry, so the
  // sort axis is exercised; 'z' keeps the alias union's survivor at
  // 'alpha-team' — aliasMap keeps the lexicographically smaller slug).
  await s.appendRow(USER, {
    id: 'b81a00000005',
    kind: 'cooccur',
    a: 'alpha-team',
    b: 'zeta-team',
    conv: 'conv-b81-0004',
    n: 2,
    date: '2026-12-18',
  });
  // beta-project carries its own page (the rebuild republishes EVERY page of
  // the user; without this seed the alias-merge pass folds it away and the
  // republish path never sees it).
  await s.upsertPage(
    USER,
    page({
      slug: 'beta-project',
      name: 'Beta Project',
      facts: [
        { text: 'Synthetic lesson about planning cadence.', provenance: { type: 'inferred' } },
      ],
      front_matter: { title: 'Beta Project', scope: 'collaboration', links: [] },
    }),
  );

  // The page state that exercises every divergence axis:
  //  - stale related entry to the SAME derived edge, different why (dedupe);
  //  - explicit related entry with no ledger edge (explicitRel keeps it);
  //  - explicit non-related entry (supersedes).
  await s.upsertPage(
    USER,
    page({
      see_also: [
        { type: 'related', to: 'beta-project', why: 'stale hand-written why' },
        { type: 'related', to: 'gamma-notes', why: 'explicit wiki entry, no ledger edge' },
        { type: 'supersedes', to: 'old-alpha', why: 'merged from old-alpha' },
      ],
      front_matter: {
        title: 'Alpha Team',
        scope: 'collaboration',
        links: [
          { type: 'related', to: 'beta-project' },
          { type: 'related', to: 'gamma-notes' },
          { type: 'supersedes', to: 'old-alpha' },
        ],
      },
    }),
  );
});

test('both paths produce byte-identical see_also for the same ledger state', async () => {
  // ── Path A: resolve-driven republish (republishPage inside createMcpTools).
  // Two assumption rows with the same statement promote the two-source rule
  // and republish alpha-team (test-link-layer.js pattern).
  await s.appendRow(
    USER,
    lessonRow({
      id: 'b81a00000003',
      conv: 'conv-b81-0002',
      lifecycle: 'assumption',
      lesson: 'Synthetic promotion trigger fact for parity.',
    }),
  );
  await s.appendRow(
    USER,
    lessonRow({
      id: 'b81a00000004',
      conv: 'conv-b81-0003',
      lifecycle: 'assumption',
      lesson: 'Synthetic promotion trigger fact for parity.',
    }),
  );
  const tools = mcpTools.createMcpTools({ store: s });
  const res = await tools.resolve_assumption({
    userId: USER,
    id: 'b81a00000003',
    decision: 'confirm',
  });
  ok(res.outcome.promoted === true, 'republish happened via resolve_assumption');
  const afterRepublish = await s.getPage(USER, { slug: 'alpha-team' });

  // ── Path B: the rebuild path over the SAME ledger state. Both graph passes
  // disabled so run() only does the republish loop (no new rows, no folding).
  const runner = createRebuild({
    store: s,
    modelLayer: null,
    ingestAdapter: {
      readConversations: async () => [],
      advancePointers: async () => {},
      listUserIds: () => [USER],
    },
    promptStore: { promptHash: async () => 'h' },
    ingestLoop: { proposalToRow: () => null },
    // linkGrowth/aliasMerge ON: the republish loop is gated on one of the
    // two passes being enabled (existing gating, locked by test-rebuild.js;
    // changing it is out of MM-81 scope). Both passes are idempotent over
    // this state (test-rebuild.js idempotency test), so the ledger stays as
    // seeded and the comparison remains same-state.
    passes: { linkGrowth: true, aliasMerge: true },
  });
  const out = await runner.run({ userId: USER });
  ok(out.republished, 'rebuild republish summary present');
  ok(out.republished && out.republished.ok >= 1, 'rebuild republish loop ran');
  assert.deepStrictEqual(out.republished.failed, [], 'no republish failures');
  const afterRebuild = await s.getPage(USER, { slug: 'alpha-team' });

  // ── The parity assertion.
  const a = afterRepublish.see_also;
  const b = afterRebuild.see_also;
  console.log('republish see_also : ' + JSON.stringify(a));
  console.log('rebuild   see_also : ' + JSON.stringify(b));
  assert.deepStrictEqual(b, a, 'rebuild see_also must equal the republish projection');

  // The seed must actually exercise the axes (otherwise the test proves
  // nothing): dedupe left ONE beta-project entry, the stale explicit
  // related entry WITHOUT a ledger row was PURGED (MM-115: the reference
  // REPLACED seeAlso from the ledger, "derived, not accumulated"),
  // supersedes survived, and the list is sorted by (type, to).
  const keys = b.map((e) => `${e.type}:${e.to}`);
  assert.strictEqual(
    keys.filter((k) => k.endsWith(':beta-project')).length,
    1,
    `derived edge appears exactly once: ${JSON.stringify(keys)}`,
  );
  ok(
    !keys.includes('related:gamma-notes'),
    `MM-115: explicit related entry with no ledger row must be purged, got ${JSON.stringify(keys)}`,
  );
  ok(keys.includes('supersedes:old-alpha'), 'explicit non-related entry kept');
  const sorted = keys.slice().sort((x, y) => x.localeCompare(y));
  assert.deepStrictEqual(keys, sorted, 'merged list sorted by (type, to)');
  // Collision semantics (republishPage's, now shared): on a (type,to)
  // collision the EXPLICIT entry wins - the whitelisted explicit copy
  // survives, the derived `why` does not clobber it. Both paths agree on
  // this. (MM-115: the whitelist only admits explicit entries the ledger
  // backs; beta-project IS ledger-backed, so this axis still applies.)
  const beta = b.find((e) => e.to === 'beta-project');
  assert.strictEqual(
    beta.why,
    'stale hand-written why',
    'explicit entry wins the (type,to) collision',
  );
});

test('teardown: drop mm_b81_eval, print db list AFTER, assert unchanged', async () => {
  // Drop twice: a pass run inside a test can (re)create the db after the
  // first drop; the comparison below must see the pre-test state.
  await client.db(DB_NAME).dropDatabase();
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
