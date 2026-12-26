#!/usr/bin/env node
'use strict';
// test-mm175-s3a-entity-slug-grouping.js — MM-175 S3a: optional
// grouping:'entitySlug' on the recurrence judge.
//
// What this file pins (counter-proof targets — disable the S3a branch in
// product-b/recurrence-judge.js rowGroupKey/planClusters and these NAMED
// assertions must fail red; restore them and they pass green):
//   A. partitionByEntitySlug: with clause-shaped per-row entity.subject but a
//      SHARED entity.slug (the measured production shape), the DEFAULT
//      grouping finds NO multi-conversation candidate cluster, while
//      grouping:'entitySlug' forms exactly one such cluster.
//   B. judgedApplyUnderEntitySlug: applyConfirmed({grouping:'entitySlug'})
//      confirms the cluster THROUGH the lifecycle path (lifecycle=confirmed,
//      attested stays false, status-decision audit row source
//      'recurrence-judge'), while the default grouping on the same data
//      confirms nothing. Promotion unit stays PER-STATEMENT.
//   C. minContainmentGateSkipsLowContainmentCluster: seeded FRESH rows (the
//      B-confirmed pair left the assumption universe and cannot demonstrate
//      anything). An exact-text cluster (containment 1.0) applies under
//      minContainment=1; a dedicated low pair (one trailing word differs:
//      candidate similarity >= 0.6, containment strictly (k-1)/k < 1) is
//      SKIPPED with a 'below min-containment' reason, no audit row, rows stay
//      assumptions. COUNTER-PROOF DIRECTION: the same low pair APPLIES when
//      the threshold is unset (pre-MM-175 behavior preserved).
// Membership duplication NOTE (measured, pinned here): the non-transitive
// first-match pass leaves each row in its seeded exact-floor cluster AND joins
// it into the resembling cluster, so one LOGICAL cluster appears as several
// views with the SAME content-derived key (dedupe lives in judgeClusters'
// judgedKeys and applyConfirmed's seenKeys). Assertions therefore speak in
// DISTINCT CLUSTER KEYS.
//   D. unknownGroupingThrows: planClusters rejects typos loudly.
//   E. allowClusterKeysGate: with a confirm-everything judge over TWO
//      eligible exact-text clusters, apply with allowClusterKeys=[one key]
//      confirms ONLY that cluster; the other skips with 'not on owner-approved
//      allowlist'. Unset threshold-free apply then confirms the second (the
//      counter-proof direction: option absent -> pre-option behavior).
//
// DATA SAFETY: isolated db mm_mm175_s3a_eval ONLY; teardown drops it and
// asserts the database list deep-equals the pre-test list (mm144 pattern).
//
// Usage: CI=1 MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm175-s3a-entity-slug-grouping.js

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const rj = require(path.join(PRODUCT_B_DIR, 'recurrence-judge.js'));

const DB_NAME = 'mm_mm175_s3a_eval';
assert(/^mm_mm175_s3a_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
process.env.MM_HOST_DB_NAME = DB_NAME;

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'eeeeeeeeeeeeeeee';
const CONV_1 = 'conv-mm175-0001';
const CONV_2 = 'conv-mm175-0002';

// Shared slug, DIFFERENT clause-shaped subjects: the post-MM-161c production
// shape (slug from entity.name, subject free text per extraction).
function ent(subject) {
  return {
    name: 'mm175-hub',
    type: 'fact',
    slug: 'mm175-hub',
    scope: 'collaboration',
    subject,
  };
}

function row(id, conv, lesson, subject) {
  return {
    id,
    conv,
    date: '2026-12-26',
    entity: ent(subject),
    lesson,
    provenance: { type: 'inferred' },
    lifecycle: 'assumption',
    userId: USER_A,
  };
}

// Pair 1 (reworded): same situation + action, different wording. Distinct
// clause subjects so subjectKey cannot co-partition them.
const REW_A = 'Always run the full test suite before declaring a refactor finished.';
const REW_B = 'Before declaring a refactor finished, run the complete test suite once more.';
// Pair 2 (exact floor): identical lowercased text in two convs -> containment 1.0.
const EXACT = 'Never trust a green pipeline you did not trigger yourself.';

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function multiConv(groups) {
  const out = [];
  for (const g of groups)
    for (const c of g.clusters)
      if (new Set(c.rows.map((r) => r.conv)).size >= 2) out.push({ g, c });
  return out;
}

let client, db, store, tools, dbsBefore;

test('setup: seed isolated db mm_mm175_s3a_eval', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await db.dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  tools = mcpTools.createResolveTools({ store, libDb: () => db });
});

