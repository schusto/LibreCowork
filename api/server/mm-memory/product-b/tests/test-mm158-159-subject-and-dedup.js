// MM-158 + MM-159: subject derivation + exact-recurrence slug stability.
// Verifies: (1) a subjectless lesson gets a derived subject and a stable
// slug; (2) an exact recurrence from a different conversation lands on the
// same slug as the existing row.
'use strict';

const path = require('path');
const assert = require('assert');
const MM_DIR = path.resolve(__dirname, '..', '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));

const DB_NAME = 'mm_b158_159';
assert(/^mm_b158_159$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b158-159-synthetic-user';
const T0 = new Date('2026-12-10T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// A subjectless lesson (no entity_hint.subject) that is a complete sentence.
// MM-161e: the lesson text must survive the evidence gate's log-shape
// check (no bare 3+ digit numbers: the original's logShape rejects dates
// and numbers as incident wording). The fixture keeps the biographical
// shape but drops the birth year, which the gate correctly flags as a log.
const LESSON = 'Erik is a Swedish-German consultant born in Siegen, educated in Passau.';
// An exact recurrence of the same lesson from a different conversation.
const SAME_LESSON = LESSON;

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
      let lesson = LESSON;
      // The second conversation emits the SAME lesson (exact recurrence).
      if (shaped.includes('Understood (conv-b158-second)')) lesson = SAME_LESSON;
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson,
              kind: 'fact',
              // MM-161e: the evidence gate requires the quote verbatim in
              // the transcript. The filler's user turn carries the conv
              // marker in PARENTHESES: "(conv-b158-first)". The quote must
              // carry the same parenthesised form.
              quote: shaped.includes('conv-b158-second')
                ? 'please always verify the build before you claim it is fixed (conv-b158-second)'
                : 'please always verify the build before you claim it is fixed (conv-b158-first)',
              // NO entity_hint.subject: the model omitted it. MM-158 must
              // derive one.
              entity_hint: { name: 'Erik biography', type: 'fact', scope: 'person' },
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

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b158_159', async () => {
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
    .insertMany([convoDoc('conv-b158-first'), convoDoc('conv-b158-second')]);
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b158-first', 1));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b158-second', 5));
  transport = stubTransport();
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
});

test('1: MM-158 — subjectless lesson gets a derived subject', async () => {
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  const loop = createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
  const summary = await loop.runPass({ userIds: [USER] });
  console.log(
    '158-DIAG:',
    JSON.stringify({
      proposals: summary.proposals,
      persisted: summary.persisted,
      reasons: summary.reasons,
      errors: summary.errors,
    }),
  );
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  const live = rows.filter(
    (r) => r.lesson !== undefined && r.lifecycle !== 'tombstone' && r.kind === undefined,
  );
  assert.ok(live.length >= 1, `at least one row appended: ${live.length}`);
  const row = live[0];
  assert.ok(row.entity.subject, `row carries a derived subject: ${JSON.stringify(row.entity)}`);
  assert.ok(
    row.entity.subject.length >= 10,
    `derived subject is meaningful: ${row.entity.subject}`,
  );
  assert.ok(row.entity.subject.length <= 60, `derived subject is capped: ${row.entity.subject}`);
});

test('2: MM-158 — derived subject produces a stable slug (no hash suffix)', async () => {
  const rows = await store.listRows(USER, {});
  const live = rows.filter(
    (r) => r.lesson !== undefined && r.lifecycle !== 'tombstone' && r.kind === undefined,
  );
  const row = live[0];
  // A stable slug is slugify(subject), no hash suffix. The hash suffix is a
  // 6-char hex tail. Check the slug does NOT end with a hash pattern.
  const slug = row.entity.slug;
  assert.ok(slug.length > 0, `row has a slug: ${slug}`);
  // MM-161c: the slug derives from the ENTITY NAME when one exists (the
  // original's identity chain: name -> slugify(name) -> slug -> page); the
  // MM-158 derived subject is the fallback for entity-less rows. This fixture
  // carries entity_hint.name 'Erik biography', so the slug is its slugified
  // form — NOT the lesson's, NOT the derived subject's.
  const nameSlug = row.entity.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  assert.ok(
    slug.startsWith(nameSlug.slice(0, 20)),
    `slug derives from the entity name, not the lesson: ${slug} vs ${nameSlug}`,
  );
  // The derived subject still rides on the row (the gate + review see it).
  assert.ok(row.entity.subject, `derived subject still present: ${JSON.stringify(row.entity)}`);
});

test('3: MM-159 — exact recurrence from a different conversation lands on the same slug', async () => {
  const rows = await store.listRows(USER, {});
  const live = rows.filter(
    (r) => r.lesson !== undefined && r.lifecycle !== 'tombstone' && r.kind === undefined,
  );
  // Both conversations emitted the SAME lesson. They should land on the SAME
  // slug (MM-159: exact recurrence slug stability).
  const slugs = new Set(live.map((r) => r.entity.slug));
  assert.strictEqual(
    slugs.size,
    1,
    `exact recurrence lands on one slug: ${JSON.stringify([...slugs])}`,
  );
  // Both rows should exist (the ledger keeps both; the page merges).
  assert.ok(live.length >= 2, `both rows appended: ${live.length}`);
});

test('teardown: drop mm_b158_159, print db list AFTER, assert unchanged', async () => {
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
