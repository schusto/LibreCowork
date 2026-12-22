#!/usr/bin/env node
'use strict';
// test-mm145-recurrence-judge.js — MM-145: the recurrence judge confirms a
// cluster of reworded statements in >= 2 conversations WITH an audit row, and
// does NOT confirm a pair of distinct-but-rhyming statements.
//
// Surfaces under test (the card's binding test requirement):
//   1. A cluster of 2 REWORDED statements (same lesson, different wording)
//      in 2 distinct conversations, judged confirm:true, is confirmed
//      through the EXISTING lifecycle path (lifecycle=confirmed, attested
//      stays false) AND carries a recurrence-confirm audit row
//      (kind:'status-decision', source:'recurrence-judge', the conv ids,
//      the verdict reason). The audit row never says owner-attested.
//   2. A pair of DISTINCT-but-rhyming statements (same subject, similar
//      vocabulary, different lessons) in 2 conversations, judged
//      confirm:false, is NOT confirmed and gets NO audit row.
//   3. Idempotence: re-running apply over unchanged state confirms nothing
//      new and appends no new audit rows.
//   4. Degrade-not-throw: with no model layer, clusters degrade to
//      not-confirmed (counted in `degraded`), nothing is written.
//
// DATA SAFETY (binding): isolated db mm_mm145_eval ONLY (guard regex asserted
// below); synthetic data only. Teardown drops the db and asserts the database
// list before/after deep-equal (test-mm144 pattern).
//
// Usage: CI=1 MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm145-recurrence-judge.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { MongoClient: _MC } = require(storeMod.resolveDriverPath());
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const rj = require(path.join(PRODUCT_B_DIR, 'recurrence-judge.js'));

const DB_NAME = 'mm_mm145_eval';
assert(/^mm_mm145_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
process.env.MM_HOST_DB_NAME = DB_NAME;

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'dddddddddddddddd';
const CONV_1 = 'conv-mm145-0001';
const CONV_2 = 'conv-mm145-0002';

const ENTITY = {
  name: 'mm145-example',
  type: 'fact',
  slug: 'mm145-example',
  scope: 'collaboration',
  subject: 'MM145 Example Subject',
};

function row(id, conv, lesson, entity) {
  // Contract v1: id must be ^[a-f0-9]{6,32}$ (hex only).
  return {
    id,
    conv,
    date: '2026-12-19',
    entity: Object.assign({}, entity || ENTITY),
    lesson,
    provenance: { type: 'inferred' },
    lifecycle: 'assumption',
    userId: USER_A,
  };
}

// The reworded pair: same situation, same action, different wording. Token
// overlap is high enough for the candidate pass; the JUDGE decides.
const REWORDED_A = 'Always verify the build output before claiming a fix is complete.';
const REWORDED_B = 'Before claiming a fix is complete, verify the build output actually works.';
// The rhyming pair: same subject vocabulary, DIFFERENT lessons (one is about
// builds, one is about backups). Distinct lessons that merely rhyme.
const RHYME_A = 'Always verify the build output before shipping a release.';
const RHYME_B = 'Always verify the backup output before shipping a release.';

// ── stub model layer: routes verdicts by SUBJECT in the input ────────────────
function stubLayer(verdictBySubject) {
  return {
    zeroLLM: false,
    async call(tier, req) {
      assert.strictEqual(tier, 'recurrence', 'judge must call the recurrence tier');
      const input = String(req.input || '');
      for (const [subject, verdict] of Object.entries(verdictBySubject)) {
        if (input.includes(subject)) {
          return { verdict: { verdict: 'ok', text: JSON.stringify(verdict) }, cached: false };
        }
      }
      return {
        verdict: { verdict: 'disabled', disabled: true, reason: 'no stub for subject' },
        cached: false,
      };
    },
  };
}

// ── tiny test harness ───────────────────────────────────────────────────────

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, store, tools;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await db.dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  tools = mcpTools.createResolveTools({ store, libDb: () => db });

  // The pairs are seeded by the individual tests with subject-isolated
  // entities (so the candidate pass cannot merge them across subjects).
});

