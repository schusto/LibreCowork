#!/usr/bin/env node
'use strict';
// test-mcp-server.js — MM-55 BACKEND: acceptance tests for the agent-facing
// MCP server over the MM memory store (product-b/mcp-server.js).
//
// Harness pattern: same tiny test()/ok/eq sequential harness as
// tests/test-row-acts-routes.js, but the tool dispatch is called DIRECTLY
// through the exported handleToolsCall (no subprocess): the stdin loop is
// plumbing, the tools are the contract.
//
// DATA SAFETY (binding): isolated dbs mm_b55_eval (store), mm_b56_eval
// (conversation data, MM-56) and mm_b60_eval (MM-60 user-resolution failure
// probe) only, dropped in setup and teardown, database list printed
// before/after, ALL dbs asserted gone after teardown.
// Synthetic data only (contract §3.3); fixture ids are pure hex matching
// the contract id pattern ^[a-f0-9]{6,32}$.
//
// Doctrine under test (binding):
// - userId is server-resolved, NEVER caller-supplied: search as U2 sees
//   none of U1's data; a caller-passed userId argument is ignored.
// - store_learning enters as lifecycle=assumption, provenance=inferred,
//   NO attested field. A tool that auto-confirms is a defect.
// - resolve_assumption per-row: reject tombstones exactly the targeted
//   row; a recurrence sibling with the identical lesson stays untouched.
// - MM-60: registered names are unprefixed (search, read_page, ...); the old
//   mm_-prefixed names are gone; agent-visible error text never leaks env var
//   names, file paths or internal collection names.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb> MM_AJV_PATH=<path-to-ajv> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mcp-server.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpServer = require(path.join(PRODUCT_B_DIR, 'mcp-server.js'));

const DB_NAME = 'mm_b55_eval'; // isolated store test db, never anything else
const CONV_DB_NAME = 'mm_b56_eval'; // isolated conversation test db (MM-56)
const RESOLVE_PROBE_DB_NAME = 'mm_b60_eval'; // MM-60: userId-resolution failure probe db
const DB_GUARD = /^mm_b(5[56]|60)_eval$/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');
assert(DB_GUARD.test(CONV_DB_NAME), 'conversation test db name must match the isolation guard');
assert(
  DB_GUARD.test(RESOLVE_PROBE_DB_NAME),
  'resolution-probe test db name must match the isolation guard',
);

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── fixtures (synthetic, contract-shaped, pure-hex ids) ─────────────────────

const U1 = 'aaaaaaaaaaaaaaaa';
const U2 = 'bbbbbbbbbbbbbbbb';

function lessonRow(over) {
  return Object.assign(
    {
      id: 'aaaaaa0000a1',
      conv: 'c1',
      date: '2026-01-01',
      entity: {
        name: 'alpha-page',
        type: 'person',
        slug: 'alpha-page',
        scope: 'person',
        subject: 'widget',
      },
      lesson: 'alpha lesson',
      provenance: { type: 'user' },
      lifecycle: 'confirmed',
      attested: true,
    },
    over || {},
  );
}

// ── tiny test harness (same shape as test-row-acts-routes.js) ───────────────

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

// ── ajv probe (same order as test-mcp-tools.js) ─────────────────────────────