test('A partitionByEntitySlug: default groups find nothing, entitySlug forms one multi-conv cluster', () => {
  const rows = [
    row('cc175a0000000001', CONV_1, REW_A, 'When refactoring code the developer should run tests'),
    row('cc175a0000000002', CONV_2, REW_B, 'If a refactor looks finished run the test suite again'),
  ];
  const def = rj.planClusters(rows);
  ok(
    multiConv(def).length === 0,
    'A-default: clause-shaped subjects must NOT yield a multi-conv cluster (got ' +
      multiConv(def).length +
      ')',
  );
  const esg = rj.planClusters(rows, { grouping: 'entitySlug' });
  ok(esg.length === 1, 'A-entitySlug: one shared-slug group (got ' + esg.length + ')');
  ok(esg[0].grouping === 'entitySlug', 'A-entitySlug: group carries its grouping tag');
  const mc = multiConv(esg);
  const keys = [...new Set(mc.map((m) => m.c.key))];
  ok(
    keys.length === 1,
    'A-entitySlug: exactly one DISTINCT multi-conv cluster key (got ' +
      keys.length +
      ': ' +
      JSON.stringify(keys) +
      ')',
  );
  ok(
    mc.every((m) => m.c.rows.length === 2),
    'A-entitySlug: every view of the cluster holds both members',
  );
  ok(
    mc.every((m) => typeof m.c.containment === 'number'),
    'A-entitySlug: cluster views carry a numeric containment',
  );
});

test('B judgedApplyUnderEntitySlug: lifecycle-confirm WITH audit row; default grouping confirms nothing', async () => {
  await store.appendRow(
    USER_A,
    row('cc175a0000000001', CONV_1, REW_A, 'When refactoring code the developer should run tests'),
  );
  await store.appendRow(
    USER_A,
    row('cc175a0000000002', CONV_2, REW_B, 'If a refactor looks finished run the test suite again'),
  );
  const yesJudge = {
    zeroLLM: false,
    async call(tier) {
      assert.strictEqual(tier, 'recurrence');
      return {
        verdict: { verdict: 'ok', text: '{"confirm": true, "reason": "same test-suite lesson"}' },
        cached: false,
      };
    },
  };
  // Default grouping first: the same data must confirm NOTHING (guard against
  // accidental default-path changes).
  const defRes = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: yesJudge,
    userId: USER_A,
    date: '2026-12-26',
    dryRun: true,
  });
  ok(defRes.totals.clustersJudged === 0, 'B-default: subjectKey mode judges nothing here');
  const res = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: yesJudge,
    userId: USER_A,
    date: '2026-12-26',
    grouping: 'entitySlug',
  });
  ok(
    res.applied.length === 1,
    'B-entitySlug: one cluster applied (got ' + res.applied.length + ')',
  );
  const allRows = await store.listRows(USER_A, {});
  for (const id of ['cc175a0000000001', 'cc175a0000000002']) {
    const r = allRows.find((x) => x.id === id);
    ok(
      r.lifecycle === 'confirmed',
      'B-entitySlug: row ' + id + ' lifecycle=confirmed (got ' + r.lifecycle + ')',
    );
    ok(r.attested !== true, 'B-entitySlug: row ' + id + ' attested stays false');
  }
  const audits = allRows.filter(
    (r) => r.kind === 'status-decision' && r.source === 'recurrence-judge',
  );
  ok(audits.length === 1, 'B-entitySlug: exactly one audit row (got ' + audits.length + ')');
  ok(/recurrence judge/.test(audits[0].why), 'B-entitySlug: audit why marks the judge');
  // Verdict records carry operator-review enrichment (handover step 3 export).
  const v = res.judge.verdicts.find((x) => x.confirm === true);
  ok(
    v && Array.isArray(v.statements) && v.statements.length === 2,
    'B-enrich: verdict carries cleaned statements',
  );
  ok(v.grouping === 'entitySlug', 'B-enrich: verdict names its grouping');
});

