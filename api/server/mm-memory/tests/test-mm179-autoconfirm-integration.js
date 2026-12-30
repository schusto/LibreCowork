#!/usr/bin/env node
'use strict';
// test-mm179-autoconfirm-integration.js — MM-179 owner ruling: "This must be
// part of every ingestion, rebuild or nightly run." The sweep therefore runs
// INSIDE createIngestionLoop's runPass end-block (product-b/autoconfirm.js).
// This suite pins that wiring END TO END against an isolated database; if the
// loop block is removed, the named assertion AUTOCONFIRM-SWEEP-IN-RUNPASS
// goes RED (standing counter-proof rule).
//
// DATA SAFETY (binding): runs ONLY against mm_ac179_int_eval (guard below);
// synthetic rows only; teardown drops the db with the database list asserted
// unchanged. No model layer needed (the sweep is deterministic code, zero
// LLM). LibreChat never opened.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm179-autoconfirm-integration.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..', 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_ac179_int_eval'; // isolated test db, never anything else
assert(/^mm_ac179_int_eval/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const UID = 'ac179-test-user';

const results = [];
const pending = [];
function test(name, fn) {
  const done = (ok, error) => {
    results.push({ name, ok, error });
    if (ok) console.log(`  ok  ${name}`);
    else console.error(`  FAIL ${name}: ${error}`);
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(
        r.then(
          () => done(true),
          (e) => done(false, e.message),
        ),
      );
      return;
    }
    done(true);
  } catch (e) {
    done(false, e.message);
  }
}

let client;
let dbsBefore;

async function setup() {
  const { MongoClient } = require(
    require.resolve('mongodb', {
      paths: [PRODUCT_B_DIR, path.resolve(__dirname, '..', '..', '..')],
    }),
  );
  client = new MongoClient(URI);
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  assert(!dbsBefore.includes(DB_NAME), 'precondition: test db must not pre-exist');
}

function fakeAdapter(turnsByConv) {
  const noopAsync = async () => {};
  return {
    connect: noopAsync,
    close: noopAsync,
    initState: noopAsync,
    getPointer: async () => null,
    setPointer: noopAsync,
    advancePointers: noopAsync,
    listUserIds: async () => [],
    readConversations: async () => turnsByConv || [],
  };
}

