#!/usr/bin/env node
'use strict';
// test-cow90-isolation.js — COW-90 acceptance test: two-user isolation for the
// MM module search that replaced the harnessSupervisor's legacy Qdrant legs.
//
// THE ACCEPTANCE GATE (Erik's ruling): a REAL two-user isolation test. Two
// users are seeded; the fake vector leg returns ALL six slugs regardless of
// query (worst case: the vector leg is cross-user). We assert that user A's
// search_work_graph result contains ONLY user A's slugs and vice versa. This
// exercises both enforcement layers at once:
//   - the documents-map filtering in mcp-tools.js searchWorkGraph (a returned
//     slug with no document for THIS user is filtered out of the vector leg),
//   - the filters.userId enforcement (mcp-tools.js stamps filters.userId from
//     the parameter; the store's listRows/listPages are userId-scoped).
//
// SECOND: COW-90 freshness pass-through regression. The ledger row carries
// valid_from/invalid_at (ledger-row.schema.json), the page projection carries
// updated/valid_from/invalid_at (page-projection.schema.json). rowToDoc +
// the page-refinement loop must pass them through and core/search.js
// projectHit must emit them on the SearchHit, validating against the ajv
// contract (search-hit.schema.json).
//
// THIRD (renderer, light): formatSearchHit/mmFreshnessBits are NOT exported
// from utils/harnessSupervisor.js (only mmFreshnessBits/formatSearchHit are
// module-private; module.exports does not carry them). Per the acceptance
// ruling we do NOT export internals for tests. Instead we assert at the data
// level that every field the renderer reads is present on the seeded hit
// (name, scope, summary, updated/valid_from, attested, invalid_at) and that
// they carry renderer-compatible shapes (attested boolean, rfc3339 stamps,
// scope 'person' so mmFreshnessBits' AGED branch would fire). The AGED
// rendering itself is covered by those fields being present plus the
// supervisor jest specs passing (api: npx cross-env NODE_ENV=test jest
// harnessSupervisor).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_cow90_isolation, guarded by DB_GUARD below (asserted before any drop).
// The db is dropped in the teardown test and the database list is printed
// before/after to prove the live Mongo is untouched. NEVER mm_memory_test,
// never the LibreChat db. Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-cow90-isolation.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

const DB_NAME = 'mm_cow90_isolation'; // isolated test db, never anything else
const DB_GUARD = /^mm_cow90_isolation/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── ajv (same probe order as test-mcp-tools.js / core/tests/test-search.js) ─
const fs = require('fs');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCHEMA_DIR = path.join(__dirname, '..', '..', 'contract', 'v1', 'schemas');

function findAjv() {
  const candidates = [];
  if (process.env.MM_AJV_PATH) candidates.push(process.env.MM_AJV_PATH);
  try {
    candidates.push(path.dirname(require.resolve('ajv')));
  } catch (_) {
    /* candidate failed to load; keep scanning */
  }
  for (const t of [
    'mcp/kaneo/node_modules/ajv',
    'mcp/web-recipe/node_modules/ajv',
    'mcp/desktop-commander/node_modules/ajv',
    // Fork-tree fallback: the fork's own node_modules carries ajv at the repo
    // root (LibreCowork/node_modules/ajv). REPO_ROOT here is api/server.
    '../../node_modules/ajv',
  ])
    candidates.push(path.join(REPO_ROOT, t));
  for (const c of candidates) {
    try {
      const AjvCtor = require(c);
      return new (AjvCtor.default || AjvCtor)({ strict: false, allErrors: true });
    } catch (_) {
      /* candidate failed to load; keep scanning */
    }
  }
  return null;
}

const ajv = findAjv();
function compileAjv(schemaFile, key) {
  const schema = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, schemaFile), 'utf8'));
  const { $schema: _schema, ...rest } = schema;
  ajv.addSchema(rest, key);
  return ajv.getSchema(key);
}
const validateHit = ajv
  ? compileAjv('search-hit.schema.json', 'mm-contract/v1/search-hit.schema.json')
  : null;

