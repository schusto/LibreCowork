#!/usr/bin/env node
'use strict';
// test-digest.js — acceptance tests for card B6: deterministic review digest.
//
// DATA SAFETY: tests run ONLY against the isolated database mm_b6_eval.
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=/path/to/mongodb node test-digest.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createDigest } = require(path.join(PRODUCT_B_DIR, 'digest.js'));

const DB_NAME = 'mm_b6_eval';
const DB_GUARD = /^mm_b6_eval/;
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
  // Record db list before
  const { MongoClient } = require(process.env.MM_MONGO_DRIVER_PATH || 'mongodb');
  const preClient = new MongoClient(URI);
  await preClient.connect();
  const dbsBefore = (await preClient.db().admin().listDatabases()).databases
    .map((d) => d.name)
    .sort();
  console.log('DBS BEFORE:', JSON.stringify(dbsBefore));
  await preClient.close();

  const store = storeMod.createStore({ connectionString: URI, dbName: DB_NAME });
  await store.connect();
  await store.init();

  const USER = 'digest-test-user';
  const digest = createDigest({ store, staleDays: 30 });

  // Seed synthetic data
  await run('seed: pages and ledger rows', async () => {
    const pages = [
      {
        slug: 'alpha',
        name: 'Alpha',
        scope: 'collaboration',
        lifecycle: 'confirmed',
        status: 'active',
        facts: [{ text: 'fact 1' }, { text: 'fact 2' }],
        sources: 3,
        fact_count: 2,
        front_matter: {
          type: 'project',
          updated: '2026-12-01T00:00:00Z',
          status: 'confirmed',
          applies_when: '',
          keywords: [],
        },
      },
      {
        slug: 'beta',
        name: 'Beta',
        scope: 'person',
        lifecycle: 'assumption',
        status: 'active',
        facts: [{ text: 'assumption text' }],
        sources: 1,
        fact_count: 1,
        front_matter: {
          type: 'person',
          updated: '2026-12-10T00:00:00Z',
          status: 'assumption',
          applies_when: '',
          keywords: [],
        },
      },
      {
        slug: 'gamma',
        name: 'Gamma',
        scope: 'context',
        lifecycle: 'tombstone',
        status: 'tombstone',
        facts: [],
        sources: 0,
        fact_count: 0,
        front_matter: {
          type: 'context',
          updated: '2026-01-01T00:00:00Z',
          status: 'tombstone',
          applies_when: '',
          keywords: [],
        },
      },
      {
        slug: 'delta',
        name: 'Delta',
        scope: 'collaboration',
        lifecycle: 'assumption',
        status: 'active',
        facts: [{ text: 'two-source fact' }],
        sources: 2,
        fact_count: 1,
        front_matter: {
          type: 'project',
          updated: '2026-12-11T00:00:00Z',
          status: 'assumption',
          applies_when: '',
          keywords: [],
        },
      },
    ];
    for (const p of pages) await store.upsertPage(USER, p);

    // Contract v1 lessonRow requires: id, conv, date, entity, lesson.
    // entity requires: name, type, slug, scope.
    const ent = (slug) => ({ name: 'Alpha', type: 'project', slug, scope: 'collaboration' });
    const rows = [
      {
        id: 'aaaa01',
        conv: 'conv-1',
        date: '2026-12-01',
        entity: ent('alpha'),
        lesson: 'lesson one',
      },
      {
        id: 'bbbb02',
        conv: 'conv-2',
        date: '2026-12-02',
        entity: ent('beta'),
        lesson: 'lesson two',
      },
      { id: 'cccc03', kind: 'supersede', a: 'alpha', b: 'beta', date: '2026-12-03' },
      { id: 'dddd04', kind: 'link', a: 'alpha', b: 'gamma', date: '2026-12-04' },
    ];
    for (const r of rows) await store.appendRow(USER, r);
  });

  await run('digest: total page count', async () => {
    const d = await digest.generate(USER);
    assert.strictEqual(d.pages.total, 4);
  });

  await run('digest: lifecycle counts', async () => {
    const d = await digest.generate(USER);
    assert.strictEqual(d.pages.by_lifecycle.confirmed, 1);
    assert.strictEqual(d.pages.by_lifecycle.assumption, 2);
    assert.strictEqual(d.pages.by_lifecycle.tombstone, 1);
    assert.strictEqual(d.pages.by_lifecycle.superseded, 0);
  });

  await run('digest: status counts', async () => {
    const d = await digest.generate(USER);
    assert.strictEqual(d.pages.by_status.active, 3);
    assert.strictEqual(d.pages.by_status.tombstone, 1);
  });

  await run('digest: total facts and sources', async () => {
    const d = await digest.generate(USER);
    assert.strictEqual(d.pages.total_facts, 4); // 2 + 1 + 0 + 1
    assert.strictEqual(d.pages.total_sources, 6); // 3 + 1 + 0 + 2
  });

  await run('digest: ledger counts', async () => {
    const d = await digest.generate(USER);
    assert.strictEqual(d.ledger.total, 4);
    assert.strictEqual(d.ledger.lessons, 2);
    assert.strictEqual(d.ledger.by_kind.supersede, 1);
    assert.strictEqual(d.ledger.by_kind.link, 1);
  });

  await run('digest: assumptions', async () => {
    const d = await digest.generate(USER);
    assert.strictEqual(d.assumptions.awaiting_review, 2); // beta + delta
    assert.strictEqual(d.assumptions.two_source_ready, 1); // delta (sources >= 2)
  });

  await run('digest: staleness (gamma updated 2026-01-01, > 30 days ago)', async () => {
    const d = await digest.generate(USER);
    assert(d.staleness.stale_count >= 1, 'expected at least 1 stale page');
    const slugs = d.staleness.stale_pages.map((p) => p.slug);
    assert(slugs.includes('gamma'), 'gamma should be stale');
  });

  await run('digest: generated_at is a valid ISO timestamp', async () => {
    const d = await digest.generate(USER);
    assert(/^\d{4}-\d{2}-\d{2}T/.test(d.generated_at), 'generated_at should be ISO');
  });

  await run('digest: zero-LLM (no model import in digest.js)', async () => {
    const fs = require('fs');
    const code = fs.readFileSync(path.join(PRODUCT_B_DIR, 'digest.js'), 'utf8');
    assert(
      !code.includes('model') || code.includes('no model'),
      'digest.js should not import model',
    );
    assert(!code.includes('fetch('), 'digest.js should not make network calls');
    assert(
      !code.includes('require(') ||
        code.match(/require\([^)]+\)/g).every((r) => !r.includes('model') && !r.includes('fetch')),
      'no model/fetch requires',
    );
  });

  await run('digest: userId scoping (other user sees empty)', async () => {
    const d = await digest.generate('other-user');
    assert.strictEqual(d.pages.total, 0);
    assert.strictEqual(d.ledger.total, 0);
  });

  // Teardown
  await run('teardown: drop mm_b6_eval and print db list AFTER', async () => {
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