(async () => {
  await setup();
  const store = storeMod.createStore({ connectionString: URI, dbName: DB_NAME });
  await store.init();

  // ── fixtures (synthetic, C8-clean) ────────────────────────────────────────
  // Subject group reaching TWO real conversations across two separately
  // appended assumption rows -> RULE-2 candidates for the retrospective
  // sweep. They are inserted directly via appendRow (NOT through persistRow),
  // so the forward MM-154 promotion inside persistRow did NOT already fire:
  // this reproduces exactly the gap the retrospective pass exists to close.
  const sharedSubject = 'Always re-run the parity audit before shipping migrations.';
  const rowA = {
    id: 'a1'.padEnd(16, '0'),
    conv: 'conv-real-A',
    date: '2026-12-01',
    entity: {
      name: 'Parity audits',
      type: 'fact',
      slug: 'parity-audits-ac179',
      scope: 'collaboration',
      subject: sharedSubject,
    },
    lesson: sharedSubject + ' The ledger comparison catches silent drift.',
    lifecycle: 'assumption',
    attested: false,
    provenance: { type: 'user', name: 'synthetic A' },
    domain: 'world',
  };
  const rowB = {
    id: 'b2'.padEnd(16, '0'),
    conv: 'conv-real-B',
    date: '2026-12-02',
    entity: {
      name: 'Parity audits',
      type: 'fact',
      slug: 'parity-audits-ac179',
      scope: 'collaboration',
      subject: sharedSubject,
    },
    lesson: sharedSubject + ' Especially after extraction-core rewrites.',
    lifecycle: 'assumption',
    attested: false,
    provenance: { type: 'user', name: 'synthetic B' },
    domain: 'world',
  };
  // Single-source control row: stays assumption forever under both rules.
  const rowC = {
    id: 'c3'.padEnd(16, '0'),
    conv: 'conv-real-C',
    date: '2026-12-03',
    entity: {
      name: 'Unrelated',
      type: 'fact',
      slug: 'unrelated-ac179',
      scope: 'collaboration',
      subject: 'Widget calibration needs fresh reference weights each quarter.',
    },
    lesson: 'Widget calibration needs fresh reference weights each quarter.',
    lifecycle: 'assumption',
    attested: false,
    provenance: { type: 'user', name: 'synthetic C' },
    domain: 'world',
  };

  test('ARRANGE: three assumption rows appended without persistRow (MM-154 forward path never fired)', async () => {
    await store.appendRow(UID, rowA);
    await store.appendRow(UID, rowB);
    await store.appendRow(UID, rowC);
    const rows = await store.listRows(UID, { kind: null });
    assert.strictEqual(rows.length, 3, 'fixture count drifted');
    assert.ok(
      rows.every((r) => r.lifecycle === 'assumption'),
      'fixtures must start unconfirmed',
    );
  });

  await Promise.all(pending);

  // ── THE wired behavior ─────────────────────────────────────────────────────
  let summary;
  test('RUNPASS: a full nightly-style pass WITH ZERO conversations still executes the sweep', async () => {
    const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
    const loop = createIngestionLoop({
      store,
      modelLayer: {},
      ingestAdapter: fakeAdapter([]), // no transcripts: auxiliary passes only
      config: { memory: { mm: { enabled: true } } },
    });
    summary = await loop.runPass({ userId: UID });
    assert(
      Array.isArray(summary.autoConfirm),
      `summary.autoConfirm missing/wrong shape: ${JSON.stringify(summary.autoConfirm)}`,
    );
  });

  await Promise.all(pending);

  test('AUTOCONFIRM-SWEEP-IN-RUNPASS: rule-2 pair promoted by the RUN itself, control untouched', async () => {
    const ac = summary.autoConfirm[0];
    assert(
      ac && ac.userId === UID,
      `per-user sweep entry absent: ${JSON.stringify(summary.autoConfirm)}`,
    );
    assert.strictEqual(ac.rule2, 2, `expected 2 rule-2 candidates, got ${ac.rule2}`);
    assert.strictEqual(ac.promoted, 2, `expected 2 promotions, got ${ac.promoted}`);
    const rows = await store.listRows(UID, {});
    const byId = Object.fromEntries(rows.filter((r) => r.lesson).map((r) => [r.id, r]));
    assert.strictEqual(byId[rowA.id].lifecycle, 'confirmed', 'row A not promoted by the run');
    assert.strictEqual(byId[rowB.id].lifecycle, 'confirmed', 'row B not promoted by the run');
    assert.strictEqual(byId[rowC.id].lifecycle, 'assumption', 'single-source control leaked');
    // attestation contract: machine confirms, NEVER attests
    assert.strictEqual(byId[rowA.id].attested, false, 'promotion touched attested');
    assert.strictEqual(byId[rowB.id].attested, false, 'promotion touched attested');
    // audit trail names rule + evidence + ruling
    const audits = rows.filter((r) => r.kind === 'status-decision' && r.source === 'mm179-sweep');
    assert.strictEqual(audits.length, 2, `expected 2 audits, got ${audits.length}`);
    assert.ok(
      audits.every((a) => /two-conversation corroboration/.test(a.why)),
      'audit why lacks rule-2 wording',
    );
  });

  test('IDEMPOTENT: second run-pass promotes nothing further (candidate pool drains)', async () => {
    const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
    const loop = createIngestionLoop({
      store,
      modelLayer: {},
      ingestAdapter: fakeAdapter([]),
      config: { memory: { mm: { enabled: true } } },
    });
    const s2 = await loop.runPass({ userId: UID });
    const ac2 = s2.autoConfirm[0];
    assert.strictEqual(ac2.rule2, 0, `rerun saw rule2=${ac2.rule2}, expected 0`);
    assert.strictEqual(ac2.promoted, 0, `rerun promoted ${ac2.promoted}, expected 0`);
  });

  // Serialization matters: the KNOB test APPENDS a new candidate (row D). If
  // it shared the event loop with the idempotence pass above, row D would
  // legitimately appear as a candidate there (measured: rule2=1). Await the
  // queue before queuing any state-mutating test.
  await Promise.all(pending);
  pending.length = 0;

  test('KNOB: passes.autoConfirm=false disables the in-run sweep (opt-out honored)', async () => {
    // Make a fresh candidate appear, then prove the disabled run skips it.
    const rowD = Object.assign({}, rowA, {
      id: 'd4'.padEnd(16, '0'),
      conv: 'conv-real-D',
      lesson: sharedSubject + ' A third restatement keeps the group corroborated.',
    });
    await store.appendRow(UID, rowD);
    const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
    const loop = createIngestionLoop({
      store,
      modelLayer: {},
      ingestAdapter: fakeAdapter([]),
      config: { memory: { mm: { enabled: true, ingest: { passes: { autoConfirm: false } } } } },
    });
    const s3 = await loop.runPass({ userId: UID });
    assert.deepStrictEqual(s3.autoConfirm, {
      enabled: false,
      reason: 'pass-disabled (default on; disable via memory.mm.ingest.passes.autoConfirm)',
    });
    const rows = await store.listRows(UID, {});
    const d = rows.find((r) => r.id === rowD.id);
    assert.strictEqual(d.lifecycle, 'assumption', 'disabled run must not promote');
  });

  await Promise.all(pending);

  // ── teardown ───────────────────────────────────────────────────────────────
  test('teardown: drop the eval db and assert the database list is unchanged', async () => {
    await store.close();
    await client.db(DB_NAME).dropDatabase();
    const dbsAfter = (await client.db().admin().listDatabases()).databases
      .map((d) => d.name)
      .sort();
    assert.deepStrictEqual(dbsAfter, dbsBefore, 'database list drifted across the run');
    await client.close();
  });

  await Promise.all(pending);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(`FATAL: ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
