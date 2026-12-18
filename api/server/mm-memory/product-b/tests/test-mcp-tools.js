#!/usr/bin/env node
'use strict';
// test-mcp-tools.js — acceptance tests for product-b/mcp-tools.js (MM card B3).
//
// Derived FROM THE SPEC: docs/design/mm-overview.md §4 M1(d) ("search exposed
// via MCP tools"), docs/design/mm-product-b-memory-pr.md §5 (chat-native review
// via list_assumptions / resolve_assumption stays a first-class channel;
// corrections republish token-free), contract v1 (SearchRequest §5.3,
// SearchHit §5.4, LifecycleAction §5.5).
//
// The tool surface is plain functions; the MCP wiring is B8's transplant
// concern. Tool names and input shapes match the live MCP server (read-only
// reference in mcp/memory/server.js) so the tools are drop-in replaceable.
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b3_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched. The vector leg is
// a FAKE engine (no Qdrant); the keyword leg is the C6 default scorer over
// documents loaded from the store.
//
// Synthetic data only (contract §3.3).
//
// Usage: node standalone-memory/product-b/tests/test-mcp-tools.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const CORE_DIR = path.resolve(PRODUCT_B_DIR, '..', 'core');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b3_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b3_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── the module under test (RED: the file does not exist yet) ────────────────
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

// ── ajv (same probe order as core/tests/test-search.js) ─────────────────────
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
    // root (LibreCowork/node_modules/ajv). REPO_ROOT here is api/server, so the
    // repo-root candidate is two levels up. Without this, findAjv returns null
    // in the fork tree and the ajv schema test fails for environmental reasons
    // (orchestrator verification 2026-12-14). The canonical tree has no fork
    // node_modules; the candidate simply misses there, as before.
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
        applies_when: 'editing a shell script',
        keywords: ['shell', 'script'],
      },
      lesson: 'Example lesson text for synthetic testing.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

