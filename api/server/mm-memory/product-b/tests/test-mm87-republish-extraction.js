#!/usr/bin/env node
'use strict';
// test-mm87-republish-extraction.js — MM-87 (BE-15): golden-output test for
// the republishPage extraction out of createMcpTools' closure into
// product-b/republish.js.
//
// The extraction is behavior-preserving. This test locks the projection
// against drift:
//   1. the shared module exports republishPage(store, userId, slug, embedder);
//   2. createMcpTools' exported republishPage(userId, slug) delegates to it
//      (same output for the same ledger state);
//   3. the rebuild's republish loop calls the SAME function (no hand-rolled
//      derivation left in rebuild.js — the source is checked);
//   4. the MM-115 rules are intact on the projection: derived-edge whitelist
//      (explicit related/cooccur entries without a ledger row are PURGED),
//      component edges (related/supersedes) survive, the merged list is
//      sorted by (type, to), and the cooccur cap MAX_SEE_ALSO=5 holds;
//   5. golden output: the full page projection for a fixture ledger matches
//      the pre-extraction capture byte-for-byte (timestamps normalized).
//
// DATA SAFETY (binding): isolated db mm_b87_golden only. Dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm87-republish-extraction.js
// Exit: 0 = all pass, 1 = at least one failure.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const republishMod = require(path.join(PRODUCT_B_DIR, 'republish.js'));
const { createRebuild } = require(path.join(PRODUCT_B_DIR, 'rebuild.js'));

const DB_NAME = 'mm_b87_golden'; // isolated test db, never anything else
const DB_GUARD = /^mm_b87_golden/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b87-synthetic-user';

// ── fixtures (synthetic; contract v1 shapes) ────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      conv: 'conv-b87-0001',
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

// ── lifecycle ───────────────────────────────────────────────────────────────

let client,
  s,
  dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b87_golden', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
});

test('1: the shared module exports republishPage with the MM-87 signature', async () => {
  assert.strictEqual(typeof republishMod.republishPage, 'function', 'republishPage exported');
  assert.strictEqual(
    republishMod.republishPage.length,
    4,
    'republishPage(store, userId, slug, embedder)',
  );
  // The surgical siblings are unchanged (MM-110/114 surface intact).
  assert.strictEqual(typeof republishMod.republishPageSeeAlso, 'function');
  assert.strictEqual(typeof republishMod.republishAllPages, 'function');
  assert.strictEqual(typeof republishMod.projectSeeAlso, 'function');
});

test('2: rebuild.js calls the shared function; no hand-rolled derivation left', async () => {
  const src = fs.readFileSync(path.join(PRODUCT_B_DIR, 'rebuild.js'), 'utf8');
  ok(
    src.includes("require('./republish.js')"),
    'rebuild.js must require the shared republish module',
  );
  ok(
    !src.includes("require('../core/see-also.js')"),
    'rebuild.js hand-rolled derivation (direct core/see-also require) must be gone',
  );
  ok(
    !src.includes('republishPage lives inside createMcpTools'),
    'the false parity comment must be gone',
  );
});

