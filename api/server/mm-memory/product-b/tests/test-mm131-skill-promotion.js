#!/usr/bin/env node
'use strict';
// test-mm131-skill-promotion.js — MM-131: the skill-promotion pass (port of
// the old consolidate Phase 6). Surfaces under test:
//   1. Maturity bar: a task-type page clearing minSources (4) AND
//      minRetrospective (2 live facts) IS drafted; a below-bar page is NOT.
//   2. Draft artifact: <outDir>/<slug>/SKILL.md with the DRAFT header, and
//      the full text riding in the summary (stdout retrieval without
//      docker cp).
//   3. Checkpoint semantics (reference, verbatim): drafted + skipped consume
//      the checkpoint (no re-draft until sources grow by minSourcesDelta);
//      invalid drafts do NOT consume it (retried next run).
//   4. SKIP: outcome — model declines, checkpoint updated, no file.
//   5. dryRun: reports what WOULD happen, writes no files, no state.
//   6. Visible degradation: missing prompt store is a degraded summary,
//      never a silent success.
//   7. looksLikeValidSkill: the reference guard's true/false cases.
//   8. mm-admin surface: parseFlags accepts --out (both forms); the
//      skillCandidates core is exported.
//
// Stubs only: stub modelLayer (canned text keyed by page slug), stub prompt
// store returning the real prompts/skill-promotion.txt text.
//
// DATA SAFETY (binding): isolated db mm_mm131_skillpromo only (guard
// regex), dropped in teardown with the database list asserted before/after.
// Synthetic data only. NEVER mm_memory_test.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm131-skill-promotion.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const {
  createSkillPromotion,
  looksLikeValidSkill,
  STATE_COLLECTION,
} = require(path.join(PRODUCT_B_DIR, 'skill-promotion.js'));
const admin = require(path.join(MM_DIR, 'scripts', 'mm-admin.js'));

const DB_NAME = 'mm_mm131_skillpromo';
assert(/^mm_mm131_skillpromo$/.test(DB_NAME), 'test db name must match the isolation guard');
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

const USER = 'mm131-user';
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

// Stub modelLayer: the exact interface skill-promotion.js uses
// (modelLayer.call('link', { input, userId, promptHash, promptText }) ->
// { verdict: { text } }). Responses keyed by page slug, read from the
// `Page slug: <slug>` line of the input.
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
      return { verdict: { verdict: 'ok', text } };
    },
  };
}

// Stub prompt store: the two methods skill-promotion.js requires.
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

// ── lifecycle: connect, guard, drop ─────────────────────────────────────────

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
  // Start from a clean slate.
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm131-'));
});

test('seed: one mature task-type page + one below-bar page', async () => {
  await s.upsertPage(USER, taskTypePage('mature-method'));
  // Below the sources bar (2 < 4): must never be drafted.
  await s.upsertPage(USER, taskTypePage('young-method', { sources: 2 }));
});

// ── 1. maturity bar: drafted vs not ─────────────────────────────────────────

test('mature page is drafted; below-bar page is not', async () => {
  const model = stubModelLayer({});
  const promotion = createSkillPromotion({
    store: s,
    modelLayer: model,
    promptStore: stubPromptStore(),
  });
  const summary = await promotion.runPass({ userId: USER, outDir });
  eq(summary.drafted, 1, 'exactly one draft');
  eq(summary.declined, 0);
  eq(summary.invalid, 0);
  eq(summary.errors, 0);
  ok(!summary.degraded, 'not degraded');
  eq(summary.candidates.length, 1);
  const c = summary.candidates[0];
  eq(c.slug, 'mature-method');
  eq(c.outcome, 'drafted');
  eq(c.sources, 5);
  eq(c.factCount, 2);
  // The draft file exists with the DRAFT header and frontmatter.
  const filePath = path.join(outDir, 'mature-method', 'SKILL.md');
  ok(fs.existsSync(filePath), 'SKILL.md exists');
  const text = fs.readFileSync(filePath, 'utf8');
  ok(text.startsWith('<!-- DRAFT'), 'DRAFT header first');
  ok(text.includes('MM page projection'), 'header names the MM page projection');
  ok(text.includes('---'), 'frontmatter present');
  ok(text.includes('name: example-skill'), 'frontmatter name');
  // The full text rides in the summary (stdout retrieval).
  eq(c.text, text);
  eq(c.draftPath, filePath);
  // The below-bar page was never even a candidate.
  ok(
    !fs.existsSync(path.join(outDir, 'young-method', 'SKILL.md')),
    'below-bar page not drafted',
  );
  ok(
    summary.candidates.every((x) => x.slug !== 'young-method'),
    'below-bar page not a candidate',
  );
});

// ── 2. checkpoint consumption: no re-draft without growth ──────────────────

test('re-run with unchanged sources drafts nothing (checkpoint consumed)', async () => {
  const model = stubModelLayer({});
  const promotion = createSkillPromotion({
    store: s,
    modelLayer: model,
    promptStore: stubPromptStore(),
  });
  const summary = await promotion.runPass({ userId: USER, outDir });
  eq(summary.candidates.length, 0, 'no candidates on the second run');
  eq(model.calls.length, 0, 'no model calls on the second run');
  // The state doc exists with the drafted checkpoint.
  const stateDoc = await db.collection(STATE_COLLECTION).findOne({
    userId: USER,
    slug: 'mature-method',
  });
  ok(stateDoc, 'state doc exists');
  eq(stateDoc.status, 'drafted');
  eq(stateDoc.lastCheckedSources, 5);
});