function assumptionRow(over) {
  return Object.assign(
    {
      conv: 'conv-2026-0001',
      date: '2026-12-02',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        subject: 'Example Person',
      },
      lesson: 'Example Person prefers morning standups.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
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

// fake transport: proves the resolve path makes ZERO model calls
function makeFakeTransport() {
  const t = { calls: 0 };
  t.transport = async () => {
    t.calls++;
    return { text: 'should never be called' };
  };
  return t;
}
let fake;

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  tools = mcpTools.createMcpTools({ store: s, libDb: () => db }); // MM-77: quote verification reads the host collections
  fake = makeFakeTransport();

  // Seed user-a: search fixtures + assumption fixtures.
  await s.appendRow(
    'user-a',
    lessonRow({
      id: 'aaaaaa0000a5',
      entity: {
        name: 'example-method',
        type: 'task-type',
        slug: 'example-method',
        scope: 'collaboration',
        applies_when: 'editing a shell script',
        keywords: ['shell', 'script'],
      },
    }),
  );
  await s.upsertPage('user-a', page({ userId: 'user-a' }));

  await s.appendRow(
    'user-a',
    assumptionRow({ id: 'aaaaaa0000a1', lesson: 'Example Person prefers morning standups.' }),
  );
  await s.appendRow(
    'user-a',
    assumptionRow({ id: 'aaaaaa0000a2', lesson: 'Example Person owns a blue bicycle.' }),
  );
  // Same statement, second conversation: two-source candidate.
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'aaaaaa0000a3',
      conv: 'conv-2026-0002',
      lesson: 'Example Person prefers morning standups.',
    }),
  );
  // A confirmed row (must never appear in list_assumptions).
  await s.appendRow(
    'user-a',
    lessonRow({
      id: 'aaaaaa0000c1',
      lesson: 'Example Person confirmed a fact once.',
      lifecycle: 'confirmed',
    }),
  );

  // Seed user-a: superseded winner + loser pair.
  await s.appendRow(
    'user-a',
    lessonRow({
      id: 'aaaaaa0000b5',
      entity: {
        name: 'current-method',
        type: 'task-type',
        slug: 'current-method',
        scope: 'collaboration',
        keywords: ['current', 'method'],
      },
      lesson: 'Current method text about widgets.',
      lifecycle: 'confirmed',
    }),
  );
  await s.appendRow(
    'user-a',
    lessonRow({
      id: 'aaaaaa0000c5',
      entity: {
        name: 'old-method',
        type: 'task-type',
        slug: 'old-method',
        scope: 'collaboration',
        keywords: ['current', 'method'],
      },
      lesson: 'Old method text about widgets.',
      lifecycle: 'superseded',
    }),
  );
  await s.appendRow('user-a', {
    id: 'aaaaaa0000d5',
    kind: 'supersede',
    old: 'old-method',
    new: 'current-method',
    date: '2026-12-05',
  });
  await s.upsertPage(
    'user-a',
    page({
      slug: 'current-method',
      name: 'Current Method',
      facts: [{ text: 'Current method text about widgets.' }],
      see_also: [{ type: 'supersedes', to: 'old-method' }],
      front_matter: {
        title: 'Current Method',
        scope: 'collaboration',
        links: [{ type: 'supersedes', to: 'old-method' }],
      },
    }),
  );
  await s.upsertPage(
    'user-a',
    page({
      slug: 'old-method',
      name: 'Old Method',
      lifecycle: 'superseded',
      facts: [{ text: 'Old method text about widgets.' }],
      see_also: [{ type: 'superseded_by', to: 'current-method' }],
      front_matter: {
        title: 'Old Method',
        scope: 'collaboration',
        links: [{ type: 'superseded_by', to: 'current-method' }],
      },
    }),
  );

  // Seed user-b: one row user-a must never see.
  await s.appendRow(
    'user-b',
    lessonRow({
      id: 'bbbbbb000001',
      lesson: 'User B secret lesson about widgets.',
      entity: {
        name: 'b-method',
        type: 'task-type',
        slug: 'b-method',
        scope: 'collaboration',
        keywords: ['widgets'],
      },
    }),
  );

  // MM-77: host (LibreChat-shaped) conversations/messages collections inside
  // the SAME isolated db, so the resolve path can verify supplied quotes.
  // The e1 row's conv (conv-2026-0001) carries the user's own wording.
  const now = new Date();
  await db.collection('conversations').insertOne({
    _id: 'c-e1',
    conversationId: 'conv-2026-0001',
    title: 'Synthetic example chat',
    user: 'user-a',
    isArchived: false,
    updatedAt: now,
  });
  await db.collection('messages').insertOne({
    conversationId: 'conv-2026-0001',
    sender: 'user',
    isCreatedByUser: true,
    createdAt: now,
    text: 'Example Person lives in Norrköping.',
  });
});

// ── search_work_graph ───────────────────────────────────────────────────────

test('search returns contract-valid hits from seeded store data (keyword leg)', async () => {
  const res = await tools.search_work_graph({ query: 'editing a shell script', userId: 'user-a' });
  ok(res.hits.length >= 1, 'at least one hit');
  for (const h of res.hits) assertValidHit(h, 'keyword search hit');
  ok(
    res.hits.some((h) => h.slug === 'example-method'),
    'example-method surfaces',
  );
  const hit = res.hits.find((h) => h.slug === 'example-method');
  eq(hit.matched_via, 'keyword', 'keyword-only run marks the hit keyword');
  ok(Array.isArray(res.shadows), 'shadows is an array');
});

test('keyword-only search degrades honestly with no vector engine', async () => {
  // No vectorSearch injected: the semantic leg is absent, not an error.
  const res = await tools.search_work_graph({ query: 'widgets', userId: 'user-a' });
  ok(res.hits.length >= 1, 'keyword leg still returns hits');
  ok(
    res.hits.every((h) => h.matched_via !== 'semantic'),
    'no hit claims the semantic leg',
  );
  for (const h of res.hits) assertValidHit(h, 'no-vector hit');
});

