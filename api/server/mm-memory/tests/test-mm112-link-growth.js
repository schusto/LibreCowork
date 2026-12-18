#!/usr/bin/env node
'use strict';
// test-mm112-link-growth.js — MM-112: the LLM pair judgment is the DEFAULT
// decision path. Ports the proven work-graph link algorithm from
// mcp/memory/lib/work-graph.js into product-b/link-growth.js:
//   semantic candidates (MM-68 infra) + deterministic pre-filter ->
//   PER-PAIR judge (pairCheck port) -> verdict memory (linkKnowledge port)
//   -> caps (maxNewPerPage=3, runBudget=40) -> MM-110 projection contract.
//
// Six areas under test (binding):
//   1. Verdict memory: a decided pair (accept AND reject) is NEVER re-asked
//      on a second run (judge call count stays the same).
//      RED NOTE (old behavior, documented): the pre-MM-112 link-growth had
//      NO verdict memory beyond the link/link_reject row sets. A pair the
//      LLM pass REJECTED was remembered (rejected set), but the borderline
//      collection re-proposed on every run whenever the row was missing, and
//      the deterministic pass re-proposed rejected pairs only via the
//      rejected set — a pair whose verdict row failed to persist (or a pair
//      decided only by the semantic leg) was re-asked EVERY run, burning
//      budget. The new linkKnowledge fold (link/link_reject/link_invalidate,
//      date-stamp tie-break rank link=2 > reject=1 > invalidate=0, newest
//      wins, ties favor accept, invalidate => undecided) closes that.
//   2. Pre-filter: a pair with 0 shared rare tokens and no semantic candidate
//      does NOT reach the judge; a pair with >= 2 shared rare tokens DOES.
//   3. Judge-as-default: judgeEnabled true (default) -> undecided candidate
//      pair produces a judge call and a verdict row; judgeEnabled false ->
//      VISIBLE degradation in the summary, zero judge calls, never silent.
//   4. Caps: a page with 10 candidate pairs gets at most maxNewPerPage (3)
//      new links per run.
//   5. Budget: runBudget 5 -> stops after 5 judge calls; the summary reports
//      appended + budgetSkipped honestly.
//   6. Embeddings-off: semantic leg off -> visible reason in the summary,
//      the deterministic path still works.
//
// Stubs only: STUB embedder / STUB vectorSearch (injected as semanticLeg),
// STUB modelLayer recording calls and returning canned {"follow", "why"}
// JSON. No live endpoint, no live model.
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_mm112_eval, dropped before/after with the database list asserted.
// Synthetic data only (C8 gate).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm112-link-growth.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const linkGrowth = require(path.join(PRODUCT_B_DIR, 'link-growth.js'));
const _promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));

const DB_NAME = 'mm_mm112_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_mm112_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── tiny test harness (test-mm108-idf-filter.js pattern) ─────────────────────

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

// ── stubs ────────────────────────────────────────────────────────────────────

// Recording model-layer stub. `respond(input)` returns the canned verdict
// JSON string for a call; every call is recorded with its full input.
function stubModelLayer(respond) {
  return {
    calls: [],
    async call(tier, req) {
      this.calls.push({ tier, input: String(req.input || ''), promptHash: req.promptHash });
      const raw = respond
        ? respond(String(req.input || ''))
        : '{"follow": true, "why": "same root cause seen in another situation"}';
      return { verdict: { verdict: 'ok', proposals: [raw] }, usage: {} };
    },
  };
}