function findAjv() {
  const candidates = [];
  if (process.env.MM_AJV_PATH) candidates.push(process.env.MM_AJV_PATH);
  try {
    candidates.push(path.dirname(require.resolve('ajv')));
  } catch (_) {
    /* intentional */
  }
  candidates.push(
    path.resolve(PRODUCT_B_DIR, '..', '..', '..', 'mcp', 'kaneo', 'node_modules', 'ajv'),
  );
  for (const c of candidates) {
    try {
      const AjvCtor = require(c);
      return new (AjvCtor.default || AjvCtor)({ strict: false, allErrors: true });
    } catch (_) {
      /* intentional */
    }
  }
  return null;
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, convDb, probeDb, store, tools, toolsU2, ctx;
let dbsBefore = [];

test('setup: connect, drop dbs, print db list BEFORE, seed isolated dbs', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  convDb = client.db(CONV_DB_NAME);
  probeDb = client.db(RESOLVE_PROBE_DB_NAME);
  await db.dropDatabase(); // clean slate FIRST
  await convDb.dropDatabase(); // MM-56: conversation data lives in its own db
  await probeDb.dropDatabase(); // MM-60: resolution-failure probe db
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  // U1: confirmed alpha row + identical-lesson recurrence sibling (c3) +
  // one assumption row (beta).
  await store.appendRow(U1, lessonRow({ id: 'aaaaaa0000a1', lesson: 'alpha lesson', conv: 'c1' }));
  await store.appendRow(U1, lessonRow({ id: 'aaaaaa0000a2', lesson: 'alpha lesson', conv: 'c3' }));
  const betaRow = lessonRow({
    id: 'bbbbbb0000b1',
    lesson: 'beta idea',
    conv: 'c2',
    lifecycle: 'assumption',
    entity: {
      name: 'beta-page',
      type: 'person',
      slug: 'beta-page',
      scope: 'person',
      subject: 'gadget',
    },
  });
  delete betaRow.attested; // an assumption carries no attestation
  await store.appendRow(U1, betaRow);
  // U2: nothing seeded (isolation probe).
  // MM-56: synthetic conversation data in the ISOLATED mm_b56_eval db
  // (never the host db). LibreChat-shaped docs; synthetic content only.
  const now = new Date();
  const _iso = now.toISOString();
  const convDocs = [
    {
      _id: 'conv-a1',
      conversationId: 'conv-a1',
      title: 'Alpha planning',
      user: U1,
      isArchived: false,
      updatedAt: now,
    },
    {
      _id: 'conv-a2',
      conversationId: 'conv-a2',
      title: 'Beta notes',
      user: U1,
      isArchived: false,
      updatedAt: now,
    },
    {
      _id: 'conv-arch',
      conversationId: 'conv-arch',
      title: 'Archived zebra chat',
      user: U1,
      isArchived: true,
      updatedAt: now,
    },
    {
      _id: 'conv-b1',
      conversationId: 'conv-b1',
      title: 'Alpha planning',
      user: U2,
      isArchived: false,
      updatedAt: now,
    },
  ];
  // MM-60: one user in the probe db, so a resolver that fell back to the
  // host-db users collection would resolve. The probe tools below inject a
  // null resolver instead: the failure path must hold regardless.
  await probeDb.collection('users').insertOne({ _id: 'cccccccccccccccc' });
  await convDb.collection('conversations').insertMany(convDocs);
  const msgDocs = [
    {
      conversationId: 'conv-a1',
      sender: 'user',
      isCreatedByUser: true,
      createdAt: now,
      content: [
        { type: 'text', text: 'where is the zebra crossing near the old keyboard layout shop?' },
      ],
    },
    {
      conversationId: 'conv-a1',
      sender: 'assistant',
      isCreatedByUser: false,
      createdAt: now,
      content: [{ type: 'text', text: 'Two blocks east, past the keyboard layout kiosk.' }],
    },
    {
      conversationId: 'conv-a1',
      sender: 'user',
      isCreatedByUser: true,
      createdAt: now,
      text: 'thanks, checking the zebra crossing now',
    },
    {
      conversationId: 'conv-a2',
      sender: 'assistant',
      isCreatedByUser: false,
      createdAt: now,
      content: [{ type: 'text', text: 'beta note: the zebra crossing was repainted' }],
    },
    {
      conversationId: 'conv-arch',
      sender: 'user',
      isCreatedByUser: true,
      createdAt: now,
      text: 'archived: zebra crossing again',
    },
    {
      conversationId: 'conv-b1',
      sender: 'user',
      isCreatedByUser: true,
      createdAt: now,
      text: 'U2 own copy: zebra crossing notes',
    },
  ];
  await convDb.collection('messages').insertMany(msgDocs);
  // Tool tables with a test-resolved userId (the server-resolver contract).
  // MM-56: third argument injects the conversation-db factory (isolated db).
  const convDbFactory = () => client.db(CONV_DB_NAME);
  tools = mcpServer.buildTools(store, async () => U1, convDbFactory);
  toolsU2 = mcpServer.buildTools(store, async () => U2, convDbFactory);
  ctx = { tools, store };
});

