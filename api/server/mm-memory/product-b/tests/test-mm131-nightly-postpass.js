#!/usr/bin/env node
'use strict';
// test-mm131-nightly-postpass.js — MM-131 follow-up (Erik ruling
// 2026-12-18): the skill-promotion pass runs at the END of the nightly
// session. Surfaces under test:
//   1. Default off: a nightly run records summary.skillPromotion
//      { enabled: false, reason } and touches nothing.
//   2. Enabled (memory.mm.skillPromotion.enabled === true): the post-pass
//      runs per user at the end of runPass; a mature task-type page IS
//      drafted to the yaml outDir; the summary carries the counts and the
//      draft paths (the full text stays on the mm-admin retrieval path).
//   3. Failure policy: a throwing skill-promotion pass is recorded in
//      summary.skillPromotion as { error } and NEVER fails the run
//      (Erik ruling: the nightly ingestion result is unaffected).
//   4. The outDir knob: the yaml outDir is where drafts land.
//
// Stubs only: stub modelLayer (canned draft text keyed by page slug),
// stub prompt store (the real prompts/skill-promotion.txt), stub ingest
// adapter whose readConversations THROWS (conversation ingest must not be
// touched by this test; the post-pass runs on an empty conversation set).
//
// DATA SAFETY (binding): isolated db mm_mm131_nightly only (guard regex),
// dropped in teardown with the database list asserted before/after.
// Synthetic data only. NEVER mm_memory_test.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm131-nightly-postpass.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
const { STATE_COLLECTION } = require(path.join(PRODUCT_B_DIR, 'skill-promotion.js'));

const DB_NAME = 'mm_mm131_nightly';
assert(/^mm_mm131_nightly$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── tiny harness (same shape as test-mm138-relink-pass.js) ──────────────────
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

// ── fixtures ────────────────────────────────────────────────────────────────

const USER = 'mm131-nightly-user';
const REAL_PROMPT = fs.readFileSync(
  path.join(PRODUCT_B_DIR, 'prompts', 'skill-promotion.txt'),
  'utf8',
);

// Contract-valid page projection (same field set as test-store.js's page()).
function taskTypePage(slug, over) {
  return Object.assign(
    {
      slug,
      name: slug
        .split('-')
        .map((w) => w[0].toUpperCase() + w.slice(1))
        .join(' '),
      scope: 'collaboration',
      type: 'task-type',
      status: 'active',
      facts: [
        { text: `First synthesized fact for ${slug}.`, provenance: { type: 'inferred' } },
        { text: `Second synthesized fact for ${slug}.`, provenance: { type: 'inferred' } },
      ],
      see_also: [],
      sources: 5,
      fact_count: 2,
      front_matter: {
        title: slug,
        scope: 'collaboration',
        links: [],
      },
    },
    over || {},
  );
}

// A valid SKILL.md draft (passes looksLikeValidSkill).
const VALID_DRAFT = [
  '---',
  'name: example-skill',
  'description: A synthetic skill for the regression test.',
  'version: 1',
  '---',
  '',
  '# Example Skill',
  '',
  'Steps: one, two, three.',
].join('\n');

// ── stubs ───────────────────────────────────────────────────────────────────

// Stub modelLayer: skill-promotion calls modelLayer.call('link', ...) and
// reads verdict.text. Responses keyed by page slug from the input.
function stubModelLayer(responses) {
  const calls = [];
  return {
    calls,
    async call(tier, req) {
      calls.push({ tier, input: String((req && req.input) || '') });
      const m = /Page slug: ([^\n]+)/.exec(String(req && req.input));
      const slug = m ? m[1] : '';
      const text = Object.prototype.hasOwnProperty.call(responses, slug)
        ? responses[slug]
        : VALID_DRAFT;
      return { verdict: { verdict: 'ok', text }, usage: {} };
    },
  };
}

// Stub prompt store: the two methods skill-promotion requires.
function stubPromptStore() {
  return {
    async getEffectiveText(userId, slot) {
      ok(slot === 'skill-promotion', `unexpected slot ${slot}`);
      return REAL_PROMPT;
    },
    async promptHash(userId, slot) {
      return crypto.createHash('sha256').update(REAL_PROMPT).digest('hex');
    },
  };
}

// Stub ingest adapter: listUserIds works; readConversations THROWS (the
// post-pass must not touch conversation ingest).
function stubAdapter(userIds) {
  return {
    async listUserIds() {
      return userIds;
    },
    async readConversations() {
      throw new Error('MM-131 nightly violation: readConversations must not be called');
    },
  };
}

// ── lifecycle ───────────────────────────────────────────────────────────────

let client, db, s;
let dbsBefore = [];
let outDir = null;

test('connect to live Mongo and record db list BEFORE', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm131-nightly-'));
});