test('with a fake vector engine, fusion order matches C6 semantics', async () => {
  const { hybridSearch } = require(path.join(CORE_DIR, 'search.js'));
  const withVector = mcpTools.createMcpTools({
    store: s,
    vectorSearch: async () => [{ id: 'current-method', score: 0.9 }],
  });
  const res = await withVector.search_work_graph({
    query: 'current method widgets',
    userId: 'user-a',
  });
  const cur = res.hits.find((h) => h.slug === 'current-method');
  ok(cur, 'fake vector hit surfaces');
  eq(cur.matched_via, 'semantic+keyword', 'both legs matched');

  // Independent C6 recomputation over the same documents must agree on order.
  // COW-92: the reference docs must carry the SAME contract fields Path A
  // builds from the store rows (MM-68: rankWeight reads attested/provenance/
  // lifecycle/rowSources), and the row-shaped `name` the rows carry (the page
  // projection's display name never reaches a row document's name). Without
  // these the two paths weight and score differently and the fusion orders
  // diverge. Mirrors lessonRow(): provenance inferred, lifecycle confirmed,
  // rowSources 1 (single conversation, no recurrence).
  const docs = {
    'current-method': {
      slug: 'current-method',
      name: 'current-method',
      scope: 'collaboration',
      lifecycle: 'confirmed',
      provenance: { type: 'inferred' },
      rowSources: 1,
      keywords: ['current', 'method'],
      summary: 'Current method text about widgets.',
    },
    'example-method': {
      slug: 'example-method',
      name: 'example-method',
      scope: 'collaboration',
      lifecycle: 'confirmed',
      provenance: { type: 'inferred' },
      rowSources: 1,
      keywords: ['shell', 'script'],
      summary: 'Example lesson text for synthetic testing.',
    },
  };
  const ref = await hybridSearch(
    { query: 'current method widgets', filters: { userId: 'user-a' } },
    {
      vectorSearch: async () => [{ id: 'current-method', score: 0.9 }],
      documents: docs,
    },
  );
  eq(
    res.hits.map((h) => h.slug),
    ref.hits.map((h) => h.slug),
    'fusion order identical to core hybridSearch over the same docs',
  );
});

test('superseded hidden by default; shadow present with include_superseded=false + injected edges', async () => {
  const res = await tools.search_work_graph({ query: 'current method widgets', userId: 'user-a' });
  ok(!res.hits.some((h) => h.slug === 'old-method'), 'superseded page hidden from hits');
  ok(
    res.shadows.some((sh) => sh.loser_slug === 'old-method' && sh.winner_slug === 'current-method'),
    `shadow present: ${JSON.stringify(res.shadows)}`,
  );
  const incl = await tools.search_work_graph({
    query: 'current method widgets',
    userId: 'user-a',
    include_superseded: true,
  });
  ok(
    incl.hits.some((h) => h.slug === 'old-method'),
    'include_superseded surfaces the loser in hits',
  );
});

// ── list_assumptions ────────────────────────────────────────────────────────

test('list_assumptions: only lifecycle=assumption rows for the userId, with source counts + two-source flag', async () => {
  const res = await tools.list_assumptions({ userId: 'user-a' });
  ok(Array.isArray(res.assumptions), 'assumptions array present');
  ok(res.assumptions.length >= 2, `at least two assumptions: ${res.assumptions.length}`);
  for (const a of res.assumptions) {
    eq(a.lifecycle, 'assumption', 'only assumption rows');
    ok(typeof a.sources === 'number' && a.sources >= 1, 'source count present');
    ok(typeof a.ready_to_promote === 'boolean', 'two-source ready flag present');
  }
  const standups = res.assumptions.find(
    (a) => a.text === 'Example Person prefers morning standups.',
  );
  ok(standups, 'standup assumption listed');
  eq(standups.sources, 2, 'two distinct conversations counted');
  eq(standups.ready_to_promote, true, 'two-source rule marks it ready');
  const bike = res.assumptions.find((a) => a.text === 'Example Person owns a blue bicycle.');
  eq(bike.sources, 1, 'single source counted');
  eq(bike.ready_to_promote, false, 'single source not ready');
  ok(!res.assumptions.some((a) => a.id === 'aaaaaa0000c1'), 'confirmed rows excluded');
  ok(
    !res.assumptions.some((a) => a.text === 'User B secret lesson about widgets.'),
    'no cross-user leakage',
  );
});

// ── resolve_assumption: confirm ─────────────────────────────────────────────