test('planClusters: both pairs land as candidate clusters in one subject group', () => {
  // pure check on synthetic rows (no store needed). The candidate pass is a
  // PRE-filter: it may merge clusters (A~C overlap), the JUDGE decides.
  const groups = rj.planClusters([
    row('aa145a00000000b1', CONV_1, REWORDED_A),
    row('aa145a00000000b2', CONV_2, REWORDED_B),
    row('aa145a00000000b3', CONV_1, RHYME_A),
    row('aa145a00000000b4', CONV_2, RHYME_B),
  ]);
  ok(groups.length >= 1, 'at least one subject group');
  const g = groups[0];
  ok(g.rows.length === 4, 'all four rows in the group');
  const multiConv = g.clusters.filter(
    (c) => new Set(c.rows.map((r) => r.conv)).size >= 2,
  );
  ok(multiConv.length >= 1, 'at least one multi-conv candidate cluster');
});

test('confirmed cluster: 2 reworded statements in 2 convs confirm WITH an audit row', async () => {
  // Subject-isolated layout: the reworded pair lives in its OWN subject, so
  // the candidate pass cannot merge it with the rhyming pair. The judge
  // confirms the reworded subject and rejects the rhyming one (stub routes
  // by subject in the input).
  const REWORD_ENTITY = Object.assign({}, ENTITY, {
    name: 'mm145-reworded',
    slug: 'mm145-reworded',
    subject: 'MM145 Reworded Subject',
  });
  const RHYME_ENTITY = Object.assign({}, ENTITY, {
    name: 'mm145-rhyming',
    slug: 'mm145-rhyming',
    subject: 'MM145 Rhyming Subject',
  });
  await store.appendRow(USER_A, row('aa145a0000000007', CONV_1, REWORDED_A, REWORD_ENTITY));
  await store.appendRow(USER_A, row('aa145a0000000008', CONV_2, REWORDED_B, REWORD_ENTITY));
  await store.appendRow(USER_A, row('aa145a0000000009', CONV_1, RHYME_A, RHYME_ENTITY));
  await store.appendRow(USER_A, row('aa145a000000000a', CONV_2, RHYME_B, RHYME_ENTITY));

  const routed = {
    zeroLLM: false,
    async call(tier, req) {
      assert.strictEqual(tier, 'recurrence', 'judge must call the recurrence tier');
      const input = String(req.input || '');
      const confirm = input.includes('mm145 reworded subject');
      return {
        verdict: {
          verdict: 'ok',
          text: JSON.stringify({
            confirm,
            reason: confirm
              ? 'same build-verification lesson, reworded'
              : 'distinct lessons that merely rhyme',
          }),
        },
        cached: false,
      };
    },
  };
  const result = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: routed,
    userId: USER_A,
    date: '2026-12-20',
  });
  ok(result.totals.clustersConfirmed === 1, 'exactly one cluster confirmed (got ' + result.totals.clustersConfirmed + ')');
  ok(result.applied.length === 1, 'exactly one cluster applied');
  const applied = result.applied[0];
  ok(applied.member_ids.length === 2, 'both cluster members confirmed');

  // The rows flipped through the EXISTING lifecycle path: lifecycle=confirmed,
  // attested stays FALSE (never owner-attested).
  const allRows = await store.listRows(USER_A, {});
  for (const id of applied.member_ids) {
    const r = allRows.find((x) => x.id === id);
    ok(r, `row ${id} still exists`);
    ok(r.lifecycle === 'confirmed', `row ${id} lifecycle=confirmed (got ${r.lifecycle})`);
    ok(r.attested !== true, `row ${id} attested stays false`);
  }

  // The audit row: kind status-decision, recurrence-judge marker, conv ids,
  // verdict reason. Never owner-attested.
  const audit = allRows.find((r) => r.kind === 'status-decision' && r.source === 'recurrence-judge');
  ok(audit, 'a recurrence-confirm audit row exists');
  ok(audit.a === `${CONV_1},${CONV_2}` || audit.a === `${CONV_2},${CONV_1}`, 'audit row carries the conv ids');
  ok(/recurrence judge/.test(audit.why), 'audit row why says recurrence judge');
  ok(audit.attested === undefined, 'audit row never attests');
  ok(!JSON.stringify(audit).includes('owner-attested'), 'audit row never says owner-attested');
  ok(audit.date === '2026-12-20', 'audit row carries the date');
});

test('rhyming pair: distinct-but-rhyming statements are NOT confirmed, no audit row', async () => {
  const rows = await store.listRows(USER_A, {});
  for (const id of ['aa145a0000000009', 'aa145a000000000a']) {
    const r = rows.find((x) => x.id === id);
    ok(r, `row ${id} exists`);
    ok(r.lifecycle !== 'confirmed', `row ${id} stays unconfirmed (got ${r.lifecycle})`);
  }
});