// ── 3. SKIP handling ────────────────────────────────────────────────────────

test('SKIP: checkpoint updated, no file, no re-draft', async () => {
  // A second mature page that the model declines.
  await s.upsertPage(USER, taskTypePage('declined-method'));
  const model = stubModelLayer({ 'declined-method': 'SKIP: too little distilled learning' });
  const promotion = createSkillPromotion({
    store: s,
    modelLayer: model,
    promptStore: stubPromptStore(),
  });
  const summary = await promotion.runPass({ userId: USER, outDir });
  eq(summary.declined, 1);
  const c = summary.candidates.find((x) => x.slug === 'declined-method');
  ok(c, 'declined candidate reported');
  eq(c.outcome, 'skipped');
  ok(!fs.existsSync(path.join(outDir, 'declined-method', 'SKILL.md')), 'no file written');
  // Second run: the SKIP checkpoint is consumed (delta 0 < 2).
  const summary2 = await promotion.runPass({ userId: USER, outDir });
  eq(summary2.candidates.length, 0, 'skipped page not re-drafted');
});

// ── 4. invalid draft: NO checkpoint, retried next run ───────────────────────

test('invalid draft does not consume the checkpoint; retried next run', async () => {
  await s.upsertPage(USER, taskTypePage('flaky-method'));
  const model = stubModelLayer({ 'flaky-method': 'Sorry, I cannot help with that.' });
  const promotion = createSkillPromotion({
    store: s,
    modelLayer: model,
    promptStore: stubPromptStore(),
  });
  const summary = await promotion.runPass({ userId: USER, outDir });
  eq(summary.invalid, 1);
  const c = summary.candidates.find((x) => x.slug === 'flaky-method');
  eq(c.outcome, 'invalid');
  ok(!fs.existsSync(path.join(outDir, 'flaky-method', 'SKILL.md')), 'no file written');
  const stateDoc = await db.collection(STATE_COLLECTION).findOne({
    userId: USER,
    slug: 'flaky-method',
  });
  ok(!stateDoc, 'no checkpoint on invalid draft');
  // Second run with a good model answer: the page IS a candidate again.
  const model2 = stubModelLayer({ 'flaky-method': VALID_DRAFT });
  const promotion2 = createSkillPromotion({
    store: s,
    modelLayer: model2,
    promptStore: stubPromptStore(),
  });
  const summary2 = await promotion2.runPass({ userId: USER, outDir });
  const c2 = summary2.candidates.find((x) => x.slug === 'flaky-method');
  ok(c2 && c2.outcome === 'drafted', 'retried and drafted on the second run');
});

// ── 5. dryRun: reports, writes nothing ──────────────────────────────────────

test('dryRun writes no files and no state', async () => {
  await s.upsertPage(USER, taskTypePage('dry-method'));
  const model = stubModelLayer({ 'dry-method': VALID_DRAFT });
  const promotion = createSkillPromotion({
    store: s,
    modelLayer: model,
    promptStore: stubPromptStore(),
  });
  const summary = await promotion.runPass({ userId: USER, outDir, dryRun: true });
  eq(summary.drafted, 1, 'dry run reports the draft it would write');
  ok(!fs.existsSync(path.join(outDir, 'dry-method', 'SKILL.md')), 'no file written');
  const stateDoc = await db.collection(STATE_COLLECTION).findOne({
    userId: USER,
    slug: 'dry-method',
  });
  ok(!stateDoc, 'no state written');
});

// ── 6. visible degradation ──────────────────────────────────────────────────

test('missing prompt store: degraded summary, never a silent success', async () => {
  const model = stubModelLayer({});
  const promotion = createSkillPromotion({ store: s, modelLayer: model, promptStore: null });
  const summary = await promotion.runPass({ userId: USER, outDir });
  ok(summary.degraded, 'degraded flagged');
  eq(summary.drafted, 0);
  eq(summary.candidates.length, 0);
});

// ── 7. looksLikeValidSkill (reference guard) ────────────────────────────────

test('looksLikeValidSkill: true/false cases', () => {
  ok(looksLikeValidSkill(VALID_DRAFT), 'valid draft true');
  ok(!looksLikeValidSkill('Just prose, no frontmatter.'), 'prose false');
  ok(
    !looksLikeValidSkill('---\nname: x\ndescription: y\nversion: 1'),
    'unclosed frontmatter false',
  );
  ok(
    !looksLikeValidSkill('---\nname: x\ndescription: y\n---\nbody'),
    'missing version false',
  );
  ok(!looksLikeValidSkill(''), 'empty false');
  ok(!looksLikeValidSkill(null), 'null false');
});

// ── 8. mm-admin surface ─────────────────────────────────────────────────────

test('mm-admin: parseFlags accepts --out (both forms); core exported', () => {
  const flags = admin.parseFlags(['--user', 'u1', '--out', '/tmp/x', '--dry-run']);
  eq(flags.user, 'u1');
  eq(flags.out, '/tmp/x');
  eq(flags.dryRun, true);
  const flags2 = admin.parseFlags(['--out=/tmp/y']);
  eq(flags2.out, '/tmp/y', '--out=value form (MM-112 discipline)');
  ok(typeof admin.skillCandidates === 'function', 'skillCandidates exported');
});

// ── teardown: drop, assert db list identical ────────────────────────────────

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
