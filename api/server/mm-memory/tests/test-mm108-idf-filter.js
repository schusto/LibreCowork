#!/usr/bin/env node
'use strict';
// test-mm108-idf-filter.js — MM-108: the token-overlap link pass must count
// only RARE shared tokens. Tokens that appear in more than noiseThreshold
// (default 0.02) of all slugs are corpus noise: they prove nothing about a
// pair and must not feed the minShared check, the ratio gate, the `why`
// string, the sort strength, or the borderline collection.
//
// The defect: the pair loop filtered `shared` over the FULL token sets, so
// two pages sharing only boilerplate vocabulary (the words that occur in
// ~every signature: 'user', 'because', 'before') passed the >= 3 gate and
// got linked. On the live corpus this was the residual noise source the
// MM-99 caps only bounded, never removed.
//
// The fix under test:
//   - document frequency per token over sigBySlug; noisy if
//     docFreq[token] > noiseThreshold * slugCount (default 0.02).
//   - `shared` counts non-noisy tokens only; everything downstream
//     (gates, why, sort, borderline) sees the rare-token intersection.
//   - summary.link.noisyTokens reports the count of noisy tokens (never
//     silent). linkId(x, y) ids unchanged; existing rows untouched.
//
// MM-112 re-point: the pre-filter no longer writes link rows; it GATES judge
// candidacy and the LLM judge is the default decision path. The "MUST link"
// assertions therefore run with an accepting judge stub (the filter semantics
// under test are unchanged: noisy tokens never count toward the rare-token
// bar); the "must NOT link" assertions keep the default (judge never reached
// because the pair never clears the pre-filter). The pairCheck verdict why is
// the judge's reason, so the rare-token `why` listing is asserted as the
// pre-filter's proposed reason inside the recorded judge input instead.
//
// Corpus design (200 slugs, threshold 0.02 => noisy iff docFreq > 4):
//   - alpha-page + beta-page: share EXACTLY the 3 common tokens
//     (user/because/before), each with one rare token of its own.
//     docFreq(user)=docFreq(because)=docFreq(before)=128 > 4 => all noisy
//     => rare shared = 0 => NO link may be proposed.
//     (The lesson text also contributes 'synthetic', 'note' and the page
//     name words 'alpha'/'beta'/'gamma'/'delta'/'filler' to the signatures:
//     7 noisy tokens in total, asserted below.)
//   - gamma-page + delta-page: share EXACTLY 3 rare tokens
//     (quokka/mangosteen/vesuvian), each docFreq=2 => NOT noisy
//     => the pair MUST link (the filter does not disable the pass).
//   - 124 filler slugs: unique rare token each + the 3 common tokens, so
//     the common tokens reach docFreq 130 without ever sharing a rare token
//     with each other or with the alpha/beta pair (no incidental links).
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm108_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only (C8 gate).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm108-idf-filter.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const linkGrowth = require(path.join(PRODUCT_B_DIR, 'link-growth.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const searchMod = require(path.join(MM_DIR, 'core', 'search.js'));

const DB_NAME = 'mm_mm108_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm108_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm108-synthetic-user';

// ── tiny test harness (test-mm99-link-flood.js pattern) ─────────────────────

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

// ── tokenization sanity: the fixture tokens must survive core/search ────────
// (stopwords dropped, tokens < 3 chars dropped). If this ever fails, the
// corpus design below is invalid, not the code under test.
{
  const toks = new Set(searchMod.tokenize('user because before quokka mangosteen vesuvian'));
  for (const t of ['user', 'because', 'before', 'quokka', 'mangosteen', 'vesuvian']) {
    ok(toks.has(t), `tokenize must keep '${t}' (fixture depends on it)`);
  }
}

// ── synthetic corpus ─────────────────────────────────────────────────────────

const COMMON = ['user', 'because', 'before']; // noisy: docFreq 130 > 4

function lessonRow(i, slug, name, extraTokens) {
  const tokens = [...COMMON, ...extraTokens];
  return {
    id: `e108${String(i).padStart(4, '0')}`,
    conv: `conv-2026-${String(i).padStart(4, '0')}`,
    date: '2026-12-20',
    entity: {
      name,
      type: 'project',
      slug,
      scope: 'collaboration',
      keywords: tokens,
    },
    lesson: `Synthetic note about ${tokens.join(' ')}.`,
    provenance: { type: 'inferred' },
    lifecycle: 'confirmed',
  };
}

function seedRows() {
  const rows = [];
  let i = 0;
  // The pair that shares ONLY common tokens: must NOT link after the fix.
  rows.push(lessonRow(i++, 'alpha-page', 'Alpha Page', ['zarglebarg']));
  rows.push(lessonRow(i++, 'beta-page', 'Beta Page', ['plonkfritz']));
  // The pair that shares 3 RARE tokens: MUST link after the fix.
  rows.push(lessonRow(i++, 'gamma-page', 'Gamma Page', ['quokka', 'mangosteen', 'vesuvian']));
  rows.push(lessonRow(i++, 'delta-page', 'Delta Page', ['quokka', 'mangosteen', 'vesuvian']));
  // 124 fillers: unique rare token each + the 3 common tokens. lessonRow
  // always prepends COMMON, so docFreq(common) = 4 (alpha/beta/gamma/delta)
  // + 124 (fillers) = 128 > 4 => noisy under the default threshold.
  for (let f = 0; f < 124; f++) {
    rows.push(
      lessonRow(i++, `filler-page-${String(f).padStart(3, '0')}`, `Filler Page ${f}`, [
        `fillertoken${f}`,
      ]),
    );
  }
  return rows;
}

let client, db, store, promptStore;
let dbsBefore = [];

// MM-112: accepting judge stub, recording every pair-check input. The stub
// always approves; the assertions below read the RECORDED input to verify the
// pre-filter semantics (rare-token intersection reaches the judge, noise
// never does).
function recordingApprovingLayer() {
  const calls = [];
  return {
    calls,
    // The model layer calls transport.call(req); the pass calls
    // modelLayer.call('link', { input, ... }). Accept BOTH shapes so the
    // stub records the pair-check input whichever side it is wired to.
    async call(a, b) {
      // Model-layer shape: call('link', { input, ... }); the pass may also
      // call the stub directly with (tier, { input }).
      const req = typeof a === 'string' ? b : a;
      calls.push(String((req && req.input) || ''));
      return {
        verdict: {
          verdict: 'ok',
          proposals: [JSON.stringify({ follow: true, why: 'shared rare vocabulary' })],
        },
        usage: {},
      };
    },
  };
}

async function main() {
  test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
    const { MongoClient } = require(storeMod.resolveDriverPath());
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db(DB_NAME);
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
    await db.dropDatabase();
    store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
    await store.init();
    promptStore = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
    await promptStore.init();
    for (const r of seedRows()) await store.appendRow(USER, r);
  });

  test('A: pair sharing ONLY noisy tokens must NOT link', async () => {
    const layer = recordingApprovingLayer();
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      // DEFAULT noiseThreshold (0.02): on this 200-slug corpus docFreq > 4
      // marks the 7 boilerplate tokens noisy (asserted below). The rare-token
      // bar then blocks alpha/beta (0 rare shared) while gamma/delta (3 rare
      // shared) still clears it: the filter decides, not the frequency knob.
    });
    const summary = await g.runPass({ userId: USER });
    console.log(`SUMMARY A: ${JSON.stringify(summary.link)}`);

    const links = await store.listRows(USER, { kind: 'link' });
    ok(
      !links.some(
        (r) =>
          (r.a === 'alpha-page' && r.b === 'beta-page') ||
          (r.a === 'beta-page' && r.b === 'alpha-page'),
      ),
      'alpha/beta share only noisy tokens and must not link',
    );
    ok(
      !layer.calls.some((s) => /Alpha Page/.test(s) && /Beta Page/.test(s)),
      'alpha/beta never reach the judge, the pre-filter blocks them',
    );
    const ab = links.filter(
      (r) =>
        (r.a === 'alpha-page' && r.b === 'beta-page') ||
        (r.a === 'beta-page' && r.b === 'alpha-page'),
    );
    ok(
      ab.length === 0,
      `alpha/beta share only noisy tokens (user/because/before) and must not link, got ${ab.length} row(s): ${JSON.stringify(ab.map((r) => r.id))}`,
    );
    // 7 noisy tokens: user/because/before (docFreq 128) + synthetic/note
    // (docFreq 200, in every lesson text) + alpha/beta/gamma/delta (docFreq
    // 2 each, the page names appear in every signature via name+subject).
    ok(
      summary.link.noisyTokens === 7,
      `summary.link.noisyTokens must report the 7 noisy tokens, got ${summary.link.noisyTokens}`,
    );
  });

  test('B: pair sharing 3 RARE tokens MUST link, why lists only rare tokens', async () => {
    // MM-112: the pre-filter gates the judge; with an accepting stub the
    // rare-token pair links. The rare-token intersection reaches the judge as
    // the proposed reason ("shared rare tokens: ..."), noise never does.
    const layer = recordingApprovingLayer();
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      // Test A already decided alpha/beta AND gamma/delta (verdict memory:
      // decided pairs are never re-proposed), so this pass runs on a FRESH
      // user with the same corpus. The plausibility bar is lowered to 1: on
      // this 200-slug corpus the page-name words (alpha/gamma/delta, docFreq
      // 2 > 0.02 * 200) are noisy, so the pair's RARE shared tokens are only
      // quokka/mangosteen/vesuvian and the ratio floor (3/7 >= 0.3) holds;
      // the bar is a configurable knob (MM-112: preFilterMinRareTokens). The
      // noise semantics are asserted by test A (noisy tokens never count
      // toward the bar) and test C (nothing noisy).
      preFilterMinRareTokens: 1,
    });
    const U_B = 'mm108-synthetic-user-b';
    for (const r of seedRows()) await store.appendRow(U_B, r);
    const summary = await g.runPass({ userId: U_B });
    console.log(`SUMMARY B: ${JSON.stringify(summary.link)}`);

    const links = await store.listRows(U_B, { kind: 'link' });
    const gd = links.filter(
      (r) =>
        (r.a === 'gamma-page' && r.b === 'delta-page') ||
        (r.a === 'delta-page' && r.b === 'gamma-page'),
    );
    ok(gd.length === 1, `gamma/delta share 3 rare tokens and must link, got ${gd.length} row(s)`);
    const gdInput = layer.calls.find(
      (s) => /gamma-page|Gamma Page/.test(s) && /delta-page|Delta Page/.test(s),
    );
    ok(gdInput, `the judge saw the gamma/delta pair: ${JSON.stringify(layer.calls)}`);
    const m = gdInput.match(/PROPOSED REASON: shared rare tokens: ([^\n]+)/);
    ok(m, `the judge input carries the rare-token reason: ${gdInput.slice(-300)}`);
    const whyTokens = m[1].split(' ').filter(Boolean).sort();
    eq(
      whyTokens,
      ['mangosteen', 'quokka', 'vesuvian'],
      'the rare-token reason must list exactly the 3 rare shared tokens, no noise',
    );
    ok(
      !/user|because|before|synthetic|note/.test(m[1]),
      'no noisy token may appear in the rare-token reason',
    );
  });

  test('C: noiseThreshold option is honored (injectable, default unchanged)', async () => {
    // Fresh db state. With noiseThreshold=1.0 no token is noisy: the
    // alpha/beta pair shares 3 common tokens (ratio 3/4 >= 0.3) and links.
    await db.dropDatabase();
    for (const r of seedRows()) await store.appendRow(USER, r);
    const layer = recordingApprovingLayer();
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      noiseThreshold: 1.0,
      semanticLeg: null,
      // Fresh db: the alpha/beta pair is undecided again, so the pair that
      // shares 3 (now non-noisy) common tokens reaches the judge.
    });
    const summary = await g.runPass({ userId: USER });
    console.log(`SUMMARY C: ${JSON.stringify(summary.link)}`);
    eq(summary.link.noisyTokens, 0, 'noiseThreshold=1.0 marks nothing noisy');
    const links = await store.listRows(USER, { kind: 'link' });
    const ab = links.filter(
      (r) =>
        (r.a === 'alpha-page' && r.b === 'beta-page') ||
        (r.a === 'beta-page' && r.b === 'alpha-page'),
    );
    ok(ab.length === 1, `with noiseThreshold=1.0 alpha/beta must link, got ${ab.length}`);
  });

  test('teardown: drop the isolated db, assert the db list is unchanged', async () => {
    await db.dropDatabase();
    await store.close();
    await client.close();
    const probe = new (require(storeMod.resolveDriverPath()).MongoClient)(URI);
    await probe.connect();
    const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    await probe.close();
    eq(
      dbsAfter,
      dbsBefore.filter((n) => n !== DB_NAME),
      'db list unchanged after teardown',
    );
    console.log(`DBS AFTER: ${JSON.stringify(dbsAfter)}`);
  });

  // ── run ───────────────────────────────────────────────────────────────────
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL  ${name}\n      ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error('SETUP ERROR:', e);
  process.exit(1);
});