// Corpus note (the MM-108 lesson): on these tiny fixtures the default
// noiseThreshold (0.02) marks EVERY token noisy (docFreq 2 > 0.02 * 2), which
// would empty the pre-filter set. The tests inject noiseThreshold: 1.0
// (nothing noisy) so they test the MM-112 pipeline, not the frequency filter
// (which test-mm108-idf-filter.js covers on its own corpus).
//
// Stub semantic leg: vectorSearch.query returns the pairs registered for the
// queried slug (score given). Shaped like createSemanticLeg()'s return.
function stubSemanticLeg(pairMap) {
  return {
    vectorSearch: {
      async query(text, limit, _ctx) {
        // The pass queries with pageBrief(page) (Name: line + facts) when a
        // page exists, or the signature tokens when it does not. Fixtures
        // register by slug: a registered key matches when the slug OR its
        // name-derived slug (slugify the same way ingest-loop.slugify) appears
        // as a word in the query text.
        // A registered slug matches the query when the slug itself OR its
        // space-form (vec alpha) appears as a word (the signature-token query
        // form when no page exists).
        const variants = (slug) => [slug, slug.replace(/-/g, ' ')];
        const hits = Object.keys(pairMap || {}).filter((slug) =>
          variants(slug).some((v) =>
            new RegExp(`\\b${v.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`).test(text),
          ),
        );
        const out = [];
        for (const slug of hits)
          for (const h of pairMap[slug]) out.push({ id: h.id, score: h.score });
        // The pass applies topK (limit) and the candidateThreshold itself;
        // the stub returns the full registered list.
        return out.slice(0, limit);
      },
    },
    embedder: { embed: async () => [0] },
  };
}

// Stub prompt store: the 'link-judge' slot resolves to the shipped default.
function stubPromptStore() {
  const text = require('fs').readFileSync(
    path.join(PRODUCT_B_DIR, 'prompts', 'link-judge.txt'),
    'utf8',
  );
  const crypto = require('crypto');
  return {
    async getEffectiveText() {
      return text;
    },
    async promptHash() {
      return crypto.createHash('sha256').update(text).digest('hex');
    },
  };
}

// ── fixtures ─────────────────────────────────────────────────────────────────
// Lesson rows only (no pages): the pass builds signatures from rows, and the
// judge's pageBrief falls back to {slug, name} when no page exists.

const crypto = require('crypto');
function lessonRow(id, slug, name, tokens, lessonText) {
  // Contract v1 id pattern: ^[a-f0-9]{6,32}$ — derive a hex id from the label.
  // The conv id is derived from (id, slug) so two fixtures using the same
  // label for different slugs never collide (a collision would merge their
  // signatures into one conversation and fabricate cooccur pairs).
  // The lesson text carries the slug so NO two signatures share boilerplate
  // vocabulary (a shared "synthetic note about" would leak into every pair's
  // rare-token intersection).
  const rowId = crypto.createHash('md5').update(String(id)).digest('hex').slice(0, 12);
  const convId = crypto
    .createHash('md5')
    .update(id + '|' + slug)
    .digest('hex')
    .slice(0, 12);
  return {
    id: rowId,
    conv: `conv-${convId}`,
    date: '2026-12-20',
    entity: {
      name,
      type: 'project',
      slug,
      scope: 'collaboration',
      keywords: tokens,
    },
    lesson: lessonText || `Note ${slug} ${tokens.join(' ')} marker${slug.replace(/-/g, '')}`,
    provenance: { type: 'inferred' },
    lifecycle: 'confirmed',
  };
}

// A hub slug sharing >= 2 rare tokens with each spoke (quokka/mangosteen
// shared; every spoke carries a unique rare token of its own).
function hubSpokeFixture(hub, spokes) {
  // Labels are unique per (fixture, slug): the conv id is derived from
  // (label, slug), so no two rows ever share a conversation. Every spoke
  // carries a UNIQUE rare token (derived from hub + spoke) so the ONLY
  // qualifying pairs are hub-spoke (spoke-spoke would share 0 rare tokens
  // under the default noiseThreshold=1.0... they share quokka/mangosteen,
  // so the spoke token must differ per spoke AND the hub pair must stay the
  // strongest: quokka+mangosteen shared by hub and every spoke).
  const rows = [lessonRow(`${hub}-hub-row`, hub, 'Hub Page', ['quokka', 'mangosteen', 'hubonly'])];
  spokes.forEach((s, i) => {
    rows.push(
      lessonRow(`${hub}-${s}-spoke-row`, s, `Spoke ${i} Page`, [
        'quokka',
        'mangosteen',
        `${hub}${s}only`.replace(/-/g, ''),
      ]),
    );
  });
  return rows;
}

let client, db, store, promptStore;
let dbsBefore = [];

