// MM-154: automatic two-source promotion test.
// Verifies: a row whose subject group reaches 2+ distinct conversations is
// promoted to lifecycle='confirmed', attested=false, and excluded from
// list_assumptions.
'use strict';

const path = require('path');
const assert = require('assert');
const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

const DB_NAME = 'mm_b154_promotion';
assert(/^mm_b154_promotion$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b154-promotion-synthetic-user';
const T0 = new Date('2026-12-10T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

const SUBJECT = 'database migrations';
// DISTINCT lessons (low similarity) so the MM-140 gate does not merge them.
// The two-source rule counts distinct CONVERSATIONS in the subject group,
// not similar lessons. Two different facts about the same subject are still
// two sources.
const L1 =
  'When writing the migration script, always dry-run it against a copy first, because a bad migration corrupts the production database.';
const L2 = 'The staging database is refreshed from production every Sunday night at 02:00 UTC.';

function userMsg(convId, text, when) {
  return {
    conversationId: convId,
    isCreatedByUser: true,
    sender: 'User',
    text,
    createdAt: when,
    messageId: `${convId}-u-${when.getTime()}`,
  };
}
function agentMsg(convId, text, when) {
  return {
    conversationId: convId,
    isCreatedByUser: false,
    sender: 'Test Agent',
    text: '',
    content: [{ type: 'text', text }],
    createdAt: when,
    messageId: `${convId}-a-${when.getTime()}`,
  };
}
function convoDoc(convId) {
  return {
    conversationId: convId,
    user: USER,
    title: 'synthetic',
    createdAt: T0,
    updatedAt: ts(60),
    isArchived: false,
    endpoint: 'test',
  };
}
function filler(cid, n) {
  return [
    userMsg(cid, `please always verify the build before you claim it is fixed (${cid})`, ts(n)),
    userMsg(cid, `also write the migration script before touching the schema (${cid})`, ts(n + 1)),
    userMsg(cid, `and remember: synthetic test data only, never real content (${cid})`, ts(n + 2)),
    agentMsg(cid, `Understood (${cid}).`, ts(n + 3)),
  ];
}

function stubTransport() {
  const calls = [];
  return {
    calls,
    async call({ tier, model, input }) {
      calls.push({ tier, model, input });
      const shaped = JSON.stringify(input);
      let lesson = L1;
      if (shaped.includes('Understood (conv-b154-second)')) lesson = L2;
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson,
              kind: 'fact',
              quote: 'please always verify the build before you claim it is fixed',
              entity_hint: {
                name: SUBJECT,
                type: 'fact',
                scope: 'collaboration',
                subject: SUBJECT,
              },
            },
          ],
        },
        usage: { input_tokens: 400, output_tokens: 60 },
      };
    },
  };
}

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}

let client, store, adapter, transport;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b154_promotion', async () => {
  const { MongoClient } = require(resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  adapter = createIngestAdapter({
    mongoClient: client,
    dbName: DB_NAME,
    stateDbName: DB_NAME,
    convCollection: 'conversations',
    msgCollection: 'messages',
  });
  await adapter.initState();
  await client
    .db(DB_NAME)
    .collection('conversations')
    .insertMany([convoDoc('conv-b154-first'), convoDoc('conv-b154-second')]);
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b154-first', 1));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b154-second', 5));
  transport = stubTransport();
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
});

test('1: first conversation appends as assumption (single source)', async () => {
  // Reset pointers so only the first conversation is processed.
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop = createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
  // Process only the first conversation by temporarily removing the second.
  await client
    .db(DB_NAME)
    .collection('conversations')
    .deleteOne({ conversationId: 'conv-b154-second' });
  await client
    .db(DB_NAME)
    .collection('messages')
    .deleteMany({ conversationId: 'conv-b154-second' });
  const summary = await loop.runPass({ userIds: [USER] });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  const live = rows.filter(
    (r) => r.lesson !== undefined && r.lifecycle !== 'tombstone' && r.kind === undefined,
  );
  assert.strictEqual(live.length, 1, `one live row after first conversation, got ${live.length}`);
  assert.strictEqual(live[0].lesson, L1, 'row carries L1');
  assert.strictEqual(live[0].lifecycle, 'assumption', 'row is an assumption (single source)');
  assert.notStrictEqual(live[0].attested, true, 'row is not attested');
});

test('2: second conversation triggers two-source promotion', async () => {
  // Restore the second conversation and process it.
  await client.db(DB_NAME).collection('conversations').insertOne(convoDoc('conv-b154-second'));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b154-second', 5));
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop = createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
  const summary = await loop.runPass({ userIds: [USER] });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  const live = rows.filter(
    (r) => r.lesson !== undefined && r.lifecycle !== 'tombstone' && r.kind === undefined,
  );
  // The subject group now has 2 distinct conversations. The SECOND row
  // (appended when the group already had 1 conversation) triggers promotion.
  const confirmed = live.filter((r) => r.lifecycle === 'confirmed');
  assert.ok(
    confirmed.length >= 1,
    `at least one row promoted to confirmed, got ${confirmed.length}`,
  );
  const notAttested = confirmed.filter((r) => r.attested !== true);
  assert.ok(
    notAttested.length >= 1,
    `promoted rows are not attested (distinguishable from owner confirmation)`,
  );
  // The promoted row is the one from the second conversation.
  const promoted = confirmed.find((r) => r.conv === 'conv-b154-second');
  assert.ok(promoted, `the second-conversation row is promoted`);
  assert.strictEqual(promoted.lifecycle, 'confirmed', 'promoted row lifecycle is confirmed');
  assert.notStrictEqual(promoted.attested, true, 'promoted row attested stays false');
  // The first row stays assumption (it was appended when the group had 0
  // other conversations; promotion fires on the SECOND append, not retroactively).
  const first = live.find((r) => r.conv === 'conv-b154-first');
  assert.ok(first, `first-conversation row exists`);
  assert.strictEqual(
    first.lifecycle,
    'assumption',
    'first row stays assumption (promotion is forward-only)',
  );
});

test('3: list_assumptions excludes two-source-promoted rows', async () => {
  // The promoted row (L2, second conversation) should NOT appear in the
  // assumption review queue. The first row (L1, still assumption) should.
  const { createMcpTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createMcpTools({ store });
  // createMcpTools returns an object keyed by the MCP tool name (snake_case).
  const result = await tools.list_assumptions({ userId: USER });
  const texts = result.assumptions.map((a) => a.text);
  assert.ok(!texts.includes(L2), `L2 excluded from review queue (promoted)`);
  assert.ok(texts.includes(L1), `L1 still in review queue (assumption, single source)`);
});

test('teardown: drop mm_b154_promotion, print db list AFTER, assert unchanged', async () => {
  await store.close();
  await adapter.close();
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