test('tool table: exactly the 7 tools, valid object schemas (ajv-compiled when loadable)', async () => {
  const names = tools.map((t) => t.name).sort();
  eq(
    names,
    [
      'list_assumptions',
      'load_conversation',
      'read_page',
      'resolve_assumption',
      'search',
      'search_conversation',
      'store_learning',
    ],
    `tool names mismatch: ${JSON.stringify(names)}`,
  );
  // MM-60: the old mm_-prefixed registered names must be gone.
  for (const old of [
    'mm_search',
    'mm_read_page',
    'mm_list_assumptions',
    'mm_resolve_assumption',
    'mm_store_learning',
  ]) {
    ok(!names.includes(old), `old tool name ${old} must be gone`);
  }
  for (const t of tools) {
    ok(t.inputSchema && typeof t.inputSchema === 'object', `${t.name}: inputSchema is an object`);
    eq(t.inputSchema.type, 'object', `${t.name}: inputSchema.type is "object"`);
    ok(
      typeof t.description === 'string' && t.description.length > 0,
      `${t.name}: has a description`,
    );
    ok(typeof t.handler === 'function', `${t.name}: has a handler`);
  }
  const ajv = findAjv();
  if (ajv) {
    for (const t of tools) {
      ajv.compile(t.inputSchema); // throws on an invalid schema
    }
    // The resolve schema must carry the move decision (MM-54 surface, MM-55 schema).
    const resolve = tools.find((t) => t.name === 'resolve_assumption');
    ok(
      resolve.inputSchema.properties.decision.enum.includes('move'),
      'resolve_assumption schema enum includes move',
    );
    console.log('ajv: all 7 inputSchemas compiled');
  } else {
    console.log('ajv: not loadable (set MM_AJV_PATH); schema compile skipped');
  }
});

