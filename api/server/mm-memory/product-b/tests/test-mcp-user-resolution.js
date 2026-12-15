#!/usr/bin/env node
'use strict';
// test-mcp-user-resolution.js — MM-80 BACKEND: acceptance tests for the
// session-user resolution in product-b/mcp-server.js resolveUserId().
//
// DEFECT under test: the resolver took the FIRST document of the host db's
// users collection, cached process-wide. On any multi-user host every MCP
// tool silently scoped to the wrong user. Decided fix (program owner):
// - MM_USER_ID set => use it (unchanged).
// - MM_USER_ID unset => count the users collection. EXACTLY ONE user => use
//   it, logged ONCE to stderr ("single-user host: resolved user <id>").
//   MORE THAN ONE => resolution FAILS: tools return the agent-safe MM-60
//   error ("memory tools are not available for this session"). ZERO => fail
//   as before.
//
// STRUCTURE: resolveUserId caches its outcome process-wide (resolved id OR
// failure, computed once per the spec). Scenarios therefore CANNOT share a
// process: each runs in a fresh CHILD process (node <this file> <scenario>),
// which prints machine-readable RESULT lines the parent asserts on. The
// agent-safe error text check (v) runs in the parent with an injected null
// resolver, no resolution cache involved.
//
// DATA SAFETY (binding): isolated db mm_b80_eval ONLY, dropped in setup and
// teardown, database list printed before/after, asserted gone after teardown.
// Children only touch mm_b80_eval (MM_HOST_DB_NAME is pinned to it). Synthetic
// data only; fixture ids are pure hex matching ^[a-f0-9]{6,32}$.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb> MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mcp-user-resolution.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpServer = require(path.join(PRODUCT_B_DIR, 'mcp-server.js'));

const DB_NAME = 'mm_b80_eval'; // isolated host-db test db, never anything else
const DB_GUARD = /^mm_b80_eval$/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// Synthetic fixtures: pure-hex ids, contract-shaped docs.
const U1 = 'aaaaaaaaaaaaaaaa';
const U2 = 'bbbbbbbbbbbbbbbb';

// ── tiny test harness (same shape as test-mcp-server.js) ───────────────────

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

// ── child-process scenario runner ───────────────────────────────────────────
// A child seeds mm_b80_eval's users collection for its scenario, calls
// resolveUserId twice (cache check), captures its own stderr, and prints:
//   RESOLVED: <id|null>
//   RESOLVED2: <id|null>
//   CAPTURED: <json array of stderr lines>
// The parent parses and asserts.

function runScenario(scenario) {
  const env = Object.assign({}, process.env, { MM_HOST_DB_NAME: DB_NAME });
  delete env.MM_USER_ID; // scenarios set their own
  const r = spawnSync(process.execPath, [__filename, scenario], {
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
  ok(
    r.status === 0,
    `scenario ${scenario} child failed (exit ${r.status}):\n${r.stdout}\n${r.stderr}`,
  );
  const out = {};
  let captured = [];
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('RESOLVED: ')) out.resolved = line.slice(10);
    else if (line.startsWith('RESOLVED2: ')) out.resolved2 = line.slice(11);
    else if (line.startsWith('CAPTURED: ')) captured = JSON.parse(line.slice(10));
  }
  ok(out.resolved !== undefined, `scenario ${scenario} printed no RESOLVED line: ${r.stdout}`);
  return { resolved: out.resolved, resolved2: out.resolved2, captured };
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, hostDb, store, dbsBefore;

test('setup: connect, drop mm_b80_eval, print db list BEFORE', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  hostDb = client.db(DB_NAME);
  await hostDb.dropDatabase(); // clean slate FIRST
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  // A real store on the same isolated db for the end-to-end error-text check.
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
});

// ── MM-80 cases ─────────────────────────────────────────────────────────────

test('MM-80 (i): ZERO users resolves to null (fail as today)', () => {
  const r = runScenario('zero');
  eq(r.resolved, 'null', 'zero users must resolve to null');
});

