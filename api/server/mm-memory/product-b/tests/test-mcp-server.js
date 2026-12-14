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
// DATA SAFETY (binding): isolated db mm_b55_eval only, dropped in setup and
// teardown, database list printed before/after, mm_b55_eval asserted gone.
// Synthetic data only (contract §3.3); fixture ids are pure hex matching
// the contract id pattern ^[a-f0-9]{6,32}$.
//
// Doctrine under test (binding):
// - userId is server-resolved, NEVER caller-supplied: mm_search as U2 sees
//   none of U1's data; a caller-passed userId argument is ignored.
// - mm_store_learning enters as lifecycle=assumption, provenance=inferred,
//   NO attested field. A tool that auto-confirms is a defect.
// - mm_resolve_assumption per-row: reject tombstones exactly the targeted
//   row; a recurrence sibling with the identical lesson stays untouched.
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

const DB_NAME = 'mm_b55_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b55_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── fixtures (synthetic, contract-shaped, pure-hex ids) ─────────────────────

const U1 = 'aaaaaaaaaaaaaaaa';
const U2 = 'bbbbbbbbbbbbbbbb';

function lessonRow(over) {
  return Object.assign({
    id: 'aaaaaa0000a1',
    conv: 'c1',
    date: '2026-01-01',
    entity: { name: 'alpha-page', type: 'person', slug: 'alpha-page', scope: 'person', subject: 'widget' },
    lesson: 'alpha lesson',
    provenance: { type: 'user' },
    lifecycle: 'confirmed',
    attested: true,
  }, over || {});
}

// ── tiny test harness (same shape as test-row-acts-routes.js) ───────────────

const results = [];
let failures = 0;
function test(name, fn) { results.push([name, fn]); }
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { assert.deepStrictEqual(a, b, msg); }

// ── ajv probe (same order as test-mcp-tools.js) ─────────────────────────────

function findAjv() {
  const candidates = [];
  if (process.env.MM_AJV_PATH) candidates.push(process.env.MM_AJV_PATH);
  try { candidates.push(path.dirname(require.resolve('ajv'))); } catch (_) {}
  candidates.push(path.resolve(PRODUCT_B_DIR, '..', '..', '..', 'mcp', 'kaneo', 'node_modules', 'ajv'));
  for (const c of candidates) {
    try {
      const AjvCtor = require(c);
      return new (AjvCtor.default || AjvCtor)({ strict: false, allErrors: true });
    } catch (_) {}
  }
  return null;
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, store, tools, ctx;
let dbsBefore = [];

test('setup: connect, drop db, print db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  await db.dropDatabase(); // clean slate FIRST
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  // U1: confirmed alpha row + identical-lesson recurrence sibling (c3) +
  // one assumption row (beta).
  await store.appendRow(U1, lessonRow({ id: 'aaaaaa0000a1', lesson: 'alpha lesson', conv: 'c1' }));
  await store.appendRow(U1, lessonRow({ id: 'aaaaaa0000a2', lesson: 'alpha lesson', conv: 'c3' }));
  const betaRow = lessonRow({
    id: 'bbbbbb0000b1', lesson: 'beta idea', conv: 'c2', lifecycle: 'assumption',
    entity: { name: 'beta-page', type: 'person', slug: 'beta-page', scope: 'person', subject: 'gadget' },
  });
  delete betaRow.attested; // an assumption carries no attestation
  await store.appendRow(U1, betaRow);
  // U2: nothing seeded (isolation probe).
  // Tool table with a test-resolved userId (the server-resolver contract).
  tools = mcpServer.buildTools(store, async () => U1);
  ctx = { tools, store };
});

test('tool table: exactly the 5 tools, valid object schemas (ajv-compiled when loadable)', async () => {
  const names = tools.map((t) => t.name).sort();
  eq(names, ['mm_list_assumptions', 'mm_read_page', 'mm_resolve_assumption', 'mm_search', 'mm_store_learning'],
    `tool names mismatch: ${JSON.stringify(names)}`);
  for (const t of tools) {
    ok(t.inputSchema && typeof t.inputSchema === 'object', `${t.name}: inputSchema is an object`);
    eq(t.inputSchema.type, 'object', `${t.name}: inputSchema.type is "object"`);
    ok(typeof t.description === 'string' && t.description.length > 0, `${t.name}: has a description`);
    ok(typeof t.handler === 'function', `${t.name}: has a handler`);
  }
  const ajv = findAjv();
  if (ajv) {
    for (const t of tools) {
      ajv.compile(t.inputSchema); // throws on an invalid schema
    }
    // The resolve schema must carry the move decision (MM-54 surface, MM-55 schema).
    const resolve = tools.find((t) => t.name === 'mm_resolve_assumption');
    ok(resolve.inputSchema.properties.decision.enum.includes('move'),
      'mm_resolve_assumption schema enum includes move');
    console.log('ajv: all 5 inputSchemas compiled');
  } else {
    console.log('ajv: not loadable (set MM_AJV_PATH); schema compile skipped');
  }
});

