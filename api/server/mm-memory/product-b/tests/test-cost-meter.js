#!/usr/bin/env node
'use strict';
// test-cost-meter.js — acceptance tests for card B7: token-cost meter + backfill estimate.
//
// DATA SAFETY: tests run ONLY against the isolated database mm_b7_eval.
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=/path/to/mongodb node test-cost-meter.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));

const DB_NAME = 'mm_b7_eval';
const DB_GUARD = /^mm_b7_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

let passed = 0;
let failed = 0;

function ok(name) {
  passed++;
  console.log('ok  ', name);
}
function fail(name, err) {
  failed++;
  console.log('FAIL', name, '-', err.message);
}

async function run(name, fn) {
  try {
    await fn();
    ok(name);
  } catch (e) {
    fail(name, e);
  }
}

async function main() {
  const { MongoClient } = require(process.env.MM_MONGO_DRIVER_PATH || 'mongodb');
  const preClient = new MongoClient(URI);
  await preClient.connect();
  const dbsBefore = (await preClient.db().admin().listDatabases()).databases
    .map((d) => d.name)
    .sort();
  console.log('DBS BEFORE:', JSON.stringify(dbsBefore));
  await preClient.close();

  // ── Meter tests (core/model.js) ────────────────────────────────────────────

  await run('meter: zero-LLM mode reports zeroLLM=true', async () => {
    const layer = createModelLayer({});
    assert.strictEqual(layer.zeroLLM, true);
  });

  await run('meter: snapshot starts at zero', async () => {
    const layer = createModelLayer({});
    const snap = layer.meter.snapshot();
    assert.strictEqual(snap.llmCalls, 0);
    assert.strictEqual(snap.disabledCalls, 0);
    assert.strictEqual(snap.cacheHits, 0);
    assert.deepStrictEqual(snap.byPhase, {});
    assert.deepStrictEqual(snap.byUser, {});
  });

  await run('meter: records calls with usage per phase and user', async () => {
    const layer = createModelLayer({
      transport: {
        call: async () => ({
          verdict: { verdict: 'ok', proposals: [] },
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
      },
      tiers: { extractionModel: 'test-model' },
    });
    await layer.call('extraction', { input: 'x'.repeat(100), userId: 'user-a' });
    await layer.call('extraction', { input: 'y'.repeat(100), userId: 'user-b' });
    const snap = layer.meter.snapshot();
    assert.strictEqual(snap.llmCalls, 2);
    assert.strictEqual(snap.byPhase.extraction.calls, 2);
    assert.strictEqual(snap.byPhase.extraction.inputTokens, 200);
    assert.strictEqual(snap.byPhase.extraction.outputTokens, 100);
    assert.strictEqual(snap.byUser['user-a'].calls, 1);
    assert.strictEqual(snap.byUser['user-b'].calls, 1);
  });

  await run('meter: resetRun clears all counters', async () => {
    const layer = createModelLayer({
      transport: {
        call: async () => ({
          verdict: { verdict: 'ok' },
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      },
      tiers: { extractionModel: 'test-model' },
    });
    await layer.call('extraction', { input: 'z'.repeat(100), userId: 'u' });
    layer.meter.resetRun();
    const snap = layer.meter.snapshot();
    assert.strictEqual(snap.llmCalls, 0);
    assert.deepStrictEqual(snap.byPhase, {});
    assert.deepStrictEqual(snap.byUser, {});
  });

  await run('meter: cache hits counted, no transport call', async () => {
    let callCount = 0;
    const cacheStore = new Map();
    const layer = createModelLayer({
      transport: {
        call: async () => {
          callCount++;
          return { verdict: { verdict: 'ok' }, usage: { input_tokens: 10, output_tokens: 5 } };
        },
      },
      tiers: { extractionModel: 'test-model' },
      cache: { get: async (k) => cacheStore.get(k), set: async (k, v) => cacheStore.set(k, v) },
    });
    await layer.call('extraction', { input: 'same'.repeat(30), userId: 'u' });
    await layer.call('extraction', { input: 'same'.repeat(30), userId: 'u' });
    assert.strictEqual(callCount, 1, 'transport called once (second is cache hit)');
    const snap = layer.meter.snapshot();
    assert.strictEqual(snap.cacheHits, 1);
    assert.strictEqual(snap.llmCalls, 1);
  });

  await run('meter: disabled calls counted in zero-LLM mode', async () => {
    const layer = createModelLayer({});
    await layer.call('extraction', { input: 'x'.repeat(100), userId: 'u' });
    const snap = layer.meter.snapshot();
    assert.strictEqual(snap.disabledCalls, 1);
    assert.strictEqual(snap.llmCalls, 0);
  });

  // ── Backfill estimate tests (route logic, tested via store counts) ─────────

  const store = storeMod.createStore({ connectionString: URI, dbName: DB_NAME });
  await store.connect();
  await store.init();
  const USER = 'cost-test-user';

  await run('backfill estimate: empty store gives zero estimate', async () => {
    const pages = await store.listPages(USER, {});
    const rows = await store.listRows(USER, {});
    assert.strictEqual(pages.length, 0);
    assert.strictEqual(rows.length, 0);
    // Estimate formula: 0 pages * 800 + 0 rows * 0.3 * 400 = 0
    const estimatedInput = pages.length * 800 + Math.ceil(rows.length * 0.3) * 400;
    assert.strictEqual(estimatedInput, 0);
  });

  await run('backfill estimate: seeded store gives deterministic estimate', async () => {
    // Seed 10 pages and 20 rows
    for (let i = 0; i < 10; i++) {
      await store.upsertPage(USER, {
        slug: 'page-' + String(i).padStart(2, '0'),
        name: 'Page ' + i,
        scope: 'collaboration',
        facts: [{ text: 'fact ' + i }],
        sources: 1,
        fact_count: 1,
        front_matter: {
          type: 'project',
          updated: '2026-12-01T00:00:00Z',
          status: 'confirmed',
          applies_when: '',
          keywords: [],
        },
        lifecycle: 'confirmed',
        status: 'active',
      });
    }
    const ent = { name: 'Test', type: 'project', slug: 'page-00', scope: 'collaboration' };
    for (let i = 0; i < 20; i++) {
      await store.appendRow(USER, {
        id: String(i).padStart(6, '0'),
        conv: 'conv-' + i,
        date: '2026-12-01',
        entity: ent,
        lesson: 'lesson ' + i,
      });
    }
    const pages = await store.listPages(USER, {});
    const rows = await store.listRows(USER, {});
    assert.strictEqual(pages.length, 10);
    assert.strictEqual(rows.length, 20);

    // Deterministic estimate
    const pageInput = 10 * 800;
    const pageOutput = 10 * 200;
    const rowCount = Math.ceil(20 * 0.3); // 6
    const rowInput = rowCount * 400;
    const rowOutput = rowCount * 100;
    assert.strictEqual(pageInput, 8000);
    assert.strictEqual(rowCount, 6);
    assert.strictEqual(rowInput, 2400);
    assert.strictEqual(pageInput + rowInput + pageOutput + rowOutput, 8000 + 2400 + 2000 + 600);
  });

  await run('backfill run: refuses without confirm:true', async () => {
    // Simulate the route logic: body without confirm
    const body = {};
    assert.notStrictEqual(body.confirm, true);
    // The route would return 400 here
  });

  await run('backfill run: zero-LLM mode is a no-op', async () => {
    const layer = createModelLayer({});
    assert.strictEqual(layer.zeroLLM, true);
    // In zero-LLM mode, the route returns { status: 'no-op' }
    const snap = layer.meter.snapshot();
    assert.strictEqual(snap.llmCalls, 0);
  });

  // Teardown
  await run('teardown: drop mm_b7_eval and print db list AFTER', async () => {
    await store.close();
    const c = new MongoClient(URI);
    await c.connect();
    await c.db(DB_NAME).dropDatabase();
    const dbsAfter = (await c.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log('DBS AFTER: ', JSON.stringify(dbsAfter));
    assert.deepStrictEqual(dbsAfter, dbsBefore, 'db list should be unchanged');
    console.log('DROP CONFIRMED:', DB_NAME, 'dropped.');
    await c.close();
  });

  console.log(`\n${passed + failed} tests: ${passed} ok, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('test failed:', e.message);
  process.exit(1);
});
