#!/usr/bin/env node
'use strict';
// test-default-prompts.js — acceptance tests for the file-backed default
// prompts (MM card BE-6 / MM-44): product-b/admin-defaults.js loads the three
// slot defaults from product-b/prompts/*.txt, and a deployment config may
// override per-slot texts (memory.mm.prompts from librechat.yaml).
//
// Precedence under test: a non-empty override string from config WINS over
// the file default for that slot; absent/empty override falls to the file.
// Missing or empty prompt files must fail LOUDLY at load, naming the file.
//
// DATA SAFETY (binding): the store tests run ONLY against the isolated
// database mm_b44_eval. The db is dropped in the teardown test and the
// database list is printed before/after to prove the live Mongo is untouched.
// The loader tests touch only a temp directory under os.tmpdir().
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/product-b/tests/test-default-prompts.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const PROMPTS_DIR = path.join(PRODUCT_B_DIR, 'prompts');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const defaultsMod = require(path.join(PRODUCT_B_DIR, 'admin-defaults.js'));

const DB_NAME = 'mm_b44_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b44_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const SLOTS = [
  'memory-extraction',
  'agent-improvement',
  'personal-learning',
  'link-judge',
  'skill-promotion',
]; // MM-90 adds link-judge; MM-131 adds skill-promotion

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

// ── temp prompts-dir helper ──────────────────────────────────────────────────

let tmpDir = null;
function makePromptsDir(files) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-be6-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(tmpDir, name), content);
  }
  return tmpDir;
}
function cleanupTmp() {
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
}
function fullFiles(overrides) {
  const out = {};
  for (const slot of SLOTS) out[`${slot}.txt`] = `FILE DEFAULT FOR ${slot}`;
  return Object.assign(out, overrides || {});
}

// ── loader: files are the source of truth ───────────────────────────────────

test('loader: defaults load from the prompts/ text files, content equals file text', () => {
  const dir = makePromptsDir(fullFiles());
  const loaded = defaultsMod.loadDefaults({ promptsDir: dir });
  for (const slot of SLOTS) {
    const expected = fs.readFileSync(path.join(dir, `${slot}.txt`), 'utf8');
    eq(loaded[slot], expected, `${slot}: loaded text equals file content verbatim`);
  }
  cleanupTmp();
});

test('loader: the shipped prompts/ dir loads and matches the frozen ADMIN_DEFAULT_PROMPTS', () => {
  const loaded = defaultsMod.loadDefaults({ promptsDir: PROMPTS_DIR });
  eq(Object.keys(loaded).sort(), [...SLOTS].sort(), 'exactly the registered slots');
  for (const slot of SLOTS) {
    eq(
      loaded[slot],
      defaultsMod.ADMIN_DEFAULT_PROMPTS[slot],
      `${slot}: shipped file matches module export`,
    );
    ok(loaded[slot].length > 100, `${slot}: non-empty default text`);
  }
});

test('loader: cache busting — busted reload reflects a changed file', () => {
  const dir = makePromptsDir(fullFiles());
  const a = defaultsMod.loadDefaults({ promptsDir: dir });
  fs.writeFileSync(path.join(dir, 'memory-extraction.txt'), 'CHANGED TEXT');
  const b = defaultsMod.loadDefaults({ promptsDir: dir });
  eq(a['memory-extraction'], 'FILE DEFAULT FOR memory-extraction', 'first load cached');
  eq(b['memory-extraction'], 'CHANGED TEXT', 'busted reload sees the new file');
  cleanupTmp();
});

// ── loader: loud failure modes ───────────────────────────────────────────────

test('loader: a missing file throws naming the file', () => {
  const files = fullFiles();
  delete files['agent-improvement.txt'];
  const dir = makePromptsDir(files);
  let err = null;
  try {
    defaultsMod.loadDefaults({ promptsDir: dir });
  } catch (e) {
    err = e;
  }
  ok(err, 'expected a throw on missing file');
  ok(
    /agent-improvement\.txt/.test(err.message),
    `error names the missing file (got: ${err && err.message})`,
  );
  cleanupTmp();
});