test('MM-80 (ii): EXACTLY ONE user resolves to it, logged once to stderr', () => {
  const r = runScenario('single');
  eq(r.resolved, U1, 'single user must resolve to that user');
  eq(r.resolved2, U1, 'cached resolution must return the same id');
  const singleLines = r.captured.filter((l) => l.includes('single-user host'));
  eq(
    singleLines.length,
    1,
    `exactly one single-user stderr line, got ${singleLines.length}: ${JSON.stringify(r.captured)}`,
  );
  ok(singleLines[0].includes(U1), `stderr line names the resolved user: ${singleLines[0]}`);
});

test('MM-80 (iii): MM_USER_ID set with TWO users present uses MM_USER_ID', () => {
  const r = runScenario('env');
  eq(r.resolved, U2, 'MM_USER_ID must win over the collection');
});

test('MM-80 (iv): TWO users + MM_USER_ID unset => resolution FAILS (null), operator line on stderr', () => {
  const r = runScenario('multi');
  eq(
    r.resolved,
    'null',
    'multi-user host without MM_USER_ID must NOT resolve to a user (old defect: first document)',
  );
  eq(r.resolved2, 'null', 'failure is sticky');
  const opLines = r.captured.filter((l) => l.includes('MM_USER_ID'));
  ok(
    opLines.length >= 1,
    `operator-facing stderr line expected, got: ${JSON.stringify(r.captured)}`,
  );
});

test('MM-80 (v): failed resolution => tool returns the agent-safe MM-60 error', async () => {
  // A null resolver (what a failed resolveUserId yields) wired into a real
  // tool table: the agent-visible text must be the MM-60 error, agent-safe.
  const tools = mcpServer.buildTools(store, async () => null);
  const ctx = { tools, store };
  const res = await mcpServer.handleToolsCall('search', { query: 'alpha' }, ctx);
  ok(res.isError, 'search must error when resolution failed');
  const text = res.content[0].text;
  ok(
    text.includes('memory tools are not available'),
    `agent-safe MM-60 text expected, got: ${text}`,
  );
  // Agent-safe: no env var names, no config advice (same assertions as the
  // existing MM-60 test, re-applied here on the multi-user failure text).
  ok(!text.includes('MM_USER_ID'), 'error must not leak the MM_USER_ID env var name');
  ok(!/env/i.test(text), 'error must not mention env');
  ok(!text.includes('set '), 'error must not give config advice');
  ok(!text.includes('/') && !text.includes('.js'), 'error must not leak a path');
  ok(text.length < 200, 'error must be short, not stack-like');
});

test('teardown: drop mm_b80_eval, print db list AFTER, assert gone', async () => {
  await hostDb.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  ok(!dbsAfter.includes(DB_NAME), `${DB_NAME} must be gone after teardown`);
  await client.close();
});

// ── runner (sequential, exit 0/1) ───────────────────────────────────────────

(async () => {
  const scenario = process.argv[2];
  if (scenario) {
    // CHILD MODE: run one scenario, print machine-readable result lines.
    try {
      await runChildScenario(scenario);
    } catch (e) {
      console.error(`child error: ${e.message}`);
      process.exit(1);
    }
    return;
  }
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

// ── child scenario implementations ──────────────────────────────────────────

async function runChildScenario(scenario) {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  try {
    const db = client.db(DB_NAME);
    const store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
    await store.init();
    // Scenario-local seed: clear the users collection, then seed per scenario.
    await db.collection('users').deleteMany({});
    if (scenario === 'single') {
      await db.collection('users').insertOne({ _id: U1 });
    } else if (scenario === 'env' || scenario === 'multi') {
      await db.collection('users').insertMany([{ _id: U1 }, { _id: U2 }]);
    } else if (scenario !== 'zero') {
      throw new Error(`unknown scenario: ${scenario}`);
    }
    if (scenario === 'env') process.env.MM_USER_ID = U2;
    // Capture the resolver's stderr (operator-facing lines) without letting
    // it pollute the child's real stderr.
    const lines = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      lines.push(String(chunk));
      return true;
    };
    let id, id2;
    try {
      id = await mcpServer.resolveUserId({ store });
      id2 = await mcpServer.resolveUserId({ store }); // cache check
    } finally {
      process.stderr.write = origWrite;
    }
    console.log(`RESOLVED: ${id === null ? 'null' : String(id)}`);
    console.log(`RESOLVED2: ${id2 === null ? 'null' : String(id2)}`);
    console.log(`CAPTURED: ${JSON.stringify(lines)}`);
  } finally {
    await client.close();
  }
}