test('C minContainmentGateSkipsLowContainmentCluster: exact-floor applies, low pair skipped, ungated applies', async () => {
  await store.appendRow(
    USER_A,
    row('cc175a0000000003', CONV_1, EXACT, 'Do not believe pipelines you did not start'),
  );
  await store.appendRow(
    USER_A,
    row(
      'cc175a0000000004',
      CONV_2,
      EXACT.toLowerCase(),
      'Trust only pipelines that you triggered yourself',
    ),
  );
  // Low pair: same sentence except one trailing word -> candidate similarity
  // comfortably >= 0.6 while min-pairwise containment is (k-1)/k < 1.
  const LOW_A = 'Log every decision that changes the agreed scope before closing the ticket.';
  const LOW_B = 'Log every decision that changes the agreed scope before closing the sprint.';
  await store.appendRow(
    USER_A,
    row('cc175a0000000005', CONV_1, LOW_A, 'Record scope decisions before closure'),
  );
  await store.appendRow(
    USER_A,
    row('cc175a0000000006', CONV_2, LOW_B, 'Document scope changes before wrapping up'),
  );
  const yesJudge = {
    zeroLLM: false,
    async call() {
      return {
        verdict: { verdict: 'ok', text: '{"confirm": true, "reason": "stub yes"}' },
        cached: false,
      };
    },
  };
  const gated = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: yesJudge,
    userId: USER_A,
    date: '2026-12-26',
    grouping: 'entitySlug',
    minContainment: 1,
  });
  const appliedIds = gated.applied.flatMap((a) => a.member_ids);
  ok(
    appliedIds.includes('cc175a0000000003') && appliedIds.includes('cc175a0000000004'),
    'C-gate-on: exact-text cluster (containment 1.0) applies under the gate',
  );
  ok(
    !appliedIds.includes('cc175a0000000005') && !appliedIds.includes('cc175a0000000006'),
    'C-gate-on: low-containment pair NOT applied',
  );
  const skiplike = gated.skipped.filter((s) => /below min-containment/.test(String(s.why)));
  ok(
    skiplike.length === 1,
    'C-gate-on: exactly one skip entry naming the bar (got ' + JSON.stringify(gated.skipped) + ')',
  );
  ok(
    typeof skiplike[0].containment === 'number' && skiplike[0].containment < 1,
    'C-gate-on: skip reports numeric containment below the bar (got ' +
      skiplike[0].containment +
      ')',
  );
  let allRows = await store.listRows(USER_A, {});
  for (const id of ['cc175a0000000005', 'cc175a0000000006']) {
    const r = allRows.find((x) => x.id === id);
    ok(r.lifecycle === 'assumption', 'C-gate-on: skipped row ' + id + ' stays an assumption');
  }
  ok(
    !allRows.some(
      (r) =>
        r.kind === 'status-decision' &&
        ['cc175a0000000005', 'cc175a0000000006'].includes(r.fact_id),
    ),
    'C-gate-on: skipped cluster wrote NO audit row',
  );
  // COUNTER-PROOF DIRECTION: threshold unset keeps pre-MM-175 behavior -
  // the very same low pair confirms through the lifecycle path.
  const ungated = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: yesJudge,
    userId: USER_A,
    date: '2026-12-26',
    grouping: 'entitySlug',
  });
  const uIds = ungated.applied.flatMap((a) => a.member_ids);
  ok(
    uIds.includes('cc175a0000000005') && uIds.includes('cc175a0000000006'),
    'C-gate-off: without the threshold the low pair confirms normally (got ' +
      JSON.stringify(ungated.applied) +
      ')',
  );
});

