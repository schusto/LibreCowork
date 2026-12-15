#!/usr/bin/env node
'use strict';
// test-mm85-dualwrite-state.js — MM-85: the dual-write probe result must be
// HONEST and SURFACED. readCoexistenceState() carries a `dualWrite` field
// recording the last assertNoDualWrite() outcome:
//   { checked: boolean, detected: boolean, checkedAt?, note? }
// checked=false when the probe had nothing to run against (no upstream URI,
// or any probe error): the check is FAIL-OPEN and absence of a detection is
// NOT proof of no dual-write. detected=true when hits newer than frozenAt
// were found (assertNoDualWrite still throws — the guard keeps enforcing).
//
// DATA SAFETY (binding): runs ONLY against the isolated database mm_b85_eval,
// dropped in teardown with the database list asserted before/after. The
// switch is built with allowNoStore (the startup dual-write check runs before
// any store connection exists), so no MM store is constructed.
//
// Usage: node tests/test-mm85-dualwrite-state.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..', 'product-b');
const coex = require(path.join(PRODUCT_B_DIR, 'coexistence.js'));
const { resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_b85_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b85_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

let pass = 0,
  fail = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail++;
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

function makeSwitch(config) {
  return coex.createCoexistenceSwitch({
    allowNoStore: true, // no audit log / store needed for the probe-state cases
    config: Object.assign({ mmEnabled: true }, config),
  });
}

async function main() {
  const { MongoClient } = require(resolveDriverPath());
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);

  console.log(
    `db list BEFORE: ${(await client.db().admin().listDatabases()).databases
      .map((d) => d.name)
      .sort()
      .join(', ')}`,
  );

  // Marker write so the isolated db actually exists and the teardown
  // isolation assertion is meaningful (the switch itself is allowNoStore).
  await db.collection('mm_b85_marker').insertOne({ _id: 'marker', at: new Date() });

  // ── 1. detection: hit newer than frozenAt => throws AND state says detected
  await test('hit newer than frozenAt: assertNoDualWrite throws and dualWrite.detected=true', async () => {
    const sw = makeSwitch({
      upstreamWriteProbe: async () => [
        { at: new Date(Date.now() + 60000), site: 'sim:add_to_memory' },
      ],
    });
    let err = null;
    try {
      await sw.assertNoDualWrite();
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'dual-write detection must throw');
    assert.ok(
      /MM_ACTIVE/.test(err.message),
      `error must carry MM_ACTIVE code, got: ${err.message}`,
    );
    const state = await sw.readCoexistenceState();
    assert.ok(state.dualWrite, 'readCoexistenceState must include a dualWrite field');
    assert.strictEqual(state.dualWrite.checked, true);
    assert.strictEqual(state.dualWrite.detected, true);
    assert.ok(state.dualWrite.checkedAt instanceof Date, 'checkedAt must be a timestamp');
  });

  // ── 2. clean probe: [] => ok, checked=true, detected=false
  await test('clean probe (no hits): checked=true, detected=false, no throw', async () => {
    const sw = makeSwitch({ upstreamWriteProbe: async () => [] });
    const res = await sw.assertNoDualWrite(); // must not throw
    assert.ok(res.ok);
    const state = await sw.readCoexistenceState();
    assert.ok(state.dualWrite, 'readCoexistenceState must include a dualWrite field');
    assert.strictEqual(state.dualWrite.checked, true);
    assert.strictEqual(state.dualWrite.detected, false);
  });

  // ── 3. fail-open: probe throws => checked=false with a note, no throw
  await test('probe error: fail-open — checked=false with note, assertNoDualWrite does not throw', async () => {
    const sw = makeSwitch({
      upstreamWriteProbe: async () => {
        throw new Error('ECONNREFUSED probe target');
      },
    });
    const res = await sw.assertNoDualWrite(); // fail-open: must not throw
    assert.ok(res.ok, 'a probe error must not block (fail-open)');
    const state = await sw.readCoexistenceState();
    assert.ok(state.dualWrite, 'readCoexistenceState must include a dualWrite field');
    assert.strictEqual(state.dualWrite.checked, false, 'probe error must record checked=false');
    assert.strictEqual(state.dualWrite.detected, false);
    assert.ok(state.dualWrite.note, 'fail-open must carry a plain note saying why');
    assert.ok(
      /ECONNREFUSED probe target/.test(state.dualWrite.note),
      `note must name the probe error, got: ${state.dualWrite.note}`,
    );
  });

  // ── 4. fail-open: no probe configured (no upstream URI) => checked=false
  await test('no probe configured: fail-open — checked=false with a no-probe note', async () => {
    const sw = makeSwitch({}); // no upstreamWriteProbe
    const res = await sw.assertNoDualWrite(); // must not throw
    assert.ok(res.ok);
    const state = await sw.readCoexistenceState();
    assert.ok(state.dualWrite, 'readCoexistenceState must include a dualWrite field');
    assert.strictEqual(state.dualWrite.checked, false);
    assert.strictEqual(state.dualWrite.detected, false);
    assert.ok(
      /probe/i.test(state.dualWrite.note || ''),
      `no-probe note must say the probe is unavailable, got: ${state.dualWrite.note}`,
    );
  });

  // ── 5. MM off: nothing frozen, nothing to check; state still carries the field
  await test('MM off: assertNoDualWrite passes without checking; dualWrite field present', async () => {
    const sw = makeSwitch({
      mmEnabled: false,
      upstreamWriteProbe: async () => [{ at: new Date(Date.now() + 60000) }],
    });
    const res = await sw.assertNoDualWrite(); // must not throw, nothing frozen
    assert.ok(res.ok);
    assert.strictEqual(res.frozen, false);
    const state = await sw.readCoexistenceState();
    assert.ok(state.dualWrite, 'state shape must always include dualWrite');
    assert.strictEqual(state.dualWrite.checked, false, 'MM off: no check ran');
  });

  // ── 6. state shape: dualWrite is always present, even before any check
  await test('state shape: dualWrite present from the start (never-check recorded)', async () => {
    const sw = makeSwitch({ upstreamWriteProbe: async () => [] });
    const state = await sw.readCoexistenceState();
    assert.ok(state.dualWrite, 'readCoexistenceState must always include dualWrite');
    assert.strictEqual(state.dualWrite.checked, false);
    assert.strictEqual(state.dualWrite.detected, false);
    assert.ok(
      /never|not.*run|no check/i.test(state.dualWrite.note || ''),
      `initial note must say no check has run, got: ${state.dualWrite.note}`,
    );
  });

  // ── teardown: drop mm_b85_eval, prove db list identical ────────────────────
  await test('teardown: drop mm_b85_eval; db list before/after identical', async () => {
    const before = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    assert.ok(before.includes(DB_NAME), 'isolated db must exist before teardown');
    await db.dropDatabase();
    const after = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    assert.deepStrictEqual(
      after,
      before.filter((n) => n !== DB_NAME),
      'database list after teardown must equal the pre-test list (isolated db gone)',
    );
    console.log(
      `db list AFTER drop: ${after.join(', ')} (${DB_NAME} absent: ${!after.includes(DB_NAME)})`,
    );
  });

  await client.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('failures: ' + failures.join('; '));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