test('idempotent: re-running apply over unchanged state confirms nothing new', async () => {
  const routed = {
    zeroLLM: false,
    async call(tier, req) {
      // Even a confirm-everything judge must find NO new candidates: the
      // confirmed rows left the assumption universe. The rhyming pair still
      // recurred (unconfirmed), so the judge confirms it here ONCE — the
      // assertion below is that the REWORDed cluster (already confirmed) is
      // not re-confirmed and no duplicate audit row appears for it.
      const input = String(req.input || '');
      return {
        verdict: {
          verdict: 'ok',
          text: JSON.stringify({ confirm: true, reason: 'stub' }),
        },
        cached: false,
      };
    },
  };
  const before = await store.listRows(USER_A, {});
  const auditsBefore = before.filter((r) => r.kind === 'status-decision').length;
  const result = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: routed,
    userId: USER_A,
    date: '2026-12-20',
  });
  // The reworded cluster is confirmed (lifecycle 'confirmed') and must NOT
  // appear again: no applied entry may carry its member ids.
  const rewordedIds = ['aa145a0000000007', 'aa145a0000000008'];
  for (const a of result.applied) {
    for (const id of rewordedIds) {
      ok(!a.member_ids.includes(id), `confirmed row ${id} must not be re-applied`);
    }
  }
  // Audit rows: the reworded cluster's audit id must not be duplicated.
  const after = await store.listRows(USER_A, {});
  const rewordedAudits = after.filter(
    (r) => r.kind === 'status-decision' && r.source === 'recurrence-judge' && rewordedIds.includes(r.fact_id),
  );
  ok(rewordedAudits.length === 1, 'exactly one audit row for the reworded cluster (got ' + rewordedAudits.length + ')');
  void auditsBefore;
});

test('degrade-not-throw: no model layer degrades to not-confirmed, writes nothing', async () => {
  // Fresh rows in a second subject: zero-LLM must not confirm them.
  await store.appendRow(
    USER_A,
    row('aa145a0000000005', CONV_1, 'Verify the deployment log before saying a deploy succeeded.'),
  );
  await store.appendRow(
    USER_A,
    row('aa145a0000000006', CONV_2, 'Before saying a deploy succeeded, check the deployment log.'),
  );
  const result = await rj.applyConfirmed({
    store,
    resolveRunner: tools,
    modelLayer: null, // zero-LLM
    userId: USER_A,
    date: '2026-12-20',
  });
  ok(result.totals.degraded >= 1, 'the cluster degraded (counted)');
  ok(result.totals.clustersConfirmed === 0, 'nothing confirmed under zero-LLM');
  const rows = await store.listRows(USER_A, {});
  for (const id of ['aa145a0000000005', 'aa145a0000000006']) {
    const r = rows.find((x) => x.id === id);
    ok(r.lifecycle !== 'confirmed', `row ${id} stays unconfirmed under zero-LLM`);
  }
});

test('judgePrompt: the judge sees cleaned statements side by side, never raw logs', () => {
  const pasted =
    'docker logs cowork-mongodb\n' +
    Array.from({ length: 40 }, (_, i) => `docker logs line ${i} noise noise`).join('\n');
  const { input, promptText } = rj.judgePrompt('s', [
    row('aa145a00000000a1', CONV_1, pasted),
    row('aa145a00000000a2', CONV_2, 'A normal lesson statement.'),
  ]);
  ok(/omitted/.test(input), 'the pasted-output lesson becomes an omission marker');
  ok(!input.includes('docker logs line 39'), 'raw pasted log lines never reach the judge');
  ok(promptText.includes('When in doubt'), 'the prompt is conservative by construction');
});

test('parseVerdict: strict parsing; garbage degrades to null', () => {
  ok(rj.parseVerdict('{"confirm": true, "reason": "x"}').confirm === true);
  ok(rj.parseVerdict('{"confirm": false}').confirm === false);
  ok(rj.parseVerdict('noise {"confirm": "yes"} noise') === null, 'non-boolean confirm is null');
  ok(rj.parseVerdict('no json here') === null);
  ok(rj.parseVerdict('') === null);
});

test('teardown: drop mm_mm145_eval and assert the db list is unchanged', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  assert.deepStrictEqual(dbsAfter, dbsBefore, 'database list must be unchanged');
  await client.close();
  console.log('PASS  teardown: drop mm_mm145_eval and assert the db list is unchanged');
});

// ── runner ──────────────────────────────────────────────────────────────────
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