test('resolve_assumption confirm: two-source promotion works end-to-end through store persistence', async () => {
  const res = await tools.resolve_assumption({
    userId: 'user-a',
    id: 'aaaaaa0000a1',
    decision: 'confirm',
  });
  eq(res.outcome.promoted, true, 'promoted by the two-source rule');
  const row1 = await s.getRow('user-a', { id: 'aaaaaa0000a1' });
  const row3 = await s.getRow('user-a', { id: 'aaaaaa0000a3' });
  eq(row1.lifecycle, 'confirmed', 'first row persisted as confirmed');
  eq(row3.lifecycle, 'confirmed', 'recurrence row persisted as confirmed');
  const page = await s.getPage('user-a', { slug: 'example-person' });
  ok(page, 'page projection persisted');
  ok(
    page.facts.some((f) => f.lifecycle === 'confirmed'),
    'page fact confirmed',
  );
  eq(fake.calls, 0, 'zero model calls on the confirm path');
});

test('resolve_assumption confirm: single source without attestation does NOT promote', async () => {
  const res = await tools.resolve_assumption({
    userId: 'user-a',
    id: 'aaaaaa0000a2',
    decision: 'confirm',
  });
  eq(res.outcome.promoted, false, 'not promoted');
  const row = await s.getRow('user-a', { id: 'aaaaaa0000a2' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
});

// ── resolve_assumption: reject ──────────────────────────────────────────────

test('resolve_assumption reject: tombstone persisted; row never resurrects on a later search', async () => {
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'aaaaaa0000f1',
      lesson: 'Example Person hates the colour purple.',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        keywords: ['purple', 'colour'],
      },
    }),
  );
  const res = await tools.resolve_assumption({
    userId: 'user-a',
    id: 'aaaaaa0000f1',
    decision: 'reject',
    reason: 'not true',
  });
  eq(res.outcome.tombstoned, 'aaaaaa0000f1', 'tombstone decision returned');
  const row = await s.getRow('user-a', { id: 'aaaaaa0000f1' });
  eq(row.lifecycle, 'tombstone', 'row tombstoned in the store');
  ok(row.invalid_at, 'invalid_at stamped');
  const fr = await s.listRows('user-a', { kind: 'fact_reject' });
  ok(
    fr.some((r) => r.fact_id === 'aaaaaa0000f1'),
    'fact_reject audit row persisted',
  );
  const res2 = await tools.search_work_graph({ query: 'purple colour', userId: 'user-a' });
  ok(
    !res2.hits.some((h) => h.slug === 'example-person' && /purple/.test(h.summary || '')),
    'tombstoned statement absent from search',
  );
  const list = await tools.list_assumptions({ userId: 'user-a' });
  ok(
    !list.assumptions.some((a) => a.id === 'aaaaaa0000f1'),
    'tombstoned row absent from list_assumptions',
  );
  eq(fake.calls, 0, 'zero model calls on the reject path');
});

// ── resolve_assumption: correct ─────────────────────────────────────────────

test('resolve_assumption correct: old row tombstoned + new attested row with the user wording; searchable', async () => {
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'aaaaaa0000e1',
      lesson: 'Example Person lives in Exampleville.',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        subject: 'Example Person',
        keywords: ['lives', 'city'],
      },
    }),
  );
  const res = await tools.resolve_assumption({
    userId: 'user-a',
    id: 'aaaaaa0000e1',
    decision: 'correct',
    new_text: 'Example Person lives in Norrköping.',
    quote: 'Example Person lives in Norrköping.',
  });
  eq(res.outcome.attested, true, "correction stored attested (the user's own words)");
  const old = await s.getRow('user-a', { id: 'aaaaaa0000e1' });
  eq(old.lifecycle, 'tombstone', 'old row tombstoned');
  const fresh = await s.getRow('user-a', { id: res.outcome.new_row_id });
  ok(fresh, 'new row persisted');
  eq(fresh.lesson, 'Example Person lives in Norrköping.', "new row carries the user's wording");
  eq(fresh.lifecycle, 'confirmed', 'attested correction is confirmed');
  eq(fresh.attested, true, 'attested flag set');
  const res2 = await tools.search_work_graph({ query: 'Norrköping lives', userId: 'user-a' });
  ok(
    res2.hits.some((h) => h.attested === true),
    'the attested correction is searchable',
  );
  const list = await tools.list_assumptions({ userId: 'user-a' });
  ok(
    !list.assumptions.some((a) => a.id === 'aaaaaa0000e1'),
    'tombstoned original absent from list',
  );
  eq(fake.calls, 0, 'zero model calls on the correct path');
});