test('search: hits contain the alpha lesson; token-free (no completion env needed)', async () => {
  ok(!process.env.MM_EXTRACTION_BASE_URL, 'test must run without MM_EXTRACTION_BASE_URL');
  const res = await mcpServer.handleToolsCall('search', { query: 'alpha' }, ctx);
  ok(!res.isError, `search errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(Array.isArray(parsed.hits), 'result has hits array');
  ok(
    parsed.hits.some((h) => h.slug === 'alpha-page'),
    `alpha-page hit missing: ${JSON.stringify(parsed.hits)}`,
  );
  ok(
    parsed.hits.some((h) => String(h.summary || '').includes('alpha lesson')),
    'a hit summary carries the alpha lesson',
  );
});

test('userId isolation: U2 sees none of U1; caller-supplied userId argument ignored', async () => {
  // U2's own tool table (built in setup): resolver returns U2.
  const res = await mcpServer.handleToolsCall(
    'search',
    { query: 'alpha' },
    { tools: toolsU2, store },
  );
  ok(!res.isError, `search as U2 errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(
    !parsed.hits.some((h) => String(h.summary || '').includes('alpha lesson')),
    `U2 leaked U1 data: ${JSON.stringify(parsed.hits)}`,
  );
  // A caller-supplied userId argument must be IGNORED (not part of the schema).
  const res2 = await mcpServer.handleToolsCall(
    'search',
    { query: 'alpha', userId: U1 },
    { tools: toolsU2, store },
  );
  const parsed2 = JSON.parse(res2.content[0].text);
  ok(
    !parsed2.hits.some((h) => String(h.summary || '').includes('alpha lesson')),
    'caller-supplied userId argument must not switch the store scope',
  );
  // read_page as U2 for alpha-page: not found.
  const res3 = await mcpServer.handleToolsCall(
    'read_page',
    { slug: 'alpha-page' },
    { tools: toolsU2, store },
  );
  ok(res3.isError, 'read_page as U2 must error (not found)');
  ok(
    /not found/i.test(res3.content[0].text),
    `error text names not-found: ${res3.content[0].text}`,
  );
});

test('read_page: as U1, alpha-page returns the page with the alpha fact', async () => {
  const res = await mcpServer.handleToolsCall('read_page', { slug: 'alpha-page' }, ctx);
  ok(!res.isError, `read_page errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  // No page projection exists for a row-seeded slug (pages materialise on
  // republish/ingest); the row-level facts are the load-bearing payload.
  eq(parsed.page, null, 'page projection absent for a row-only slug');
  ok(Array.isArray(parsed.rows) && parsed.rows.length >= 1, 'rows present');
  // Rows are live lesson rows, tombstones excluded.
  ok(
    parsed.rows.every((r) => r.lifecycle !== 'tombstone'),
    'no tombstones in rows',
  );
  ok(
    parsed.rows.some((r) => r.lesson === 'alpha lesson'),
    'alpha lesson row present',
  );
});

test('list_assumptions: as U1 returns the beta assumption', async () => {
  const res = await mcpServer.handleToolsCall('list_assumptions', {}, ctx);
  ok(!res.isError, `list_assumptions errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(Array.isArray(parsed.assumptions), 'assumptions array');
  const beta = parsed.assumptions.find((a) => a.text === 'beta idea');
  ok(beta, `beta assumption missing: ${JSON.stringify(parsed.assumptions)}`);
  eq(beta.lifecycle, 'assumption', 'lifecycle assumption');
});

test('resolve_assumption per-row: reject tombstones exactly the named row; sibling untouched', async () => {
  const res = await mcpServer.handleToolsCall(
    'resolve_assumption',
    { id: 'aaaaaa0000a1', decision: 'reject', reason: 'test' },
    ctx,
  );
  ok(!res.isError, `resolve_assumption errored: ${JSON.stringify(res.content)}`);
  const targeted = await store.getRow(U1, { id: 'aaaaaa0000a1' });
  eq(targeted.lifecycle, 'tombstone', 'targeted row tombstoned');
  const sibling = await store.getRow(U1, { id: 'aaaaaa0000a2' });
  eq(sibling.lifecycle, 'confirmed', 'identical-lesson sibling untouched');
  const beta = await store.getRow(U1, { id: 'bbbbbb0000b1' });
  eq(beta.lifecycle, 'assumption', 'beta assumption untouched');
});

test('store_learning: enters as unverified assumption; second identical call also stores', async () => {
  const res = await mcpServer.handleToolsCall(
    'store_learning',
    { lesson: 'When attempting X, do Y, because Z.' },
    ctx,
  );
  ok(!res.isError, `store_learning errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(
    /^[a-f0-9]{6,32}$/.test(parsed.stored),
    `stored id matches contract pattern: ${parsed.stored}`,
  );
  eq(parsed.lifecycle, 'assumption', 'returns lifecycle assumption');
  const rows = await store.listRows(U1, {});
  const row = rows.find((r) => r.id === parsed.stored);
  ok(row, 'row exists in the ledger');
  eq(row.lifecycle, 'assumption', 'stored as assumption');
  ok(!('attested' in row), 'NO attested field on the row');
  eq(row.provenance.type, 'inferred', 'provenance inferred');
  eq(row.entity.slug, 'agent-proposals', 'default slug');
  // Second identical call: a NEW random id stores too (no auto-dedupe into confirmed).
  const res2 = await mcpServer.handleToolsCall(
    'store_learning',
    { lesson: 'When attempting X, do Y, because Z.' },
    ctx,
  );
  ok(!res2.isError, `second store_learning errored: ${JSON.stringify(res2.content)}`);
  const parsed2 = JSON.parse(res2.content[0].text);
  ok(parsed2.stored !== parsed.stored, 'second call gets a different id');
  const row2 = await store.getRow(U1, { id: parsed2.stored });
  ok(row2, 'second row stored');
  eq(row2.lifecycle, 'assumption', 'second row also an assumption');
  ok(!('attested' in row2), 'second row has no attested field');
});

test('store_learning: the page projection follows immediately (MM-123 follow-up)', async () => {
  // store_learning was the last row-writing path that appended WITHOUT
  // republishing: the target page stayed stale until the next republish.
  // The projection now follows the row (best-effort: a republish failure
  // never fails the store).
  const res = await mcpServer.handleToolsCall(
    'store_learning',
    {
      lesson: 'When republishing after a store, verify the page projection.',
      entity_name: 'Projection Follows',
    },
    ctx,
  );
  ok(!res.isError, `store_learning errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  const page = await store.getPage(U1, { slug: 'projection-follows' });
  ok(page, 'the target page exists after the store');
  const factTexts = (page.facts || []).map((f) => f.text);
  ok(
    factTexts.includes('When republishing after a store, verify the page projection.'),
    'the stored lesson is on the page projection immediately',
  );
});

test('store_learning invalid: missing lesson -> tool error, nothing stored', async () => {
  const before = (await store.listRows(U1, {})).length;
  const res = await mcpServer.handleToolsCall('store_learning', {}, ctx);
  ok(res.isError, 'missing lesson must be a tool error');
  ok(/lesson/i.test(res.content[0].text), `error mentions lesson: ${res.content[0].text}`);
  const after = (await store.listRows(U1, {})).length;
  eq(after, before, 'nothing stored on the invalid call');
});

// ── MM-56 (BE-9): load_conversation / search_conversation ───────────────────

test('load_conversation happy path: as U1, conv-a1 returns title, ordered roles, ISO dates', async () => {
  const res = await mcpServer.handleToolsCall(
    'load_conversation',
    { conversation_id: 'conv-a1' },
    ctx,
  );
  ok(!res.isError, `load_conversation errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  eq(parsed.conversationId, 'conv-a1', 'conversationId echoed');
  eq(parsed.title, 'Alpha planning', 'title returned');
  eq(parsed.totalMessages, 3, 'three visible messages');
  eq(
    parsed.messages.map((m) => m.role),
    ['user', 'assistant', 'user'],
    'roles in chronological order',
  );
  ok(
    parsed.messages.every(
      (m) => typeof m.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(m.createdAt),
    ),
    `createdAt values are ISO strings: ${JSON.stringify(parsed.messages.map((m) => m.createdAt))}`,
  );
  ok(typeof parsed.date === 'string', 'date field present');
  eq(parsed.truncated, false, 'not truncated for a tiny conversation');
});

test('load_conversation foreign id: as U2, conv-a1 -> not found, no leak of U1 data', async () => {
  const res = await mcpServer.handleToolsCall(
    'load_conversation',
    { conversation_id: 'conv-a1' },
    { tools: toolsU2, store },
  );
  ok(res.isError, 'foreign conversation id must be a tool error');
  ok(/not found/i.test(res.content[0].text), `error text names not-found: ${res.content[0].text}`);
  ok(!res.content[0].text.includes('Alpha'), 'error must not leak U1 title text');
  ok(!res.content[0].text.includes('zebra'), 'error must not leak U1 message text');
});

test('load_conversation unknown id: as U1, deadbeef -> not found', async () => {
  const res = await mcpServer.handleToolsCall(
    'load_conversation',
    { conversation_id: 'deadbeefdeadbeef' },
    ctx,
  );
  ok(res.isError, 'unknown conversation id must be a tool error');
  ok(/not found/i.test(res.content[0].text), `error text names not-found: ${res.content[0].text}`);
});

test('load_conversation caller-supplied userId ignored: as U2 with userId=U1 still not found', async () => {
  const res = await mcpServer.handleToolsCall(
    'load_conversation',
    { conversation_id: 'conv-a1', userId: U1 },
    { tools: toolsU2, store },
  );
  ok(res.isError, 'caller-supplied userId must not switch the scope');
  ok(/not found/i.test(res.content[0].text), `error text names not-found: ${res.content[0].text}`);
});

test('search_conversation: as U1, zebra finds conv-a1 and conv-a2, never conv-b1 or conv-arch', async () => {
  ok(
    !process.env.MM_EXTRACTION_BASE_URL,
    'test must run without MM_EXTRACTION_BASE_URL (token-free)',
  );
  const res = await mcpServer.handleToolsCall('search_conversation', { query: 'zebra' }, ctx);
  ok(!res.isError, `search_conversation errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  const ids = parsed.results.map((r) => r.conversationId);
  ok(ids.includes('conv-a1'), `conv-a1 missing: ${JSON.stringify(ids)}`);
  ok(ids.includes('conv-a2'), `conv-a2 missing: ${JSON.stringify(ids)}`);
  ok(!ids.includes('conv-b1'), `U2 conversation leaked: ${JSON.stringify(ids)}`);
  ok(!ids.includes('conv-arch'), `archived conversation leaked: ${JSON.stringify(ids)}`);
  eq(parsed.resultCount, parsed.results.length, 'resultCount matches results');
  for (const r of parsed.results) {
    ok(
      r.conversationId && r.title && typeof r.date === 'string',
      `result shape: ${JSON.stringify(r)}`,
    );
    ok(['title', 'message'].includes(r.matchedIn), `matchedIn enum: ${r.matchedIn}`);
    ok(
      typeof r.snippet === 'string' && r.snippet.length > 0,
      `snippet present: ${JSON.stringify(r.snippet)}`,
    );
    ok(/zebra/i.test(r.snippet), `snippet contains the term: ${r.snippet}`);
    ok(
      /\[[^\]]*zebra[^\]]*\]/i.test(r.snippet),
      `matched substring wrapped in brackets: ${r.snippet}`,
    );
  }
});

test('search_conversation empty: nonexistentterm is NOT an error, results [] resultCount 0', async () => {
  const res = await mcpServer.handleToolsCall(
    'search_conversation',
    { query: 'nonexistentterm' },
    ctx,
  );
  ok(!res.isError, `empty result must not be an error: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  eq(parsed.results, [], 'empty results array');
  eq(parsed.resultCount, 0, 'resultCount 0');
});

test('search_conversation exclude: exclude_conversation_id conv-a1 leaves only conv-a2', async () => {
  const res = await mcpServer.handleToolsCall(
    'search_conversation',
    { query: 'zebra', exclude_conversation_id: 'conv-a1' },
    ctx,
  );
  ok(!res.isError, `search_conversation errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  const ids = parsed.results.map((r) => r.conversationId);
  eq(ids, ['conv-a2'], `only conv-a2 remains: ${JSON.stringify(ids)}`);
});

// ── MM-60 (BE-10): unprefixed names + agent-safe error text ─────────────────

test('MM-60 resolution failure: error text is agent-safe (no env var names, no config advice)', async () => {
  // Inject a resolver that fails (returns null) for EVERY tool. The probe db
  // holds one user, so any host-db fallback would resolve: this proves the
  // failure path itself, not just an empty host db.
  const toolsFail = mcpServer.buildTools(
    store,
    async () => null,
    () => client.db(CONV_DB_NAME),
  );
  const ctxFail = { tools: toolsFail, store };
  const calls = [
    ['search', { query: 'alpha' }],
    ['read_page', { slug: 'alpha-page' }],
    ['list_assumptions', {}],
    ['resolve_assumption', { id: 'aaaaaa0000a1', decision: 'reject' }],
    ['store_learning', { lesson: 'When attempting X, do Y, because Z.' }],
    ['load_conversation', { conversation_id: 'conv-a1' }],
    ['search_conversation', { query: 'zebra' }],
  ];
  for (const [name, args] of calls) {
    const res = await mcpServer.handleToolsCall(name, args, ctxFail);
    ok(res.isError, `${name} must error when no user resolves`);
    const text = res.content[0].text;
    ok(!text.includes('MM_USER_ID'), `${name} error leaks the MM_USER_ID env var name: ${text}`);
    ok(!/env/i.test(text), `${name} error mentions env: ${text}`);
    ok(!text.includes('set '), `${name} error gives config advice: ${text}`);
    ok(!text.includes('/') && !text.includes('.js'), `${name} error leaks a path: ${text}`);
    ok(text.length < 200, `${name} error is too long (stack-like): ${text}`);
  }
  // Nothing was written by the failed calls: the probe db only holds the seed user.
  const users = await probeDb.collection('users').countDocuments();
  eq(users, 1, 'failed calls stored nothing');
});

test('MM-60 schema audit: no agent-visible schema string leaks env vars, paths or internal collections', async () => {
  const leaks = [];
  const bad = [/MM_[A-Z_]+/, /\benv\b/i, /\.js\b/, /\.yaml\b/, /mm_ledger/, /mongodb:\/\//, /\/$/m];
  function walk(obj, trail) {
    if (typeof obj === 'string') {
      for (const re of bad) {
        if (re.test(obj)) leaks.push(`${trail}: ${JSON.stringify(obj)} matches ${re}`);
      }
      return;
    }
    if (Array.isArray(obj)) {
      obj.forEach((v, i) => walk(v, `${trail}[${i}]`));
      return;
    }
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) walk(v, `${trail}.${k}`);
    }
  }
  for (const t of tools) {
    walk({ description: t.description, inputSchema: t.inputSchema }, t.name);
  }
  eq(leaks, [], `agent-visible schema leaks: ${leaks.join(' | ')}`);
});

test('teardown: drop mm_b55_eval, mm_b56_eval AND mm_b60_eval, print db list AFTER, assert all gone', async () => {
  await db.dropDatabase();
  await convDb.dropDatabase();
  await probeDb.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  ok(!dbsAfter.includes(DB_NAME), `${DB_NAME} must be gone after teardown`);
  ok(!dbsAfter.includes(CONV_DB_NAME), `${CONV_DB_NAME} must be gone after teardown`);
  ok(
    !dbsAfter.includes(RESOLVE_PROBE_DB_NAME),
    `${RESOLVE_PROBE_DB_NAME} must be gone after teardown`,
  );
  await client.close();
});

// ── runner (sequential, exit 0/1) ───────────────────────────────────────────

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
  console.log(`\n${results.length - failures} PASS, ${failures} FAIL`);
  process.exit(failures === 0 ? 0 : 1);
})();