function assertValidHit(hit, label) {
  if (!validateHit) return; // no ajv available: structural bar only
  const okv = validateHit(hit);
  assert(okv, `SearchHit not valid (${label}): ${JSON.stringify(validateHit.errors)}`);
}

// ── fixtures (synthetic, contract-shaped) ───────────────────────────────────

const USER_A = 'user-a-cow90';
const USER_B = 'user-b-cow90';
const A_SLUGS = ['alpha-page', 'beta-row', 'gamma-note'];
const B_SLUGS = ['delta-page', 'eps-row', 'zeta-note'];
const ALL_SIX = [...A_SLUGS, ...B_SLUGS];
// User A also owns a freshness fixture slug (seeded in the same isolated db);
// it is legitimately A's, so the isolation whitelist must include it.
const A_EXTRA_SLUGS = ['fresh-row'];
const A_OWNED = [...A_SLUGS, ...A_EXTRA_SLUGS];

function lessonRow(over) {
  return Object.assign(
    {
      conv: 'conv-2026-0001',
      date: '2026-12-01',
      entity: {
        name: 'example-method',
        type: 'task-type',
        slug: 'example-method',
        scope: 'collaboration',
        keywords: ['widget'],
      },
      lesson: 'Example lesson text for synthetic testing.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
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

// ── tiny test harness (same shape as the other product-b tests) ─────────────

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

// ── lifecycle: connect, guard, drop, seed ───────────────────────────────────

let client, db, s, tools;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  ok(DB_GUARD.test(DB_NAME), 'guard re-checked before dropDatabase');
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  // Fake vector engine: WORST CASE — returns all six slugs for ANY query.
  // Cross-user leakage must be blocked by the documents-map filter.
  tools = mcpTools.createMcpTools({
    store: s,
    vectorSearch: async () => ALL_SIX.map((id) => ({ id, score: 0.9 })),
  });

  // User A: page 'alpha-page', row 'beta-row', page 'gamma-note'.
  await s.upsertPage(
    USER_A,
    page({
      slug: 'alpha-page',
      name: 'Alpha Page',
      facts: [{ text: 'Alpha lesson about widget assembly.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Alpha Page', scope: 'collaboration', links: [] },
    }),
  );
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaa000001',
      lesson: 'Beta row lesson about widget calibration.',
      entity: {
        name: 'beta-row',
        type: 'task-type',
        slug: 'beta-row',
        scope: 'collaboration',
        keywords: ['widget'],
      },
    }),
  );
  await s.upsertPage(
    USER_A,
    page({
      slug: 'gamma-note',
      name: 'Gamma Note',
      facts: [{ text: 'Gamma note about widget shipping.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Gamma Note', scope: 'collaboration', links: [] },
    }),
  );

  // User B: page 'delta-page', row 'eps-row', page 'zeta-note'.
  await s.upsertPage(
    USER_B,
    page({
      slug: 'delta-page',
      name: 'Delta Page',
      facts: [{ text: 'Delta lesson about widget secrecy.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Delta Page', scope: 'collaboration', links: [] },
    }),
  );
  await s.appendRow(
    USER_B,
    lessonRow({
      id: 'bbbbbb000001',
      lesson: 'Eps row lesson about widget secrecy.',
      entity: {
        name: 'eps-row',
        type: 'task-type',
        slug: 'eps-row',
        scope: 'collaboration',
        keywords: ['widget'],
      },
    }),
  );
  await s.upsertPage(
    USER_B,
    page({
      slug: 'zeta-note',
      name: 'Zeta Note',
      facts: [{ text: 'Zeta note about widget secrecy.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Zeta Note', scope: 'collaboration', links: [] },
    }),
  );

  // Freshness fixtures for user A (COW-90 pass-through):
  // a page carrying updated + valid_from, both > 60 days old, scope 'person'
  // (the renderer's AGED branch requires factScope person|context).
  await s.upsertPage(
    USER_A,
    page({
      slug: 'alpha-page',
      name: 'Alpha Page',
      scope: 'person',
      attested: true,
      updated: '2026-01-15T08:00:00Z',
      valid_from: '2026-01-15T08:00:00Z',
      facts: [{ text: 'Alpha lesson about widget assembly.', provenance: { type: 'inferred' } }],
      front_matter: { title: 'Alpha Page', scope: 'person', links: [] },
    }),
  );
  // A row carrying valid_from + invalid_at (row-level freshness marks).
  await s.appendRow(
    USER_A,
    lessonRow({
      id: 'aaaaaa000002',
      lesson: 'Fresh row lesson with validity marks.',
      valid_from: '2026-01-15T00:00:00Z',
      invalid_at: '2026-06-01T00:00:00Z',
      entity: {
        name: 'fresh-row',
        type: 'task-type',
        slug: 'fresh-row',
        scope: 'person',
        keywords: ['widget'],
      },
    }),
  );
  console.log('Seeded: 3 slugs per user + freshness fixtures for user A.');
});

// ── 1. two-user isolation (THE acceptance gate) ─────────────────────────────

test('isolation: user A gets ONLY user A slugs, even with a cross-user vector leg', async () => {
  const res = await tools.search_work_graph({ query: 'widget', userId: USER_A, limit: 10 });
  const slugs = res.hits.map((h) => h.slug);
  ok(slugs.length > 0, 'user A got hits at all');
  for (const b of B_SLUGS) {
    ok(!slugs.includes(b), `user B slug leaked into A's result: ${b}`);
  }
  for (const h of res.hits) {
    ok(A_OWNED.includes(h.slug), `unexpected foreign slug in A's result: ${h.slug}`);
    assertValidHit(h, `A/${h.slug}`);
  }
  ok(slugs.includes('alpha-page'), 'A page hit present');
  ok(slugs.includes('beta-row'), 'A row hit present');
  console.log(`A slugs: ${JSON.stringify(slugs)}`);
});

test('isolation: user B gets ONLY user B slugs, even with a cross-user vector leg', async () => {
  const res = await tools.search_work_graph({ query: 'widget', userId: USER_B, limit: 10 });
  const slugs = res.hits.map((h) => h.slug);
  ok(slugs.length > 0, 'user B got hits at all');
  for (const a of A_SLUGS) {
    ok(!slugs.includes(a), `user A slug leaked into B's result: ${a}`);
  }
  for (const h of res.hits) {
    ok(B_SLUGS.includes(h.slug), `unexpected foreign slug in B's result: ${h.slug}`);
    assertValidHit(h, `B/${h.slug}`);
  }
  ok(slugs.includes('delta-page'), 'B page hit present');
  ok(slugs.includes('eps-row'), 'B row hit present');
  console.log(`B slugs: ${JSON.stringify(slugs)}`);
});

test('isolation: hits carry the seeded content (real MM data, not fabricated)', async () => {
  const res = await tools.search_work_graph({ query: 'widget', userId: USER_A, limit: 10 });
  const bySlug = new Map(res.hits.map((h) => [h.slug, h]));
  const alpha = bySlug.get('alpha-page');
  ok(alpha, 'alpha-page hit present');
  eq(alpha.name, 'Alpha Page', 'hit name comes from the seeded page');
  ok(
    String(alpha.summary || '').includes('Alpha lesson'),
    `hit summary carries seeded content: ${alpha.summary}`,
  );
  const beta = bySlug.get('beta-row');
  ok(beta, 'beta-row hit present');
  eq(beta.name, 'beta-row', 'hit name comes from the seeded row entity');
  ok(
    String(beta.summary || '').includes('Beta row lesson'),
    `row hit summary carries the seeded lesson: ${beta.summary}`,
  );
});

test('isolation: missing/empty userId never returns unscoped results', async () => {
  // Documented behaviour (mcp-tools.js requireUserId): it THROWS before
  // touching the store. Asserted, never tolerated as empty hits.
  const threwMissing = await throwsAsync(
    tools.search_work_graph({ query: 'widget' }),
    'search_work_graph without userId',
  );
  ok(/userId/i.test(threwMissing.message), `throw names userId: ${threwMissing.message}`);
  const threwEmpty = await throwsAsync(
    tools.search_work_graph({ query: 'widget', userId: '' }),
    'search_work_graph with empty userId',
  );
  ok(/userId/i.test(threwEmpty.message), `throw names userId: ${threwEmpty.message}`);
});

// ── 2. freshness pass-through (COW-90 regression) ───────────────────────────

test('freshness: page updated/valid_from round-trip through projectHit + ajv', async () => {
  const res = await tools.search_work_graph({ query: 'widget', userId: USER_A, limit: 10 });
  const alpha = res.hits.find((h) => h.slug === 'alpha-page');
  ok(alpha, 'alpha-page hit present');
  eq(alpha.updated, '2026-01-15T08:00:00Z', 'page `updated` passed through');
  eq(alpha.valid_from, '2026-01-15T08:00:00Z', 'page `valid_from` passed through');
  assertValidHit(alpha, 'A/alpha-page');
  // Both stamps are > 60 days old (FACT_STALE_DAYS = 60) relative to any
  // plausible run date after 2026-03-16, so the renderer's AGED branch fires.
  const ageDays = (Date.now() - Date.parse(alpha.updated)) / 86400000;
  ok(ageDays > 60, `seeded updated stamp is stale (>60d): ${ageDays.toFixed(1)} days`);
});

test('freshness: row valid_from/invalid_at round-trip through rowToDoc + projectHit', async () => {
  const res = await tools.search_work_graph({
    query: 'widget',
    userId: USER_A,
    limit: 10,
    include_superseded: true,
  });
  const fresh = res.hits.find((h) => h.slug === 'fresh-row');
  ok(fresh, 'fresh-row hit present');
  eq(fresh.valid_from, '2026-01-15T00:00:00Z', 'row `valid_from` passed through');
  eq(fresh.invalid_at, '2026-06-01T00:00:00Z', 'row `invalid_at` passed through');
  assertValidHit(fresh, 'A/fresh-row');
});

// ── 3. renderer inputs present (light; no export of internals) ──────────────

test('renderer: every field formatSearchHit/mmFreshnessBits reads is present', async () => {
  // formatSearchHit/mmFreshnessBits are module-private in
  // utils/harnessSupervisor.js (not in module.exports). Per the acceptance
  // ruling: no exports added for tests. The AGED rendering is covered by
  // (a) the fields below being present with renderer-compatible shapes and
  // (b) the supervisor jest specs passing (jest harnessSupervisor).
  const res = await tools.search_work_graph({ query: 'widget', userId: USER_A, limit: 10 });
  const alpha = res.hits.find((h) => h.slug === 'alpha-page');
  ok(alpha, 'alpha-page hit present');
  ok(typeof alpha.name === 'string' && alpha.name.length > 0, 'renderer: name present');
  ok(typeof alpha.scope === 'string', 'renderer: scope present');
  ok(typeof alpha.summary === 'string' && alpha.summary.length > 0, 'renderer: summary present');
  ok(
    typeof alpha.updated === 'string' || typeof alpha.valid_from === 'string',
    'renderer: updated or valid_from present',
  );
  // mmFreshnessBits reads attested (=== false -> 'unattested') and invalid_at
  // (-> 'INVALIDATED'). attested is a boolean on the hit when the page carries
  // it; invalid_at is optional (absent here, which is the AGED case).
  if (alpha.attested !== undefined) ok(typeof alpha.attested === 'boolean', 'attested boolean');
  if (alpha.invalid_at !== undefined) ok(typeof alpha.invalid_at === 'string', 'invalid_at string');
  // The AGED branch requires factScope: scope 'person' or 'context'.
  ok(
    alpha.scope === 'person' || alpha.scope === 'context',
    `renderer AGED needs person|context scope, got: ${alpha.scope}`,
  );
  // The row-level hit shows invalid_at (the INVALIDATED bit) with the right shape.
  const fresh = res.hits.find((h) => h.slug === 'fresh-row');
  ok(
    fresh && typeof fresh.invalid_at === 'string',
    'row hit carries invalid_at for the INVALIDATED bit',
  );
  assertValidHit(alpha, 'A/alpha-page');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_cow90_isolation and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_cow90_isolation is gone');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
});

// ── runner ──────────────────────────────────────────────────────────────────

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