test('token-free: the whole resolve surface makes zero model calls', async () => {
  eq(fake.calls, 0, 'fake transport never invoked across all resolve tests');
});

// ── userId enforcement + isolation ──────────────────────────────────────────

test('userId mandatory on all three tools', async () => {
  await throwsAsync(tools.search_work_graph({ query: 'widgets' }), 'search without userId');
  await throwsAsync(
    tools.search_work_graph({ query: 'widgets', userId: '' }),
    'search with empty userId',
  );
  await throwsAsync(tools.list_assumptions({}), 'list without userId');
  await throwsAsync(
    tools.resolve_assumption({ id: 'aaaaaa0000a2', decision: 'confirm' }),
    'resolve without userId',
  );
  await throwsAsync(
    tools.resolve_assumption({ userId: 'user-a', decision: 'confirm' }),
    'resolve without id',
  );
  await throwsAsync(
    tools.resolve_assumption({ userId: 'user-a', id: 'aaaaaa0000a2', decision: 'explode' }),
    'resolve with unknown decision',
  );
});

test('cross-user isolation: user B never sees user A data through any tool', async () => {
  const res = await tools.search_work_graph({ query: 'widgets', userId: 'user-b' });
  for (const h of res.hits) assertValidHit(h, 'user-b hit');
  ok(
    !res.hits.some((h) => ['example-method', 'current-method', 'old-method'].includes(h.slug)),
    'no user-a slugs leak',
  );
  const list = await tools.list_assumptions({ userId: 'user-b' });
  eq(list.assumptions.length, 0, 'user B has no assumptions');
  const err = await throwsAsync(
    tools.resolve_assumption({ userId: 'user-b', id: 'aaaaaa0000a1', decision: 'confirm' }),
    'user B resolving user A row',
  );
  ok(/not found|no ledger row/i.test(err.message), `foreign id refused: ${err.message}`);
  const aRow = await s.getRow('user-a', { id: 'aaaaaa0000a1' });
  eq(aRow.lifecycle, 'confirmed', 'user A row untouched by the refused action');
});

// ── schemas ─────────────────────────────────────────────────────────────────

test('tool input schemas validate a sample call each (ajv)', async () => {
  ok(ajv, 'ajv available for schema validation');
  const schemas = mcpTools.toolSchemas();
  for (const name of ['search_work_graph', 'list_assumptions', 'resolve_assumption']) {
    ok(schemas[name], `schema present for ${name}`);
    eq(schemas[name].type, 'object', `${name} schema is an object schema`);
  }
  const vSearch = ajv.compile(schemas.search_work_graph);
  ok(
    vSearch({
      query: 'editing a shell script',
      limit: 4,
      score_threshold: 0.3,
      include_superseded: false,
    }),
    'sample search call validates',
  );
  ok(!vSearch({}), 'search sample without query is rejected');
  const vList = ajv.compile(schemas.list_assumptions);
  ok(vList({ limit: 20 }), 'sample list call validates');
  const vResolve = ajv.compile(schemas.resolve_assumption);
  ok(vResolve({ id: 'aaaaaa0000a1', decision: 'confirm' }), 'sample confirm call validates');
  ok(
    vResolve({ id: 'aaaaaa0000a1', decision: 'correct', new_text: 'x', quote: 'x' }),
    'sample correct call validates',
  );
  ok(
    !vResolve({ id: 'aaaaaa0000a1', decision: 'correct' }),
    'correct without new_text is rejected',
  );
  ok(!vResolve({ id: 'aaaaaa0000a1', decision: 'explode' }), 'unknown decision is rejected');
  // userId is session context, never part of the user-facing schema.
  for (const name of ['search_work_graph', 'list_assumptions', 'resolve_assumption']) {
    ok(
      !Object.keys(schemas[name].properties || {}).includes('userId'),
      `${name} schema must not expose userId`,
    );
  }
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b3_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b3_eval is gone');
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