test('seed: one mature task-type page', async () => {
  await s.upsertPage(USER, taskTypePage('nightly-method'));
});

// ── 1. default off ──────────────────────────────────────────────────────────

test('default off: summary records enabled:false, nothing drafted', async () => {
  const loop = createIngestionLoop({
    store: s,
    modelLayer: stubModelLayer({}),
    ingestAdapter: stubAdapter([USER]),
    promptStore: stubPromptStore(),
    config: { memory: { mm: {} } },
  });
  const summary = await loop.runPass({ userId: USER });
  ok(summary.skillPromotion, 'summary.skillPromotion present');
  eq(summary.skillPromotion.enabled, false);
  ok(
    String(summary.skillPromotion.reason).includes('memory.mm.skillPromotion.enabled'),
    'reason names the knob',
  );
  ok(!fs.existsSync(path.join(outDir, 'nightly-method', 'SKILL.md')), 'nothing drafted');
});

// ── 2. enabled: drafts at the end of the nightly ────────────────────────────

test('enabled: the post-pass drafts at the end of the nightly run', async () => {
  const loop = createIngestionLoop({
    store: s,
    modelLayer: stubModelLayer({}),
    ingestAdapter: stubAdapter([USER]),
    promptStore: stubPromptStore(),
    config: {
      memory: {
        mm: {
          skillPromotion: { enabled: true, outDir },
        },
      },
    },
  });
  const summary = await loop.runPass({ userId: USER });
  ok(Array.isArray(summary.skillPromotion), 'summary.skillPromotion is the per-user array');
  eq(summary.skillPromotion.length, 1);
  const entry = summary.skillPromotion[0];
  eq(entry.userId, USER);
  eq(entry.drafted, 1, 'one draft');
  eq(entry.declined, 0);
  eq(entry.invalid, 0);
  eq(entry.errors, 0);
  eq(entry.outDir, outDir);
  eq(entry.degraded, null);
  eq(entry.drafts, [{ slug: 'nightly-method', draftPath: path.join(outDir, 'nightly-method', 'SKILL.md') }]);
  // The draft file exists with the DRAFT header.
  const filePath = path.join(outDir, 'nightly-method', 'SKILL.md');
  ok(fs.existsSync(filePath), 'SKILL.md exists');
  const text = fs.readFileSync(filePath, 'utf8');
  ok(text.startsWith('<!-- DRAFT'), 'DRAFT header first');
  // The state checkpoint is persisted.
  const stateDoc = await db.collection(STATE_COLLECTION).findOne({
    userId: USER,
    slug: 'nightly-method',
  });
  ok(stateDoc, 'state doc exists');
  eq(stateDoc.status, 'drafted');
  // Second nightly: the checkpoint is consumed, no re-draft.
  const summary2 = await loop.runPass({ userId: USER });
  eq(summary2.skillPromotion[0].drafted, 0, 'no re-draft without sources growth');
});

// ── 3. failure policy: never fails the nightly ──────────────────────────────

test('a throwing skill-promotion pass is recorded and never fails the run', async () => {
  await s.upsertPage(USER, taskTypePage('boom-method'));
  const loop = createIngestionLoop({
    store: s,
    modelLayer: stubModelLayer({}),
    ingestAdapter: stubAdapter([USER]),
    promptStore: stubPromptStore(),
    config: {
      memory: {
        mm: {
          skillPromotion: { enabled: true, outDir },
        },
      },
    },
    passes: {
      // Inject a pass whose runPass throws: the nightly must swallow it.
      skillPromotionPass: {
        async runPass() {
          throw new Error('synthetic promotion failure');
        },
      },
    },
  });
  const summary = await loop.runPass({ userId: USER });
  ok(Array.isArray(summary.skillPromotion), 'summary.skillPromotion present');
  const entry = summary.skillPromotion.find((e) => e.userId === USER);
  ok(entry, 'per-user entry present');
  ok(String(entry.error).includes('synthetic promotion failure'), 'error recorded');
  // The run itself completed: the ingestion summary is intact.
  ok(Array.isArray(summary.users), 'ingestion summary intact');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop the test db; live Mongo untouched', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  eq(dbsAfter, dbsBefore, 'db list identical before/after');
  fs.rmSync(outDir, { recursive: true, force: true });
  await client.close();
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL  ${name}\n      ${e && e.message ? e.message : e}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exitCode = failures ? 1 : 0;
})();