test('loader: an empty file throws naming the file', () => {
  const dir = makePromptsDir(fullFiles({ 'personal-learning.txt': '   \n\n' }));
  let err = null;
  try {
    defaultsMod.loadDefaults({ promptsDir: dir });
  } catch (e) {
    err = e;
  }
  ok(err, 'expected a throw on empty file');
  ok(
    /personal-learning\.txt/.test(err.message),
    `error names the empty file (got: ${err && err.message})`,
  );
  cleanupTmp();
});

// ── precedence: config override wins per slot ────────────────────────────────

test('precedence: a non-empty config override WINS for its slot; others fall to files', () => {
  const dir = makePromptsDir(fullFiles());
  const merged = defaultsMod.loadDefaults({
    promptsDir: dir,
    overrides: { 'agent-improvement': 'YAML OVERRIDE TEXT' },
  });
  eq(merged['agent-improvement'], 'YAML OVERRIDE TEXT', 'override wins for its slot');
  eq(merged['memory-extraction'], 'FILE DEFAULT FOR memory-extraction', 'other slot falls to file');
  eq(merged['personal-learning'], 'FILE DEFAULT FOR personal-learning', 'other slot falls to file');
  cleanupTmp();
});

test('precedence: absent and empty/whitespace overrides fall through to the file default', () => {
  const dir = makePromptsDir(fullFiles());
  const merged = defaultsMod.loadDefaults({
    promptsDir: dir,
    overrides: {
      'memory-extraction': '',
      'agent-improvement': '   ',
      'personal-learning': undefined,
    },
  });
  for (const slot of SLOTS) {
    eq(merged[slot], `FILE DEFAULT FOR ${slot}`, `${slot}: empty/absent override falls to file`);
  }
  cleanupTmp();
});

// ── prompt-store integration: config overrides seed and resolve ─────────────

let client,
  db,
  dbsBefore = [];

test('connect to live Mongo and record db list BEFORE', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
});

test('prompt-store: config defaults override the seed text for one slot only', async () => {
  const dir = makePromptsDir(fullFiles());
  const ps = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    promptsDir: dir, // injected so the non-overridden slot reads the temp file
    config: { defaults: { 'agent-improvement': 'YAML OVERRIDE TEXT' } },
  });
  await ps.init();
  const cur = await ps.getCurrentPrompt('be6-user', 'agent-improvement');
  eq(cur.text, 'YAML OVERRIDE TEXT', 'effective text is the config override');
  const hist = await ps.getHistory('be6-user', 'agent-improvement');
  eq(hist.length, 1);
  eq(hist[0].text, 'YAML OVERRIDE TEXT', 'seeded first revision carries the override');
  eq(hist[0].createdBy, 'seed', 'seeded row keeps createdBy seed');
  // Second user, same store: the other slot seeds from the config-merged
  // defaults (file text for the non-overridden slot). A separate user is
  // used because the seed rows are written once and never rewritten.
  const other = await ps.getCurrentPrompt('be6-user-2', 'memory-extraction');
  eq(other.text, 'FILE DEFAULT FOR memory-extraction', 'other slot seeds from its file');
  cleanupTmp();
});

test('prompt-store: with no config defaults the store seeds from the shipped files', async () => {
  const ps = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
  await ps.init();
  const cur = await ps.getCurrentPrompt('be6-plain-user', 'personal-learning');
  eq(
    cur.text,
    defaultsMod.ADMIN_DEFAULT_PROMPTS['personal-learning'],
    'seeded text is the shipped file default',
  );
});

// ── teardown ─────────────────────────────────────────────────────────────────

test('teardown: drop mm_b44_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b44_eval is gone');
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