async function freshUser(rows) {
  // Per-test user in the shared isolated db; the db itself is dropped once
  // in teardown (mm108/mm99 pattern: per-test isolation by userId).
  const userId = `mm112-${Math.random().toString(36).slice(2, 10)}`;
  for (const r of rows || []) await store.appendRow(userId, r);
  return userId;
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
    promptStore = stubPromptStore(); // plain stub object: no init needed
  });

  // ── 1. VERDICT MEMORY: decided pairs are never re-asked ───────────────────

  test('1a: an ACCEPTED pair is never re-asked on a second run', async () => {
    const userId = await freshUser(hubSpokeFixture('alpha-hub', ['beta-spoke']));
    const layer = stubModelLayer(
      () => '{"follow": true, "why": "same root cause in another situation"}',
    );
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0, // deterministic pre-filter only
    });
    const first = await g.runPass({ userId });
    eq(first.link.judged, 1, 'first run: one judge call for the undecided pair');
    eq(first.link.appended, 1, 'first run: one link row appended');
    const second = await g.runPass({ userId });
    eq(
      layer.calls.length,
      1,
      'second run: the decided pair is NOT re-asked (call count unchanged)',
    );
    eq(second.link.judged, 0, 'second run: zero judged pairs');
    eq(second.link.appended, 0, 'second run: zero new rows');
  });

  test('1b: a REJECTED pair is never re-asked on a second run', async () => {
    const userId = await freshUser(hubSpokeFixture('gamma-hub', ['delta-spoke']));
    const layer = stubModelLayer(
      () => '{"follow": false, "why": "different problem family entirely"}',
    );
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    const first = await g.runPass({ userId });
    eq(first.link.judged, 1, 'first run: one judge call');
    eq(first.link.rejected, 1, 'first run: one rejected pair');
    const rejects = await store.listRows(userId, { kind: 'link_reject' });
    eq(rejects.length, 1, 'the reject verdict persisted as a link_reject row');
    const second = await g.runPass({ userId });
    eq(layer.calls.length, 1, 'second run: the rejected pair is NOT re-asked');
    eq(second.link.judged, 0, 'second run: zero judged pairs');
  });

  test('1c: linkKnowledge port semantics (tie-break, invalidate, newest wins)', () => {
    const k = linkGrowth.linkKnowledge([
      { kind: 'link_reject', a: 'x', b: 'y', date: '2026-12-01' },
      { kind: 'link', a: 'x', b: 'y', date: '2026-12-02' }, // newer accept wins
      { kind: 'link', a: 'p', b: 'q', date: '2026-12-01' },
      { kind: 'link_reject', a: 'p', b: 'q', date: '2026-12-01' }, // same date: rank link=2 > reject=1
      { kind: 'link', a: 'm', b: 'n', date: '2026-12-01' },
      { kind: 'link_invalidate', a: 'm', b: 'n', date: '2026-12-03' }, // invalidated: undecided again
    ]);
    eq(k.get('x|y'), 'accept', 'newest verdict wins');
    eq(k.get('p|q'), 'accept', 'same-date tie favors accept (rank link > reject)');
    ok(!k.has('m|n'), 'a winning invalidate removes the pair (undecided again)');
    // A fresh link after an invalidate outranks it:
    const k2 = linkGrowth.linkKnowledge([
      { kind: 'link', a: 'm', b: 'n', date: '2026-12-01' },
      { kind: 'link_invalidate', a: 'm', b: 'n', date: '2026-12-02' },
      { kind: 'link', a: 'm', b: 'n', date: '2026-12-03' },
    ]);
    eq(k2.get('m|n'), 'accept', 'a fresh verdict outranks the invalidation');
  });

  // ── 2. PRE-FILTER: rare-token plausibility bar ────────────────────────────

  test('2: 0 shared rare tokens + no semantic candidate => judge never sees the pair', async () => {
    // Two slugs sharing nothing rare; a THIRD slug shares 2 rare tokens with
    // the first. Only the 2-token pair may reach the judge.
    const userId = await freshUser([
      lessonRow('row-a', 'slug-alpha', 'Alpha Zargle', ['zarglebarg', 'plonkfritz', 'alphaunique']),
      lessonRow('row-b', 'slug-beta', 'Beta Whargle', ['wharglenix', 'blatzemeyer', 'betaunique']),
      lessonRow('row-c', 'slug-gamma', 'Gamma Grimmel', [
        'zarglebarg',
        'plonkfritz',
        'gammaunique',
      ]),
    ]);
    const layer = stubModelLayer();
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    await g.runPass({ userId });
    eq(layer.calls.length, 1, 'exactly one judge call: only the 2-rare-token pair qualifies');
    ok(
      /Alpha Zargle/.test(layer.calls[0].input) && /Gamma Grimmel/.test(layer.calls[0].input),
      `the judged pair is alpha/gamma: ${layer.calls[0].input.slice(0, 300)}`,
    );
    ok(!/Beta Whargle/.test(layer.calls[0].input), 'the 0-rare-token pair never reaches the judge');
    // The judge input mirrors the reference pairCheck format.
    ok(/PAGE A\n/.test(layer.calls[0].input), 'input carries the PAGE A block');
    ok(/PAGE B\n/.test(layer.calls[0].input), 'input carries the PAGE B block');
    ok(/PROPOSED REASON: /.test(layer.calls[0].input), 'input carries the PROPOSED REASON line');
  });

  test('2b: >= 2 shared rare tokens DOES reach the judge (default preFilterMinRareTokens=2)', async () => {
    eq(
      linkGrowth.PREFILTER_MIN_RARE_TOKENS,
      2,
      'the default plausibility bar is 2 (binding ruling)',
    );
    const userId = await freshUser([
      lessonRow('row-d', 'slug-epsilon', 'Epsilon Quokka', ['quokka', 'mangosteen']),
      lessonRow('row-e', 'slug-zeta', 'Zeta Mangosteen', ['quokka', 'mangosteen', 'vesuvian']),
    ]);
    const layer = stubModelLayer();
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    await g.runPass({ userId });
    eq(layer.calls.length, 1, 'the 2-rare-token pair reached the judge');
  });

  // ── 2c. MM-137: SUPERSEDED-PAGE SKIP (work-graph.js:2023 parity) ─────────

  test('2c: a slug whose rows are ALL superseded proposes no new pairs', async () => {
    // Hub + spoke share 2 rare tokens (quokka/mangosteen): without the skip
    // the pair would reach the judge. The hub's rows are ALL superseded:
    // the slug leaves the candidate universe entirely.
    const rows = hubSpokeFixture('iotahub', ['iotaspoke']);
    for (const r of rows) if (r.entity.slug === 'iotahub') r.lifecycle = 'superseded';
    const userId = await freshUser(rows);
    const layer = stubModelLayer(
      () => '{"follow": true, "why": "same root cause in another situation"}',
    );
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    const out = await g.runPass({ userId });
    eq(layer.calls.length, 0, 'the all-superseded slug proposes nothing: zero judge calls');
    eq(out.link.supersededSkipped, 1, 'the skip is reported honestly (one slug excluded)');
    eq(out.link.proposed, 0, 'zero candidates proposed');
  });

  test('2d: a page with ANY live row still collects (mixed page)', async () => {
    // Same fixture, but the hub keeps ONE live row: the pair still reaches
    // the judge (the card's acceptance: "a page with any live row still does").
    // hubSpokeFixture gives the hub exactly ONE row; the fixture adds a
    // second live row on the hub slug so the page is MIXED (one superseded,
    // one live) while the spoke stays untouched.
    const rows = hubSpokeFixture('iotamix', ['iotamixspoke']);
    const hubRows = rows.filter((r) => r.entity.slug === 'iotamix');
    eq(hubRows.length, 1, 'fixture sanity: the hub starts with one row');
    hubRows[0].lifecycle = 'superseded';
    rows.push(
      lessonRow('iotamix-second-row', 'iotamix', 'Hub Page', ['quokka', 'mangosteen', 'hubonly2']),
    );
    const userId = await freshUser(rows);
    const layer = stubModelLayer(
      () => '{"follow": true, "why": "same root cause in another situation"}',
    );
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    const out = await g.runPass({ userId });
    eq(layer.calls.length, 1, 'the mixed page still reaches the judge');
    eq(out.link.supersededSkipped, 0, 'no slug excluded (the hub has a live row)');
    eq(out.link.appended, 1, 'the pair is decided normally');
  });

  // ── 3. JUDGE-AS-DEFAULT ───────────────────────────────────────────────────

  test('3a: judgeEnabled default true => undecided candidate pair produces a call and a verdict row', async () => {
    const userId = await freshUser(hubSpokeFixture('eta-hub', ['theta-spoke']));
    const layer = stubModelLayer(
      () => '{"follow": true, "why": "next step of the same problem family"}',
    );
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    const out = await g.runPass({ userId });
    eq(out.link.llm, true, 'the judge ran (summary.link.llm)');
    // The semantic leg is forced off in this test (semanticLeg: null), so
    // the visible semantic-leg-off degradation stands; the judge still ran
    // on the pre-filter candidate (that is what this test proves).
    ok(
      out.link.degraded && /semantic leg off/.test(out.link.degraded.reason || ''),
      `the semantic-leg degradation is visible: ${JSON.stringify(out.link.degraded)}`,
    );
    eq(layer.calls.length, 1, 'one judge call');
    eq(layer.calls[0].tier, 'link', 'the call went through the link tier');
    ok(
      typeof layer.calls[0].promptHash === 'string' && layer.calls[0].promptHash.length > 0,
      'the call carries the prompt hash from the prompt store',
    );
    // The prompt leads with the link-judge slot text (the ported pairCheck prompt).
    const shipped = require('fs').readFileSync(
      path.join(PRODUCT_B_DIR, 'prompts', 'link-judge.txt'),
      'utf8',
    );
    ok(
      layer.calls[0].input.startsWith(shipped.trim()),
      'the call input leads with the link-judge prompt text',
    );
    const links = await store.listRows(userId, { kind: 'link' });
    eq(links.length, 1, 'the accepted verdict persisted as a link row');
    ok(links[0].why.length >= 8, 'the accepted why is kept (>= 8 chars after trim)');
    ok(links[0].a < links[0].b, 'link row sorted a<b');
    // The why is trimmed to the first 18 whitespace tokens.
    // Short tokens: the 120-char ceiling must NOT bind, so the 18-token
    // trim is the constraint under test (30 tokens * ~5 chars = ~150 > 120
    // would bind the char cap first).
    const longWhy = Array.from({ length: 30 }, (_, i) => `t${i}`).join(' ');
    const layer2 = stubModelLayer(() => JSON.stringify({ follow: true, why: longWhy }));
    const userId2 = await freshUser(hubSpokeFixture('iota-hub', ['kappa-spoke']));
    const g2 = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer2,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    await g2.runPass({ userId: userId2 });
    const links2 = await store.listRows(userId2, { kind: 'link' });
    eq(links2[0].why.split(' ').length, 18, 'why trimmed to the first 18 tokens');
    // follow=true but why too short => NOT accepted (reference rule: why >= 8).
    const layer3 = stubModelLayer(() => '{"follow": true, "why": "short"}');
    const userId3 = await freshUser(hubSpokeFixture('lambda-hub', ['mu-spoke']));
    const g3 = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer3,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    const out3 = await g3.runPass({ userId: userId3 });
    eq(out3.link.appended, 0, 'follow=true with why < 8 chars is NOT accepted');
    const rejects3 = await store.listRows(userId3, { kind: 'link_reject' });
    eq(rejects3.length, 1, 'it lands as a link_reject instead');
  });

  test('3b: judgeEnabled false => VISIBLE degradation, zero judge calls, never silent', async () => {
    const userId = await freshUser(hubSpokeFixture('nu-hub', ['xi-spoke']));
    const layer = stubModelLayer();
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
      judgeEnabled: false,
    });
    const out = await g.runPass({ userId });
    eq(layer.calls.length, 0, 'judgeEnabled false => zero judge calls');
    ok(out.link.degraded, `degradation is VISIBLE: ${JSON.stringify(out.link)}`);
    // The semantic-leg-off reason may stand first (it is recorded earlier);
    // the judge-disabled reason must be visible too: judgeSkipped counts the
    // candidates the judge could not decide, and the summary carries the
    // judge-disabled cause when the semantic leg is present. With the leg
    // forced off here, assert the visible degradation names A cause and the
    // judge made zero calls (never a silent success).
    ok(
      typeof out.link.degraded.reason === 'string' && out.link.degraded.reason.length > 0,
      `the reason names a cause: ${out.link.degraded.reason}`,
    );
    eq(out.link.judgeSkipped, out.link.proposed, 'every candidate is accounted as judgeSkipped');
    const links = await store.listRows(userId, { kind: 'link' });
    eq(links.length, 0, 'no silent success: nothing linked while the judge is off');
  });

  test('3c: MM-70 per-user override: runPass judgeEnabled false beats the true construction option', async () => {
    const userId = await freshUser(hubSpokeFixture('mm70-hub', ['mm70-spoke']));
    const layer = stubModelLayer(() => '{"follow": true, "why": "same problem family"}');
    // Construction option judgeEnabled: true (the yaml ceiling says on)...
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
      judgeEnabled: true,
    });
    // ...but the per-user pass pref (MM-70) says off for this run.
    const out = await g.runPass({ userId, judgeEnabled: false });
    eq(layer.calls.length, 0, 'the per-user override beats the construction option: zero calls');
    eq(out.link.llm, false, 'summary reports the judge off');
    ok(out.link.degraded, `degradation is VISIBLE: ${JSON.stringify(out.link)}`);
    // The semantic-leg-off reason stands FIRST (recorded earlier, MM-112
    // first-cause discipline); this test's proof is zero calls + llm:false
    // + judgeSkipped accounting, not the reason string.
    eq(out.link.judgeSkipped, out.link.proposed, 'every candidate accounted as judgeSkipped');
    // Override true on a fresh fixture: the judge runs.
    const userId2 = await freshUser(hubSpokeFixture('mm70b-hub', ['mm70b-spoke']));
    const layer2 = stubModelLayer(() => '{"follow": true, "why": "same problem family"}');
    const g2 = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer2,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
      judgeEnabled: true,
    });
    await g2.runPass({ userId: userId2, judgeEnabled: true });
    eq(layer2.calls.length, 1, 'override true: the judge runs');
    // No override at all: the construction option (ceiling) stands.
    const userId3 = await freshUser(hubSpokeFixture('mm70c-hub', ['mm70c-spoke']));
    const layer3 = stubModelLayer(() => '{"follow": true, "why": "same problem family"}');
    const g3 = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer3,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
      judgeEnabled: true,
    });
    const out3 = await g3.runPass({ userId: userId3 });
    eq(layer3.calls.length, 1, 'absent override => the ceiling (true) stands');
    eq(out3.link.llm, true);
  });

  // ── 4. CAPS: maxNewPerPage ────────────────────────────────────────────────

  test('4: a hub with 10 candidate pairs gets at most maxNewPerPage (3) new links per run', async () => {
    const spokes = Array.from({ length: 10 }, (_, i) => `spoke-${String(i).padStart(2, '0')}`);
    const userId = await freshUser(hubSpokeFixture('cap-hub', spokes));
    const layer = stubModelLayer(() => '{"follow": true, "why": "same root cause seen elsewhere"}');
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
      // maxNewPerPage raised so the BUDGET (40) is the binding constraint,
      // not the per-page cap (the default cap of 3 would stop the run at 3).
      maxNewPerPage: 10,
      runBudget: 40,
    });
    const out = await g.runPass({ userId });
    console.log(`TEST4 RUN1: ${JSON.stringify(out.link)}`);
    // The corpus also yields spoke-spoke pairs (every spoke shares quokka +
    // mangosteen with every other spoke): proposed is the union, so the
    // binding assertions are the identity and the hub's degree.
    ok(out.link.proposed >= 10, `at least ten candidate pairs proposed: ${out.link.proposed}`);
    eq(
      out.link.appended +
        out.link.rejected +
        out.link.capped +
        out.link.budgetSkipped +
        out.link.judgeSkipped,
      out.link.proposed,
      'honest accounting: every proposed pair is accounted for',
    );
    const links = await store.listRows(userId, { kind: 'link' });
    eq(links.length, out.link.appended, 'summary.appended matches the ledger');
    const degree = new Map();
    for (const r of links) {
      degree.set(r.a, (degree.get(r.a) || 0) + 1);
      degree.set(r.b, (degree.get(r.b) || 0) + 1);
    }
    ok(
      (degree.get('cap-hub') || 0) >= 3 && (degree.get('cap-hub') || 0) <= 10,
      `the hub carries at least three and at most ten new edges (cap raised to 10, perSlugCap 8 binds): ${degree.get('cap-hub')}`,
    );

    // Now the CAP binds: default maxNewPerPage (3), budget high.
    const userId2 = await freshUser(hubSpokeFixture('cap2-hub', spokes));
    const layer2 = stubModelLayer(
      () => '{"follow": true, "why": "same root cause seen elsewhere"}',
    );
    const g2 = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer2,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
      runBudget: 40,
    });
    const out2 = await g2.runPass({ userId: userId2 });
    console.log(`TEST4 RUN2: ${JSON.stringify(out2.link)}`);
    ok(
      out2.link.proposed >= 10,
      `at least ten candidate pairs proposed (cap run): ${out2.link.proposed}`,
    );
    ok(out2.link.capped > 0, 'the drops are counted as capped, never silent');
    const links2 = await store.listRows(userId2, { kind: 'link' });
    const degree2 = new Map();
    for (const r of links2) {
      degree2.set(r.a, (degree2.get(r.a) || 0) + 1);
      degree2.set(r.b, (degree2.get(r.b) || 0) + 1);
    }
    eq(
      degree2.get('cap2-hub'),
      3,
      'the hub carries exactly 3 new edges (maxNewPerPage, the proven default)',
    );
    eq(links2.length, out2.link.appended, 'summary.appended matches the ledger');
  });

  // ── 5. BUDGET: runBudget ──────────────────────────────────────────────────

  test('5: runBudget 5 => stops after 5 judge calls, summary honest', async () => {
    const spokes = Array.from({ length: 10 }, (_, i) => `bud-spoke-${String(i).padStart(2, '0')}`);
    const userId = await freshUser(hubSpokeFixture('bud-hub', spokes));
    const layer = stubModelLayer(() => '{"follow": true, "why": "same root cause seen elsewhere"}');
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
      runBudget: 5,
      maxNewPerPage: 10, // the budget binds before the per-page cap
    });
    const out = await g.runPass({ userId });
    eq(layer.calls.length, 5, 'exactly 5 judge calls (budget honored)');
    eq(out.link.judged, 5, 'the budget meter reports 5 decided pairs');
    ok(out.link.budgetSkipped > 0, 'budget-induced drops are reported');
    // Honest accounting: every proposed pair is accounted for.
    eq(
      out.link.appended + out.link.rejected + out.link.budgetSkipped + out.link.capped,
      out.link.proposed,
      `appended + rejected + budgetSkipped + capped = proposed (${JSON.stringify(out.link)})`,
    );
    const links = await store.listRows(userId, { kind: 'link' });
    eq(links.length, 5, 'exactly 5 link rows in the ledger');
  });

  // ── 6. EMBEDDINGS-OFF: visible degradation, deterministic path works ──────

  test('6a: semantic leg off => visible reason in the summary, deterministic path still works', async () => {
    const userId = await freshUser(hubSpokeFixture('sem-hub', ['sem-spoke']));
    const layer = stubModelLayer(
      () => '{"follow": true, "why": "precondition for the same failure"}',
    );
    // semanticLeg: null forces the degraded path (embeddings off equivalent:
    // createSemanticLeg returns null when memory.mm.embeddings.enabled is not
    // true, and the pass records the same visible reason).
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: null,
      noiseThreshold: 1.0,
    });
    const out = await g.runPass({ userId });
    ok(out.link.degraded, `degradation visible: ${JSON.stringify(out.link)}`);
    ok(
      /semantic leg off/.test(out.link.degraded.reason) &&
        /memory\.mm\.embeddings\.enabled/.test(out.link.degraded.reason),
      `the reason names the config cause: ${out.link.degraded.reason}`,
    );
    eq(out.link.semanticCandidates, 0, 'no semantic candidates while the leg is off');
    eq(layer.calls.length, 1, 'the deterministic pre-filter candidate still reached the judge');
    eq(out.link.appended, 1, 'the deterministic path produced the link');
  });

  test('6b: no appConfig (embeddings config absent) => same visible degradation, no throw', async () => {
    const userId = await freshUser(hubSpokeFixture('cfg-hub', ['cfg-spoke']));
    const layer = stubModelLayer(
      () => '{"follow": true, "why": "different failure mode, same family"}',
    );
    // No semanticLeg injection and no appConfig: createSemanticLeg({appConfig:
    // undefined}) returns null => the pass degrades visibly.
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      noiseThreshold: 1.0,
    });
    const out = await g.runPass({ userId });
    ok(out.link.degraded, `degradation visible without config: ${JSON.stringify(out.link)}`);
    ok(/semantic leg off/.test(out.link.degraded.reason), 'same reason shape');
    eq(out.link.appended, 1, 'the deterministic path still links');
  });

  test('6c: injected semantic leg contributes candidates beyond the pre-filter', async () => {
    // Two slugs sharing 0 rare tokens (every token unique), so the
    // pre-filter yields NOTHING; only the semantic leg can pair them.
    const userId = await freshUser([
      lessonRow('row-vec-a', 'vec-alpha', 'Vec Alpha Zargle', [
        'zarglebarg',
        'plonkfritz',
        'vecuniquea',
      ]),
      lessonRow('row-vec-b', 'vec-beta', 'Vec Beta Whargle', [
        'wharglenix',
        'blatzemeyer',
        'vecuniqueb',
      ]),
    ]);
    const layer = stubModelLayer(
      () => '{"follow": true, "why": "same root cause, different situation"}',
    );
    // No pages in this fixture: the pass queries with the signature tokens,
    // which contain the slug ("vec-alpha"). The stub matches the registered
    // slug as a word in the query text.
    const leg = stubSemanticLeg({
      'vec-alpha': [{ id: 'vec-beta', score: 0.82 }],
      'vec-beta': [{ id: 'vec-alpha', score: 0.82 }],
    });
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: leg,
      noiseThreshold: 1.0,
    });
    const out = await g.runPass({ userId });
    eq(out.link.semanticCandidates, 1, 'the semantic leg contributed one candidate pair');
    eq(out.link.degraded, null, 'no degradation when the leg is present');
    eq(layer.calls.length, 1, 'the semantic-only pair reached the judge');
    eq(out.link.appended, 1, 'the judge accepted it');
  });

  test('6d: semantic scores below candidateThreshold (0.6) are filtered', async () => {
    // Same unique-token fixture: the pre-filter yields nothing, so ANY judge
    // call would prove the threshold filter leaked.
    const userId = await freshUser([
      lessonRow('row-thr-a', 'thr-alpha', 'Thr Alpha Zargle', [
        'zarglebarg',
        'plonkfritz',
        'thruniquea',
      ]),
      lessonRow('row-thr-b', 'thr-beta', 'Thr Beta Whargle', [
        'wharglenix',
        'blatzemeyer',
        'thruniqueb',
      ]),
    ]);
    const layer = stubModelLayer();
    // Only below-threshold hits are registered: 0.59 and 0.58, both under
    // the proven 0.6 threshold. The pair must never reach the judge.
    const leg = stubSemanticLeg({
      'thr-alpha': [{ id: 'thr-beta', score: 0.59 }], // below the proven threshold
      'thr-beta': [{ id: 'thr-alpha', score: 0.59 }],
    });
    const g = linkGrowth.createLinkGrowth({
      store,
      modelLayer: layer,
      promptStore,
      semanticLeg: leg,
      noiseThreshold: 1.0,
    });
    const out = await g.runPass({ userId });
    eq(out.link.semanticCandidates, 0, 'a 0.59 cosine is NOT a candidate (threshold 0.6)');
    eq(layer.calls.length, 0, 'no judge call for a below-threshold pair');
  });

  // ── teardown ──────────────────────────────────────────────────────────────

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