test('mm_search: hits contain the alpha lesson; token-free (no completion env needed)', async () => {
  ok(!process.env.MM_EXTRACTION_BASE_URL, 'test must run without MM_EXTRACTION_BASE_URL');
  const res = await mcpServer.handleToolsCall('mm_search', { query: 'alpha' }, ctx);
  ok(!res.isError, `mm_search errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(Array.isArray(parsed.hits), 'result has hits array');
  ok(parsed.hits.some((h) => h.slug === 'alpha-page'), `alpha-page hit missing: ${JSON.stringify(parsed.hits)}`);
  ok(parsed.hits.some((h) => String(h.summary || '').includes('alpha lesson')),
    'a hit summary carries the alpha lesson');
});

test('userId isolation: U2 sees none of U1; caller-supplied userId argument ignored', async () => {
  // U2's own tool table: resolver returns U2.
  const toolsU2 = mcpServer.buildTools(store, async () => U2);
  const res = await mcpServer.handleToolsCall('mm_search', { query: 'alpha' }, { tools: toolsU2, store });
  ok(!res.isError, `mm_search as U2 errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(!parsed.hits.some((h) => String(h.summary || '').includes('alpha lesson')),
    `U2 leaked U1 data: ${JSON.stringify(parsed.hits)}`);
  // A caller-supplied userId argument must be IGNORED (not part of the schema).
  const res2 = await mcpServer.handleToolsCall('mm_search', { query: 'alpha', userId: U1 }, { tools: toolsU2, store });
  const parsed2 = JSON.parse(res2.content[0].text);
  ok(!parsed2.hits.some((h) => String(h.summary || '').includes('alpha lesson')),
    'caller-supplied userId argument must not switch the store scope');
  // mm_read_page as U2 for alpha-page: not found.
  const res3 = await mcpServer.handleToolsCall('mm_read_page', { slug: 'alpha-page' }, { tools: toolsU2, store });
  ok(res3.isError, 'mm_read_page as U2 must error (not found)');
  ok(/not found/i.test(res3.content[0].text), `error text names not-found: ${res3.content[0].text}`);
});

test('mm_read_page: as U1, alpha-page returns the page with the alpha fact', async () => {
  const res = await mcpServer.handleToolsCall('mm_read_page', { slug: 'alpha-page' }, ctx);
  ok(!res.isError, `mm_read_page errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  // No page projection exists for a row-seeded slug (pages materialise on
  // republish/ingest); the row-level facts are the load-bearing payload.
  eq(parsed.page, null, 'page projection absent for a row-only slug');
  ok(Array.isArray(parsed.rows) && parsed.rows.length >= 1, 'rows present');
  // Rows are live lesson rows, tombstones excluded.
  ok(parsed.rows.every((r) => r.lifecycle !== 'tombstone'), 'no tombstones in rows');
  ok(parsed.rows.some((r) => r.lesson === 'alpha lesson'), 'alpha lesson row present');
});

test('mm_list_assumptions: as U1 returns the beta assumption', async () => {
  const res = await mcpServer.handleToolsCall('mm_list_assumptions', {}, ctx);
  ok(!res.isError, `mm_list_assumptions errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(Array.isArray(parsed.assumptions), 'assumptions array');
  const beta = parsed.assumptions.find((a) => a.text === 'beta idea');
  ok(beta, `beta assumption missing: ${JSON.stringify(parsed.assumptions)}`);
  eq(beta.lifecycle, 'assumption', 'lifecycle assumption');
});

test('mm_resolve_assumption per-row: reject tombstones exactly the named row; sibling untouched', async () => {
  const res = await mcpServer.handleToolsCall(
    'mm_resolve_assumption', { id: 'aaaaaa0000a1', decision: 'reject', reason: 'test' }, ctx);
  ok(!res.isError, `mm_resolve_assumption errored: ${JSON.stringify(res.content)}`);
  const targeted = await store.getRow(U1, { id: 'aaaaaa0000a1' });
  eq(targeted.lifecycle, 'tombstone', 'targeted row tombstoned');
  const sibling = await store.getRow(U1, { id: 'aaaaaa0000a2' });
  eq(sibling.lifecycle, 'confirmed', 'identical-lesson sibling untouched');
  const beta = await store.getRow(U1, { id: 'bbbbbb0000b1' });
  eq(beta.lifecycle, 'assumption', 'beta assumption untouched');
});

test('mm_store_learning: enters as unverified assumption; second identical call also stores', async () => {
  const res = await mcpServer.handleToolsCall(
    'mm_store_learning', { lesson: 'When attempting X, do Y, because Z.' }, ctx);
  ok(!res.isError, `mm_store_learning errored: ${JSON.stringify(res.content)}`);
  const parsed = JSON.parse(res.content[0].text);
  ok(/^[a-f0-9]{6,32}$/.test(parsed.stored), `stored id matches contract pattern: ${parsed.stored}`);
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
    'mm_store_learning', { lesson: 'When attempting X, do Y, because Z.' }, ctx);
  ok(!res2.isError, `second mm_store_learning errored: ${JSON.stringify(res2.content)}`);
  const parsed2 = JSON.parse(res2.content[0].text);
  ok(parsed2.stored !== parsed.stored, 'second call gets a different id');
  const row2 = await store.getRow(U1, { id: parsed2.stored });
  ok(row2, 'second row stored');
  eq(row2.lifecycle, 'assumption', 'second row also an assumption');
  ok(!('attested' in row2), 'second row has no attested field');
});

test('mm_store_learning invalid: missing lesson -> tool error, nothing stored', async () => {
  const before = (await store.listRows(U1, {})).length;
  const res = await mcpServer.handleToolsCall('mm_store_learning', {}, ctx);
  ok(res.isError, 'missing lesson must be a tool error');
  ok(/lesson/i.test(res.content[0].text), `error mentions lesson: ${res.content[0].text}`);
  const after = (await store.listRows(U1, {})).length;
  eq(after, before, 'nothing stored on the invalid call');
});

test('teardown: drop mm_b55_eval, print db list AFTER, assert gone', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  ok(!dbsAfter.includes(DB_NAME), `${DB_NAME} must be gone after teardown`);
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