test('3: seed the fixture ledger and divergence-axis page state', async () => {
  await s.appendRow(USER, lessonRow({ id: 'b87a00000001' }));
  await s.appendRow(USER, {
    id: 'b87a00000002',
    kind: 'link',
    a: 'alpha-team',
    b: 'beta-project',
    an: 'Alpha Team',
    bn: 'Beta Project',
    why: 'token-overlap: planning',
    date: '2026-12-18',
  });
  await s.appendRow(USER, {
    id: 'b87a00000005',
    kind: 'cooccur',
    a: 'alpha-team',
    b: 'zeta-team',
    conv: 'conv-b87-0004',
    n: 2,
    date: '2026-12-18',
  });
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

test('4: MM-115 rules intact on the shared projection (whitelist, components, sort)', async () => {
  const allRows = await s.listRows(USER, {});
  const existing = await s.getPage(USER, { slug: 'alpha-team' });
  const links = republishMod.projectSeeAlso(existing, 'alpha-team', allRows);
  const keys = links.map((e) => `${e.type}:${e.to}`);
  // derived-edge whitelist: the explicit related entry with no ledger row is
  // PURGED (the reference REPLACED seeAlso, "derived, not accumulated").
  ok(
    !keys.includes('related:gamma-notes'),
    `MM-115 whitelist: unbacked explicit related entry purged, got ${JSON.stringify(keys)}`,
  );
  // component edges survive: the ledger-backed related entry and the explicit
  // supersedes entry.
  ok(keys.includes('supersedes:old-alpha'), 'supersedes component edge kept');
  ok(
    keys.some((k) => k.endsWith(':beta-project')),
    `ledger-backed related edge kept: ${JSON.stringify(keys)}`,
  );
  // cooccur cap: MAX_SEE_ALSO = 5 cooccur entries maximum.
  const cooccurCount = links.filter((e) => e.type === 'cooccur').length;
  ok(cooccurCount <= 5, `cooccur cap MAX_SEE_ALSO=5 holds, got ${cooccurCount}`);
  // sorted by (type, to).
  const sorted = keys.slice().sort((x, y) => x.localeCompare(y));
  assert.deepStrictEqual(keys, sorted, 'merged list sorted by (type, to)');
});

test('5: golden output — full projection matches the pre-extraction capture', async () => {
  // Two assumption rows with the same statement promote the two-source rule
  // and republish alpha-team (the resolve-driven path, test-link-layer pattern).
  await s.appendRow(
    USER,
    lessonRow({
      id: 'b87a00000003',
      conv: 'conv-b87-0002',
      lifecycle: 'assumption',
      lesson: 'Synthetic promotion trigger fact for golden capture.',
    }),
  );
  await s.appendRow(
    USER,
    lessonRow({
      id: 'b87a00000004',
      conv: 'conv-b87-0003',
      lifecycle: 'assumption',
      lesson: 'Synthetic promotion trigger fact for golden capture.',
    }),
  );
  const tools = mcpTools.createMcpTools({ store: s });
  const res = await tools.resolve_assumption({
    userId: USER,
    id: 'b87a00000003',
    decision: 'confirm',
  });
  ok(res.outcome.promoted === true, 'republish happened via resolve_assumption');

  // Direct call through the exported surface (mcp-server.js uses this shape).
  const direct = await tools.republishPage(USER, 'alpha-team');
  ok(direct && direct.slug === 'alpha-team', 'exported republishPage returned a page');

  // The shared module called directly must produce the same projection.
  const shared = await republishMod.republishPage(s, USER, 'alpha-team', null);
  const stripTs = (p) => {
    const c = JSON.parse(JSON.stringify(p));
    const stamp = (v) => (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(String(v)) ? '<TS>' : v);
    if (c.updated) c.updated = stamp(c.updated);
    if (c.front_matter && c.front_matter.updated)
      c.front_matter.updated = stamp(c.front_matter.updated);
    return c;
  };
  assert.deepStrictEqual(
    stripTs(shared),
    stripTs(direct),
    'shared republishPage and the mcp-tools delegate produce the same projection',
  );

  // The golden capture taken from the PRE-EXTRACTION code (golden-before.json,
  // committed alongside this test). afterRepublish is the resolve-driven
  // projection; afterBeta the untouched sibling page.
  const goldenPath = path.join(MM_DIR, 'tests', 'fixtures', 'mm87-golden-before.json');
  ok(fs.existsSync(goldenPath), `golden fixture exists: ${goldenPath}`);
  const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
  const afterRepublish = await s.getPage(USER, { slug: 'alpha-team' });
  const afterBeta = await s.getPage(USER, { slug: 'beta-project' });
  assert.deepStrictEqual(
    stripTs(afterRepublish),
    golden.afterRepublish,
    'golden: alpha-team projection',
  );
  assert.deepStrictEqual(stripTs(afterBeta), golden.afterBeta, 'golden: beta-project projection');
});

test('6: the rebuild republish loop calls the same projection (parity holds)', async () => {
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
    passes: { linkGrowth: true, aliasMerge: true },
  });
  const out = await runner.run({ userId: USER });
  ok(out.republished && out.republished.ok >= 1, 'rebuild republish loop ran');
  assert.deepStrictEqual(out.republished.failed, [], 'no republish failures');
  const afterRebuild = await s.getPage(USER, { slug: 'alpha-team' });
  const stripTs = (p) => {
    const c = JSON.parse(JSON.stringify(p));
    const stamp = (v) => (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(String(v)) ? '<TS>' : v);
    if (c.updated) c.updated = stamp(c.updated);
    if (c.front_matter && c.front_matter.updated)
      c.front_matter.updated = stamp(c.front_matter.updated);
    return c;
  };
  const goldenPath = path.join(MM_DIR, 'tests', 'fixtures', 'mm87-golden-before.json');
  const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
  // The rebuild now runs the FULL projection: see_also must still equal the
  // resolve-driven golden projection (the parity the MM-81 test locked, now
  // by construction: one implementation).
  assert.deepStrictEqual(
    stripTs(afterRebuild).see_also,
    golden.afterRepublish.see_also,
    'rebuild see_also equals the golden resolve-driven projection',
  );
});

test('teardown: drop mm_b87_golden, print db list AFTER, assert unchanged', async () => {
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
