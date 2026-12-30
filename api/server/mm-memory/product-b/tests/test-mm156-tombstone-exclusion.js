// MM-156: tombstone pages and rows never surface as search hits.
// Verifies: the product layer skips tombstone pages, the core backstop
// excludes tombstone documents, and a tombstoned row's content does not
// appear in search results.
'use strict';

const path = require('path');
const assert = require('assert');
const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createMcpTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const { hybridSearch } = require(path.join(MM_DIR, 'core', 'search.js'));

const DB_NAME = 'mm_b156_tombstone';
assert(/^mm_b156_tombstone$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b156-tombstone-synthetic-user';

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}

let client, store;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b156_tombstone', async () => {
  const { MongoClient } = require(require.resolve('mongodb', { paths: [PRODUCT_B_DIR] }));
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();

  // Seed: one active row + page, one tombstoned row + page.
  await store.appendRow(USER, {
    id: 'abcdef0000000000000001',
    conv: 'conv-a',
    date: '2026-12-01',
    entity: { name: 'Erik born in Siegen', type: 'fact', slug: 'erik-siegen', scope: 'person' },
    lesson: 'Erik was born in Siegen, Germany in 1967.',
    lifecycle: 'confirmed',
    attested: false,
    provenance: { type: 'inferred' },
  });
  await store.upsertPage(USER, {
    slug: 'erik-siegen',
    name: 'Erik born in Siegen',
    status: 'active',
    lifecycle: 'confirmed',
    scope: 'person',
    facts: [{ text: 'Erik was born in Siegen, Germany in 1967.' }],
    see_also: [],
    sources: 1,
    fact_count: 1,
    updated: '2026-12-01T00:00:00Z',
    front_matter: {
      title: 'Erik born in Siegen',
      scope: 'person',
      links: [],
      updated: '2026-12-01T00:00:00Z',
    },
  });

  await store.appendRow(USER, {
    id: 'abcdef0000000000000002',
    conv: 'conv-b',
    date: '2026-12-01',
    entity: {
      name: 'Erik born in Siegen (old)',
      type: 'fact',
      slug: 'erik-siegen-old',
      scope: 'person',
    },
    lesson: 'Erik was born in Siegen, Germany. (tombstoned duplicate)',
    lifecycle: 'tombstone',
    attested: false,
    provenance: { type: 'inferred' },
    invalid_at: '2026-12-15T00:00:00Z',
    reason: 'duplicate of erik-siegen',
  });
  await store.upsertPage(USER, {
    slug: 'erik-siegen-old',
    name: 'Erik born in Siegen (old)',
    status: 'tombstone',
    scope: 'person',
    facts: [
      { text: 'Erik was born in Siegen, Germany. (tombstoned duplicate)', lifecycle: 'tombstone' },
    ],
    see_also: [],
    sources: 1,
    fact_count: 1,
    updated: '2026-12-15T00:00:00Z',
    front_matter: {
      title: 'Erik born in Siegen (old)',
      scope: 'person',
      links: [],
      updated: '2026-12-15T00:00:00Z',
    },
  });
});

test('1: search_work_graph excludes tombstone pages', async () => {
  const tools = createMcpTools({ store });
  const result = await tools.search_work_graph({
    userId: USER,
    query: 'Erik born in Siegen',
    limit: 10,
  });
  const slugs = (result.hits || []).map((h) => h.slug);
  assert.ok(slugs.includes('erik-siegen'), `active page surfaces: ${JSON.stringify(slugs)}`);
  assert.ok(
    !slugs.includes('erik-siegen-old'),
    `tombstone page excluded: ${JSON.stringify(slugs)}`,
  );
});

test('2: core hybridSearch backstop excludes tombstone documents', async () => {
  // Build a documents map that includes a tombstone doc (simulating a code
  // path that does not filter at the product layer).
  const documents = {
    'erik-siegen': {
      slug: 'erik-siegen',
      name: 'Erik born in Siegen',
      summary: 'Erik was born in Siegen, Germany in 1967.',
      lifecycle: 'confirmed',
      rowSources: 1,
    },
    'erik-siegen-old': {
      slug: 'erik-siegen-old',
      name: 'Erik born in Siegen (old)',
      summary: 'Erik was born in Siegen, Germany. (tombstoned duplicate)',
      lifecycle: 'tombstone',
      rowSources: 1,
    },
  };
  const semantic = [
    { id: 'erik-siegen', score: 0.9 },
    { id: 'erik-siegen-old', score: 0.8 },
  ];
  const keyword = [
    { id: 'erik-siegen', score: 3 },
    { id: 'erik-siegen-old', score: 2 },
  ];
  const result = await hybridSearch(
    { query: 'Erik born in Siegen', limit: 10 },
    { documents, vectorSearch: async () => semantic, keywordSearch: async () => keyword },
  );
  const slugs = (result.hits || []).map((h) => h.slug);
  assert.ok(slugs.includes('erik-siegen'), `active page surfaces: ${JSON.stringify(slugs)}`);
  assert.ok(
    !slugs.includes('erik-siegen-old'),
    `tombstone doc excluded by core backstop: ${JSON.stringify(slugs)}`,
  );
});

test('3: list_assumptions unaffected (tombstone rows already excluded there)', async () => {
  const tools = createMcpTools({ store });
  const result = await tools.list_assumptions({ userId: USER, limit: 10 });
  // The tombstoned row is not an assumption (lifecycle='tombstone'), so it
  // should not appear. The active row is confirmed, also not an assumption.
  // This test verifies the tombstone row does not leak into the queue.
  const texts = result.assumptions.map((a) => a.text);
  assert.ok(
    !texts.some((t) => String(t).includes('tombstoned duplicate')),
    `tombstone row not in review queue`,
  );
});

test('teardown: drop mm_b156_tombstone, print db list AFTER, assert unchanged', async () => {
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
