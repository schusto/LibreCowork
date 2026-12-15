#!/usr/bin/env node
'use strict';
// test-mm90-linkjudge.js — MM-90: the link-growth LLM judge must make a REAL
// model-layer call, not a dead complete() link.
//
// The defect: link-growth.js guarded on `typeof modelLayer.complete ===
// 'function'` and called modelLayer.complete(prompt, { userId }). The core
// model layer (core/model.js) exposes call(), NOT complete(), so the guard
// was ALWAYS false: with MM_LINK_LLM_PASS=1 the judge never ran and the
// degradation path fired silently on every nightly.
//
// The fix under test:
//   1. core/model.js TIER_KEYS gains link: 'linkJudgeModel' (the route's
//      tiers config already wired linkJudgeModel — MM-89).
//   2. The judge's prompt lives in the prompt-store slot 'link-judge'
//      (product-b/prompts/link-judge.txt is its default text).
//   3. The judge runs through modelLayer.call('link', { input, userId,
//      promptHash }) — the real call contract.
//   4. Zero-LLM default holds: no linkJudgeModel configured => disabled
//      verdict => NO transport call, and the degradation is VISIBLE in
//      summary.link.degraded (MM-89 lesson), never silent.
//
// Pattern: test-link-layer.js (module-level, isolated db) + test-mm89-tier-
// wiring.js (recording transport stub, db list asserted before/after).
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_linkjudge_eval, dropped in teardown, db list asserted before/after.
// Synthetic data only (C8 gate).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb> \
//        node api/server/mm-memory/tests/test-mm90-linkjudge.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const modelMod = require(path.join(MM_DIR, 'core', 'model.js'));
const linkGrowth = require(path.join(PRODUCT_B_DIR, 'link-growth.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const defaultsMod = require(path.join(PRODUCT_B_DIR, 'admin-defaults.js'));

const DB_NAME = 'mm_linkjudge_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_linkjudge_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm90syntheticuser';

// ── tiny test harness ────────────────────────────────────────────────────────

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

// ── fixtures (synthetic; the borderline-pair shape from test-link-layer.js) ──

function lessonRow(over) {
  return Object.assign(
    {
      id: 'e65a00000090',
      conv: 'conv-2026-0090',
      date: '2026-12-16',
      entity: {
        name: 'Alpha Team',
        type: 'project',
        slug: 'alpha-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Alpha team prefers short planning sessions.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

// Exactly ONE shared significant token ('weekly') between alpha-team and
// gamma-notes (verified against core/search tokenize: the two signatures
// intersect in exactly that one token): the deterministic pass skips the
// pair, the LLM judge sees it.
// MM-108 note: on this 2-slug corpus the default noiseThreshold (0.02)
// marks every token noisy (docFreq 2 > 0.02 * 2), which would empty the
// borderline set. The judge tests inject noiseThreshold: 1.0 (nothing
// noisy) so the fixture keeps testing the JUDGE, not the frequency filter
// (which test-mm108-idf-filter.js covers on its own corpus).
function borderlineFixture() {
  return [
    lessonRow(),
    lessonRow({
      id: 'e65a00000091',
      conv: 'conv-2026-0091',
      entity: {
        name: 'Gamma Notes',
        type: 'project',
        slug: 'gamma-notes',
        scope: 'collaboration',
        keywords: ['gamma'],
      },
      lesson: 'Gamma notes capture the weekly review sessions.',
    }),
  ];
}

// Recording transport stub: every transport.call is recorded with its full
// request ({ tier, model, input, key }) — measured, not narrated.
function recordingTransport() {
  return {
    calls: [],
    async call(req) {
      this.calls.push({ tier: req.tier, model: req.model, input: String(req.input || '') });
      return {
        verdict: { verdict: 'ok', proposals: [judgeVerdict()] },
        usage: { input_tokens: 40, output_tokens: 20 },
      };
    },
  };
}

function judgeVerdict() {
  // The shape verdictText() understands: proposals[0] IS the raw JSON string.
  return JSON.stringify([
    { a: 'alpha-team', b: 'gamma-notes', approve: true, why: 'shared review workflow' },
  ]);
}

// ── setup ────────────────────────────────────────────────────────────────────

let client, db, s, promptStore;
let dbsBefore = [];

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
  promptStore = promptStoreMod.createPromptStore({ mongoClient: client, dbName: DB_NAME });
  await promptStore.init();
  for (const r of borderlineFixture()) await s.appendRow(USER, r);
});

// ── 1. the tier key exists (the dead-link fix at the model layer) ───────────

test('model layer: the link tier resolves to the linkJudgeModel config key', async () => {
  const prev = process.env.MEMORY_MODEL_TIERS;
  try {
    process.env.MEMORY_MODEL_TIERS = JSON.stringify({ linkJudgeModel: 'synthetic-link-model' });
    const t = {
      calls: [],
      async call(req) {
        t.calls.push(req);
        return { verdict: { verdict: 'ok', proposals: [judgeVerdict()] }, usage: {} };
      },
    };
    const layer = modelMod.createModelLayer({ transport: t }); // tiers from env
    const r = await layer.call('link', {
      input: 'Synthetic judge input: approve or reject the page pair below.',
      userId: USER,
    });
    eq(t.calls.length, 1, 'link tier with a configured linkJudgeModel reaches the transport');
    eq(t.calls[0].tier, 'link', 'transport request carries tier "link"');
    eq(
      t.calls[0].model,
      'synthetic-link-model',
      'transport request carries the configured model id',
    );
    ok(r.verdict && r.verdict.verdict === 'ok', 'verdict returned');
    // Zero-LLM default: NO linkJudgeModel configured => disabled, no call.
    delete process.env.MEMORY_MODEL_TIERS;
    const t2 = {
      calls: [],
      async call(req) {
        t2.calls.push(req);
        return { verdict: {}, usage: {} };
      },
    };
    const layer2 = modelMod.createModelLayer({ transport: t2 });
    const r2 = await layer2.call('link', {
      input: 'Synthetic judge input: approve or reject the page pair below.',
      userId: USER,
    });
    eq(t2.calls.length, 0, 'no linkJudgeModel configured => ZERO transport calls');
    ok(r2.verdict && r2.verdict.disabled === true, 'disabled verdict (zero-LLM default holds)');
  } finally {
    if (prev === undefined) delete process.env.MEMORY_MODEL_TIERS;
    else process.env.MEMORY_MODEL_TIERS = prev;
  }
});

// ── 2. the prompt-store slot exists ──────────────────────────────────────────

test('prompt store: the link-judge slot is registered with a generic default', async () => {
  ok(
    defaultsMod.SLOTS.includes('link-judge'),
    `SLOTS includes link-judge (got ${JSON.stringify(defaultsMod.SLOTS)})`,
  );
  const text = defaultsMod.ADMIN_DEFAULT_PROMPTS['link-judge'];
  ok(
    typeof text === 'string' && text.length > 100,
    'link-judge default text present and non-trivial',
  );
  const shipped = fs.readFileSync(path.join(PRODUCT_B_DIR, 'prompts', 'link-judge.txt'), 'utf8');
  eq(text, shipped, 'the default equals the shipped prompts/link-judge.txt');
  const entry = await promptStore.getCurrentPrompt(USER, 'link-judge');
  eq(entry.text, shipped, 'the store resolves the shipped default for the slot');
});

// ── 3. GREEN: with the toggle on, the judge makes a real call ────────────────

test('judge runs: MM_LINK_LLM_PASS=1 + configured link tier => a real call, verdict rows appended', async () => {
  const prev = process.env.MM_LINK_LLM_PASS;
  process.env.MM_LINK_LLM_PASS = '1';
  try {
    const t = recordingTransport();
    const layer = modelMod.createModelLayer({
      tiers: { linkJudgeModel: 'synthetic-link-model' },
      transport: t,
    });
    const g = linkGrowth.createLinkGrowth({ store: s, modelLayer: layer, promptStore, noiseThreshold: 1.0 });
    const out = await g.runPass({ userId: USER });
    eq(t.calls.length, 1, `the judge made exactly one transport call (got ${t.calls.length})`);
    eq(t.calls[0].tier, 'link', 'the call went through the link tier');
    eq(t.calls[0].model, 'synthetic-link-model', 'the call carried the configured model id');
    ok(
      /alpha-team/.test(t.calls[0].input) && /gamma-notes/.test(t.calls[0].input),
      `the call input carries the borderline pair: ${t.calls[0].input.slice(0, 200)}`,
    );
    ok(
      t.calls[0].input.includes(
        defaultsMod.ADMIN_DEFAULT_PROMPTS['link-judge'].trim().split('\n')[0],
      ),
      'the call input leads with the link-judge slot prompt text',
    );
    eq(out.link.llm, true, 'summary reports the llm pass as active');
    eq(out.link.degraded, null, 'no degradation reported when the judge ran');
    // The approve verdict persisted as a link row with the llm why-prefix.
    const links = await s.listRows(USER, { kind: 'link' });
    const judged = links.find((r) => r.a === 'alpha-team' && r.b === 'gamma-notes');
    ok(judged, `approved pair persisted as a link row: ${JSON.stringify(links.map((r) => r.id))}`);
    ok(/^llm: /.test(judged.why || ''), `row why carries the llm prefix: ${judged.why}`);
    // Idempotent: the row exists, a replay appends nothing new.
    const again = await g.runPass({ userId: USER });
    eq(t.calls.length, 1, 'replay: the pair is no longer borderline (link exists), zero new calls');
    eq(again.link.appended, 0, 'replay appends zero new rows');
  } finally {
    if (prev === undefined) delete process.env.MM_LINK_LLM_PASS;
    else process.env.MM_LINK_LLM_PASS = prev;
  }
});

// ── 4. the reject verdict path ───────────────────────────────────────────────

test('judge reject: approve=false persists a link_reject row', async () => {
  // Fresh pair, same shape: beta-project vs delta-ops share exactly one
  // token ('weekly'), verified against core/search tokenize.
  const U2 = 'mm90seconduser0';
  await s.appendRow(
    U2,
    lessonRow({
      id: 'e65a00000092',
      conv: 'conv-2026-0092',
      entity: {
        name: 'Beta Project',
        type: 'project',
        slug: 'beta-project',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Beta project runs weekly planning.',
    }),
  );
  await s.appendRow(
    U2,
    lessonRow({
      id: 'e65a00000093',
      conv: 'conv-2026-0093',
      entity: {
        name: 'Delta Ops',
        type: 'project',
        slug: 'delta-ops',
        scope: 'collaboration',
        keywords: ['gamma'],
      },
      lesson: 'Delta ops reviews the weekly gamma dashboard.',
    }),
  );
  const prev = process.env.MM_LINK_LLM_PASS;
  process.env.MM_LINK_LLM_PASS = '1';
  try {
    const t = {
      calls: [],
      async call(req) {
        t.calls.push(req);
        return {
          verdict: {
            verdict: 'ok',
            proposals: [
              JSON.stringify([
                { a: 'beta-project', b: 'delta-ops', approve: false, why: 'different domains' },
              ]),
            ],
          },
          usage: {},
        };
      },
    };
    const layer = modelMod.createModelLayer({
      tiers: { linkJudgeModel: 'synthetic-link-model' },
      transport: t,
    });
    const g = linkGrowth.createLinkGrowth({ store: s, modelLayer: layer, promptStore, noiseThreshold: 1.0 });
    const out = await g.runPass({ userId: U2 });
    eq(t.calls.length, 1, 'one judge call for the reject fixture');
    eq(out.link.llm, true);
    const rejects = await s.listRows(U2, { kind: 'link_reject' });
    const r = rejects.find(
      (x) => [x.a, x.b].includes('beta-project') && [x.a, x.b].includes('delta-ops'),
    );
    ok(r, `reject verdict persisted as link_reject: ${JSON.stringify(rejects)}`);
  } finally {
    if (prev === undefined) delete process.env.MM_LINK_LLM_PASS;
    else process.env.MM_LINK_LLM_PASS = prev;
  }
});

// ── 5. disabled path: toggle on, NO linkJudgeModel configured ────────────────

test('disabled path: no linkJudgeModel => zero transport calls, VISIBLE degradation', async () => {
  const U3 = 'mm90thirduser00';
  await s.appendRow(
    U3,
    lessonRow({
      id: 'e65a00000094',
      conv: 'conv-2026-0094',
      entity: {
        name: 'Epsilon Team',
        type: 'project',
        slug: 'epsilon-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Epsilon team holds planning reviews.',
    }),
  );
  await s.appendRow(
    U3,
    lessonRow({
      id: 'e65a00000095',
      conv: 'conv-2026-0095',
      entity: {
        name: 'Zeta Notes',
        type: 'project',
        slug: 'zeta-notes',
        scope: 'collaboration',
        keywords: ['gamma'],
      },
      lesson: 'Zeta notes record the weekly planning sessions.',
    }),
  );
  const prev = process.env.MM_LINK_LLM_PASS;
  process.env.MM_LINK_LLM_PASS = '1';
  try {
    const t = {
      calls: [],
      async call() {
        t.calls.push(1);
        return { verdict: {}, usage: {} };
      },
    };
    // Transport present but NO link tier configured: the zero-LLM default.
    const layer = modelMod.createModelLayer({ transport: t });
    const g = linkGrowth.createLinkGrowth({ store: s, modelLayer: layer, promptStore, noiseThreshold: 1.0 });
    const out = await g.runPass({ userId: U3 });
    eq(t.calls.length, 0, 'no linkJudgeModel configured => ZERO transport calls');
    ok(out.link.degraded, `degradation is VISIBLE in the summary: ${JSON.stringify(out.link)}`);
    ok(
      /linkJudgeModel|zero-llm|disabled/i.test(out.link.degraded.reason || ''),
      `degradation reason names the cause: ${out.link.degraded.reason}`,
    );
    eq(out.link.degraded.pairs, 1, 'degradation reports the borderline pair count');
    const links = await s.listRows(U3, { kind: 'link' });
    ok(
      !links.some((r) => [r.a, r.b].includes('epsilon-team') && [r.a, r.b].includes('zeta-notes')),
      'disabled judge proposes nothing',
    );
  } finally {
    if (prev === undefined) delete process.env.MM_LINK_LLM_PASS;
    else process.env.MM_LINK_LLM_PASS = prev;
  }
});

// ── 6. no-injection path: toggle on, no modelLayer at all ────────────────────

test('no injection: toggle on without a model layer => visible degradation, no throw', async () => {
  const prev = process.env.MM_LINK_LLM_PASS;
  process.env.MM_LINK_LLM_PASS = '1';
  try {
    const g = linkGrowth.createLinkGrowth({ store: s });
    const out = await g.runPass({ userId: USER }); // pair already linked: no borderline
    ok(out && typeof out.link === 'object', 'toggle on without a model layer does not throw');
    // Force a borderline pair for a user with no links yet.
    const U4 = 'mm90fourthuser';
    await s.appendRow(
      U4,
      lessonRow({
        id: 'e65a00000096',
        conv: 'conv-2026-0096',
        entity: {
          name: 'Eta Team',
          type: 'project',
          slug: 'eta-team',
          scope: 'collaboration',
          keywords: ['planning'],
        },
        lesson: 'Eta team prefers short planning sessions.',
      }),
    );
    await s.appendRow(
      U4,
      lessonRow({
        id: 'e65a00000097',
        conv: 'conv-2026-0097',
        entity: {
          name: 'Theta Notes',
          type: 'project',
          slug: 'theta-notes',
          scope: 'collaboration',
          keywords: ['gamma'],
        },
        lesson: 'Theta notes capture the weekly sessions.',
      }),
    );
    // MM-108: noiseThreshold 1.0 so the borderline pair survives the
    // frequency filter (2-slug corpus; same reason as the other fixtures).
    const g2 = linkGrowth.createLinkGrowth({ store: s, noiseThreshold: 1.0 });
    const out2 = await g2.runPass({ userId: U4 });
    ok(out2.link.degraded, `degradation visible without injection: ${JSON.stringify(out2.link)}`);
    ok(
      /no modelLayer\.call/.test(out2.link.degraded.reason),
      `reason names the missing injection: ${out2.link.degraded.reason}`,
    );
  } finally {
    if (prev === undefined) delete process.env.MM_LINK_LLM_PASS;
    else process.env.MM_LINK_LLM_PASS = prev;
  }
});

// ── 7. default off: toggle unset => structurally inert ───────────────────────

test('default off: toggle unset => zero calls, no degradation noise', async () => {
  ok(!process.env.MM_LINK_LLM_PASS, 'test runs with the toggle unset');
  const t = {
    calls: [],
    async call() {
      t.calls.push(1);
      return { verdict: {}, usage: {} };
    },
  };
  const layer = modelMod.createModelLayer({
    tiers: { linkJudgeModel: 'synthetic-link-model' },
    transport: t,
  });
  const U5 = 'mm90fifthuser0';
  await s.appendRow(
    U5,
    lessonRow({
      id: 'e65a00000098',
      conv: 'conv-2026-0098',
      entity: {
        name: 'Iota Team',
        type: 'project',
        slug: 'iota-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Iota team prefers short planning sessions.',
    }),
  );
  await s.appendRow(
    U5,
    lessonRow({
      id: 'e65a00000099',
      conv: 'conv-2026-0099',
      entity: {
        name: 'Kappa Notes',
        type: 'project',
        slug: 'kappa-notes',
        scope: 'collaboration',
        keywords: ['gamma'],
      },
      lesson: 'Kappa notes capture the weekly sessions.',
    }),
  );
  const g = linkGrowth.createLinkGrowth({ store: s, modelLayer: layer, promptStore, noiseThreshold: 1.0 });
  const out = await g.runPass({ userId: U5 });
  eq(t.calls.length, 0, 'toggle unset => zero transport calls (structurally inert)');
  eq(out.link.llm, false, 'summary reports the llm pass off');
  eq(out.link.degraded, null, 'no degradation noise when the toggle is simply off');
});

// ── teardown ─────────────────────────────────────────────────────────────────

test('teardown: drop mm_linkjudge_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_linkjudge_eval is gone');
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