test('E allowClusterKeysGate: only listed clusters apply; unset applies everything', async () => {
  // Two independent exact-text pairs, distinct slugs -> two clean cluster keys.
  const EA = 'Archive every retired branch pointer before deleting the local clone.';
  const EB = 'Snapshot the dashboard layout before refactoring the widget grid.';
  await store.appendRow(
    USER_A,
    row('cc175a0000000007', CONV_1, EA, 'Clean branches before deletion'),
  );
  await store.appendRow(
    USER_A,
    row('cc175a0000000008', CONV_2, EA.toLowerCase(), 'Delete clones after archiving pointers'),
  );
  await store.appendRow(
    USER_A,
    row('cc175a0000000009', CONV_1, EB, 'Save the board design before grid changes'),
  );
  await store.appendRow(
    USER_A,
    row(
      'cc175a000000000a',
      CONV_2,
      EB.toLowerCase(),
      'Store the board design before changing the grid',
    ),
  );
  const groups = rj.planClusters(await store.listRows(USER_A, {}), { grouping: 'entitySlug' });
  const seen = new Map();
  for (const g of groups)
    for (const c of g.clusters) {
      const convs = new Set(c.rows.map((r) => r.conv));
      if (convs.size < 2 || c.rows.length !== 2) continue;
      const ids = c.rows
        .map((r) => r.id)
        .sort()
        .join(',');
      if (/cc175a0000000007/.test(ids)) seen.set('EA', c.key);
      if (/cc175a0000000009/.test(ids)) seen.set('EB', c.key);
    }
  ok(
    seen.get('EA') && seen.get('EB') && seen.get('EA') !== seen.get('EB'),
    'E-setup: two distinct eligible cluster keys planned (got ' + JSON.stringify([...seen]) + ')',
  );
  const yesJudge = {
    zeroLLM: false,
    async call() {
      return {
        verdict: { verdict: 'ok', text: '{"confirm": true, "reason": "stub yes"}' },
        cached: false,
      };
    },
  };
  const gated = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: yesJudge,
    userId: USER_A,
    date: '2026-12-26',
    grouping: 'entitySlug',
    allowClusterKeys: [seen.get('EA')],
  });
  const gIds = gated.applied.flatMap((a) => a.member_ids);
  ok(
    gIds.includes('cc175a0000000007') && gIds.includes('cc175a0000000008'),
    'E-gate-on: allowlisted cluster applied',
  );
  ok(
    !gIds.includes('cc175a0000000009') && !gIds.includes('cc175a000000000a'),
    'E-gate-on: non-listed cluster NOT applied',
  );
  ok(
    gated.skipped.some((s) => s.cluster_key === seen.get('EB') && /allowlist/.test(String(s.why))),
    'E-gate-on: skip names the allowlist reason',
  );
  // Counter-proof direction: option ABSENT -> every judge-ok cluster applies.
  const ungated = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: yesJudge,
    userId: USER_A,
    date: '2026-12-26',
    grouping: 'entitySlug',
  });
  const uIds = ungated.applied.flatMap((a) => a.member_ids);
  ok(
    uIds.includes('cc175a0000000009') && uIds.includes('cc175a000000000a'),
    'E-gate-off: without the option the second cluster confirms normally',
  );
});

test('D unknownGroupingThrows: typo in grouping fails loudly', () => {
  let threw = false;
  try {
    rj.planClusters([], { grouping: 'entityName' });
  } catch (e) {
    threw = /unknown grouping/i.test(e.message);
  }
  ok(threw, 'D: unknown grouping must throw a named error');
});

test('teardown: drop mm_mm175_s3a_eval; db list unchanged', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  assert.deepStrictEqual(dbsAfter, dbsBefore, 'database list must be unchanged');
  await client.close();
});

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
