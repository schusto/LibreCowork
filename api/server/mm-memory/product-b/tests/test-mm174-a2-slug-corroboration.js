// MM-174 A2: entity-slug corroboration feeds rowSources as the THIRD
// max() input in searchWorkGraph (alongside exact-text recurrence and
// subject-group recurrence). Why: under the new entity model the prompts
// fill entity.subject with clause-shaped text (measured live 2026-12-29:
// 587 subject-keys for 594 rows, only 6-7 groups spanning >=2 convs), so
// the MM-157 subject map is near-paralyzed for ranking even though the
// ENTITY-SLUG dimension spans dozens of conversations per hub (top sizes
// 82/30/21). Retrieval may use the loosest unit (MM-157 principle);
// promotion keeps the strictest (MM-144 principle, untouched here).
'use strict';

const path = require('path');
const assert = require('assert');
const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createMcpTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

const DB_NAME = 'mm_b174_a2';
assert(/^mm_b174_a2$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b174-a2-synthetic-user';

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}

let client, store;
let dbsBefore = [];

test('connect, record db list BEFORE, drop and seed mm_b174_a2', async () => {
  const { MongoClient } = require(require.resolve('mongodb', { paths: [PRODUCT_B_DIR] }));
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();

  // THE A2 CASE: five distinct conversations carry DIFFERENT lessons with
  // DIFFERENT clause-shaped subjects, but the SAME entity slug. Neither the
  // exact-text map nor the subject map exceeds 1 conversation for any of
  // these rows; only the entity-slug map sees the corroboration (5).
  const HUB = 'adapt-to-user-corrections-on-assumptions';
  const hubLessons = [
    'When the user corrects an assumption, persist the correction immediately.',
    'A user pushback on an inferred fact means the inference was wrong.',
    'Treat corrections on assumptions as higher priority than new extractions.',
    'Do not argue with the user about their own stated facts.',
    'Re-check the ledger before repeating something the user already corrected.',
  ];
  for (let i = 0; i < 5; i++) {
    await store.appendRow(USER, {
      id: `a2f000000000000000000${i}`,
      conv: `conv-hub-${i}`,
      date: '2026-12-01',
      entity: {
        name: `Correction handling facet ${i}`,
        type: 'fact',
        slug: HUB,
        scope: 'collaboration',
        subject: `when correcting assumption wording variant ${i} matters differently`,
      },
      lesson: hubLessons[i],
      lifecycle: 'confirmed',
      attested: false,
      provenance: { type: 'inferred' },
    });
  }

  // CONTROL: one conversation, own slug, single distinct-subject statement.
  await store.appendRow(USER, {
    id: 'a2f0000000000000000009',
    conv: 'conv-lonely',
    date: '2026-12-01',
    entity: {
      name: 'Lonely fact',
      type: 'fact',
      slug: 'lonely-singleton',
      scope: 'collaboration',
      subject: 'a singleton statement nobody repeated',
    },
    lesson: 'The nomic embedder serves on port nine thousand locally.',
    lifecycle: 'assumption',
    attested: false,
    provenance: { type: 'inferred' },
  });
});

test('1: same-slug rows across 5 convs surface hit.sources >= 5 (third max input)', async () => {
  const tools = createMcpTools({ store });
  const result = await tools.search_work_graph({
    userId: USER,
    query: 'user corrects assumption',
    limit: 10,
  });
  const hits = result.hits || [];
  const hubHits = hits.filter((h) => h.slug === 'adapt-to-user-corrections-on-assumptions');
  assert.ok(
    hubHits.length >= 1,
    `at least one hub-row surfaces: ${JSON.stringify(hits.map((h) => h.slug))}`,
  );
  assert.strictEqual(
    hubHits[0].sources,
    5,
    `hub row carries entity-slug corroboration sources=5, got ${hubHits[0].sources}`,
  );
});

test('2: single-slug control row is NOT inflated (no sources inflation below 2)', async () => {
  const tools = createMcpTools({ store });
  const result = await tools.search_work_graph({
    userId: USER,
    query: 'nomic embedder port',
    limit: 10,
  });
  const hits = result.hits || [];
  const lonely = hits.find((h) => h.slug === 'lonely-singleton');
  assert.ok(lonely, `control row surfaces: ${JSON.stringify(hits.map((h) => h.slug))}`);
  assert.ok(
    lonely.sources === undefined || lonely.sources < 2,
    `control row carries no corroboration inflation, got sources=${lonely.sources}`,
  );
});

test('teardown: drop mm_b174_a2, print db list AFTER, assert unchanged', async () => {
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
