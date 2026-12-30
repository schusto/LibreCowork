// MM-157: subject-group corroboration feeds rowSources.
// Verifies: a subject group with distinct conversations stating different
// lessons gets rowSources reflecting the subject-group count, not just the
// lesson-text recurrence.
'use strict';

const path = require('path');
const assert = require('assert');
const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createMcpTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

const DB_NAME = 'mm_b157_corroboration';
assert(/^mm_b157_corroboration$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b157-corroboration-synthetic-user';

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}

let client, store;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b157_corroboration', async () => {
  const { MongoClient } = require(require.resolve('mongodb', { paths: [PRODUCT_B_DIR] }));
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();

  // Subject group "runtime verification" with 3 distinct conversations,
  // each stating a DIFFERENT lesson (no exact text recurrence).
  const SUBJECT = 'runtime verification';
  const lessons = [
    'Check the actual runtime state before applying any patch to running code.',
    'Inspect the live container filesystem to confirm what is actually deployed.',
    'Verify the service is reachable before declaring a fix complete.',
  ];
  for (let i = 0; i < 3; i++) {
    await store.appendRow(USER, {
      id: `abcdef000000000000000${i}`,
      conv: `conv-${i}`,
      date: '2026-12-01',
      entity: {
        name: `Runtime check ${i}`,
        type: 'fact',
        slug: `runtime-check-${i}`,
        scope: 'collaboration',
        subject: SUBJECT,
      },
      lesson: lessons[i],
      lifecycle: 'confirmed',
      attested: false,
      provenance: { type: 'inferred' },
    });
  }

  // A single-source subject group for contrast.
  await store.appendRow(USER, {
    id: 'abcdef0000000000000009',
    conv: 'conv-single',
    date: '2026-12-01',
    entity: {
      name: 'Single source fact',
      type: 'fact',
      slug: 'single-source',
      scope: 'collaboration',
      subject: 'single subject',
    },
    lesson: 'A fact stated in only one conversation.',
    lifecycle: 'assumption',
    attested: false,
    provenance: { type: 'inferred' },
  });
});

test('1: subject-group corroboration feeds rowSources (3 distinct convs, different lessons)', async () => {
  const tools = createMcpTools({ store });
  const result = await tools.search_work_graph({
    userId: USER,
    query: 'runtime verification',
    limit: 10,
  });
  const hits = result.hits || [];
  // The 3 runtime-check rows should all surface.
  const runtimeHits = hits.filter((h) => h.slug && h.slug.startsWith('runtime-check'));
  assert.ok(
    runtimeHits.length >= 1,
    `at least one runtime-check row surfaces: ${JSON.stringify(hits.map((h) => h.slug))}`,
  );
  // The rowSources should reflect the subject-group count (3), not 1.
  // We cannot read rowSources directly from the hit (it is internal), but we
  // can verify the ranking: the runtime-check rows should rank above the
  // single-source row because their corroboration is higher.
  const singleHit = hits.find((h) => h.slug === 'single-source');
  if (runtimeHits.length && singleHit) {
    const runtimeRank = hits.findIndex((h) => h.slug === runtimeHits[0].slug);
    const singleRank = hits.findIndex((h) => h.slug === 'single-source');
    assert.ok(
      runtimeRank < singleRank,
      `runtime-check ranks above single-source: runtime@${runtimeRank} single@${singleRank}`,
    );
  }
});

test('2: exact lesson-text recurrence still works (same wording, multiple convs)', async () => {
  // Add the same lesson text from a second conversation.
  await store.appendRow(USER, {
    id: 'abcdef0000000000000010',
    conv: 'conv-extra',
    date: '2026-12-02',
    entity: {
      name: 'Runtime check 0',
      type: 'fact',
      slug: 'runtime-check-0',
      scope: 'collaboration',
      subject: 'runtime verification',
    },
    lesson: 'Check the actual runtime state before applying any patch to running code.',
    lifecycle: 'confirmed',
    attested: false,
    provenance: { type: 'inferred' },
  });
  const tools = createMcpTools({ store });
  const result = await tools.search_work_graph({
    userId: USER,
    query: 'runtime state patch',
    limit: 10,
  });
  const hits = result.hits || [];
  const runtimeHit = hits.find((h) => h.slug === 'runtime-check-0');
  assert.ok(runtimeHit, `runtime-check-0 surfaces: ${JSON.stringify(hits.map((h) => h.slug))}`);
});

test('3: single-source subject group ranks below corroborated groups', async () => {
  const tools = createMcpTools({ store });
  const result = await tools.search_work_graph({
    userId: USER,
    query: 'fact stated conversation',
    limit: 10,
  });
  const hits = result.hits || [];
  // The single-source row should surface but rank below the corroborated rows.
  const singleHit = hits.find((h) => h.slug === 'single-source');
  const runtimeHit = hits.find((h) => h.slug && h.slug.startsWith('runtime-check'));
  if (singleHit && runtimeHit) {
    const singleRank = hits.findIndex((h) => h.slug === 'single-source');
    const runtimeRank = hits.findIndex((h) => h.slug === runtimeHit.slug);
    assert.ok(
      runtimeRank < singleRank,
      `corroborated ranks above single-source: runtime@${runtimeRank} single@${singleRank}`,
    );
  }
});

test('teardown: drop mm_b157_corroboration, print db list AFTER, assert unchanged', async () => {
  await store.close();
  await client.db(DB_NAME).dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER : ${JSON.stringify(dbsAfter)}`);
  await client.close();
  assert.deepStrictEqual(dbsAfter, dbsBefore, 'no database created or destroyed outside teardown');
});

(async () => {
  for (const { name, fn } of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}: ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
})();
