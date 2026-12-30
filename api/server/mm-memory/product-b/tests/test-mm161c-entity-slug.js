#!/usr/bin/env node
'use strict';
// test-mm161c-entity-slug.js — MM-161c: entity-name-based slug derivation.
//
// Design doc §4.3: the original memory MCP's identity chain is
//   entity name -> slugify(name) -> slug -> page -> ledger rows carry
//   entity.slug.
// The port derived the slug from the LESSON TEXT, so every distinct lesson
// minted its own slug (11k one-fact pages vs the original's 302 named-entity
// pages). MM-161c makes the slug come from the NAMED ENTITY.
//
// Locked here:
//   1. precedence: hint.slug (the model's exact-slug reuse) > hint.name >
//      real subject (model or MM-158 derived) > hash-slug fallback;
//   2. a flattened entity item (MM-161b transport output) lands on the
//      entity's slug, and TWO conversations teaching the same entity land on
//      the SAME slug (the fragmentation fix, end to end through the loop);
//   3. the entity's type/applies_when/keywords ride on the row (contract v1
//      $defs.entity allows them);
//   4. the hint.type wins over the legacy kind mapping;
//   5. fallback rows (no name, no subject) keep the MM-140/158/159 behavior:
//      derived-subject slug or hash suffix, never the bare lesson slug with
//      a batch hash when an honest identity exists;
//   6. the LABELLED_SUBJECTS guard survives MM-161c: a label never becomes
//      entity.subject, and the slug derives from hint.name, not the label.
//
// DATA SAFETY (binding): isolated db mm_b161c_eval only, dropped in teardown
// with the database list printed before/after. Synthetic data only (C8).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-mm161c-entity-slug.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop, proposalToRow, slugify, slugify60 } = require(
  path.join(PRODUCT_B_DIR, 'ingest-loop.js'),
);

const DB_NAME = 'mm_b161c_eval';
assert(/^mm_b161c_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b161c-synthetic-user';
const T0 = new Date('2026-12-20T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── pure proposalToRow locks (no db) ────────────────────────────────────────

test('1: precedence — hint.slug (exact-slug reuse) wins over hint.name', () => {
  const batch = { batch_id: 'b1', source: { conversation_id: 'c1', date: '2026-12-20' } };
  const row = proposalToRow(
    {
      lesson:
        'When attempting a fix, execute the change and read the output before claiming success.',
      verification_status: 'unverified',
      entity_hint: {
        name: 'Verify Runtime Structures',
        type: 'task-type',
        scope: 'collaboration',
        slug: 'verify-runtime-structures-before-patching',
      },
    },
    batch,
    'world',
  );
  assert.strictEqual(
    row.entity.slug,
    'verify-runtime-structures-before-patching',
    `the model's exact slug wins, got ${row.entity.slug}`,
  );
  assert.strictEqual(row.entity.name, 'Verify Runtime Structures', 'entity name carried');
});

test('2: hint.name slugifies to a stable slug (no hash suffix)', () => {
  const batch = { batch_id: 'b2', source: { conversation_id: 'c2', date: '2026-12-20' } };
  const row = proposalToRow(
    {
      lesson: 'When attempting a diagnosis, inspect the live structure before proposing a patch.',
      verification_status: 'unverified',
      entity_hint: { name: 'Inspect Before Patching', type: 'task-type', scope: 'collaboration' },
    },
    batch,
    'world',
  );
  assert.strictEqual(
    row.entity.slug,
    slugify('Inspect Before Patching').slice(0, 60),
    `name slug, got ${row.entity.slug}`,
  );
  ok(
    !/-[a-f0-9]{6}$/.test(row.entity.slug),
    `no hash suffix on a named entity, got ${row.entity.slug}`,
  );
});

test('3: entity type/applies_when/keywords ride on the row; hint.type wins over kind', () => {
  const batch = { batch_id: 'b3', source: { conversation_id: 'c3', date: '2026-12-20' } };
  const row = proposalToRow(
    {
      lesson:
        'When attempting a fix, execute the change and read the output before claiming success.',
      kind: 'fact', // legacy kind would map to 'fact'
      verification_status: 'unverified',
      entity_hint: {
        name: 'Verify Runtime Structures',
        type: 'task-type', // the entity's own type wins
        scope: 'collaboration',
        applies_when: 'You are about to patch code you have not executed.',
        keywords: ['verification', 'runtime'],
      },
    },
    batch,
    'world',
  );
  assert.strictEqual(row.entity.type, 'task-type', `hint.type wins, got ${row.entity.type}`);
  assert.strictEqual(
    row.entity.applies_when,
    'You are about to patch code you have not executed.',
    'applies_when carried',
  );
  assert.deepStrictEqual(row.entity.keywords, ['verification', 'runtime'], 'keywords carried');
});

test('4: fallback row — no name, no subject: MM-158 derived subject or hash, never a bare lesson slug with batch hash', () => {
  const batch = { batch_id: 'b4', source: { conversation_id: 'c4', date: '2026-12-20' } };
  const row = proposalToRow(
    {
      lesson: 'Ledger rows are the source of truth; markdown is a generated export.',
      kind: 'fact',
      verification_status: 'unverified',
    },
    batch,
    'world',
  );
  // MM-158 derives a subject (first clause, complete sentence >= 40 chars),
  // so the slug is the subject's slugified form with NO hash suffix.
  ok(row.entity.subject, `derived subject present: ${JSON.stringify(row.entity)}`);
  assert.strictEqual(
    row.entity.slug,
    slugify60(row.entity.subject),
    `subject slug, got ${row.entity.slug}`,
  );
});

test('5: LABELLED_SUBJECTS guard survives — label never becomes entity.subject; slug from hint.name', () => {
  const batch = { batch_id: 'b5', source: { conversation_id: 'c5', date: '2026-12-20' } };
  for (const label of ['concrete', 'GENERAL', 'disputed']) {
    const row = proposalToRow(
      {
        lesson: 'When the agent runs tool output, wait for a summary before continuing.',
        kind: 'fact',
        verification_status: 'unverified',
        entity_hint: {
          name: 'agent-improvement',
          type: 'task-type',
          scope: 'collaboration',
          subject: label,
        },
      },
      batch,
      'world',
    );
    assert.notStrictEqual(
      row.entity.subject && row.entity.subject.toLowerCase(),
      label.toLowerCase(),
      `label '${label}' never lands on entity.subject`,
    );
    assert.ok(
      row.entity.slug.startsWith('agent-improvement'),
      `slug derives from hint.name, got ${row.entity.slug}`,
    );
  }
});

// ── end-to-end: two conversations, one entity, one slug ────────────────────

let client,
  store,
  adapter,
  dbsBefore = [];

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

// The transport returns the MM-161b entity shape: the SAME entity from two
// different conversations (different lesson wording, same entity name/slug).
function entityTransport() {
  return {
    async call({ input }) {
      const shaped = JSON.stringify(input);
      const entity = {
        name: 'Verify Runtime Structures Before Patching',
        type: 'task-type',
        slug: 'verify-runtime-structures-before-patching',
        applies_when: 'You are about to patch code you have not executed.',
        keywords: ['verification'],
        retrospective: shaped.includes('conv-b161c-second')
          ? [
              {
                lesson: 'When attempting a fix, read the executed output before claiming success.',
                quote:
                  'please always verify the build before you claim it is fixed (conv-b161c-second)',
              },
            ]
          : [
              {
                lesson:
                  'When attempting a fix, execute the change and read the output before claiming success.',
                quote:
                  'please always verify the build before you claim it is fixed (conv-b161c-first)',
              },
            ],
      };
      // The real transport flattens entity items to proposals carrying
      // entity_hint (MM-161b). The stub reproduces the transport OUTPUT, not
      // the raw model output: verdict.proposals is what ingest.js mapProposal
      // and proposalToRow consume.
      const lessons = entity.retrospective.map((r) => ({
        lesson: r.lesson,
        quote: r.quote,
        verification_status: 'unverified',
        entity_hint: {
          name: entity.name,
          type: entity.type,
          slug: entity.slug,
          applies_when: entity.applies_when,
          keywords: entity.keywords,
          scope: 'collaboration',
        },
      }));
      return {
        verdict: { verdict: 'ok', proposals: lessons },
        usage: { input_tokens: 100, output_tokens: 40 },
      };
    },
  };
}

test('setup: connect, record db list BEFORE, drop and seed mm_b161c_eval', async () => {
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
    .insertMany([convoDoc('conv-b161c-first'), convoDoc('conv-b161c-second')]);
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b161c-first', 1));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b161c-second', 5));
});

test('6: two conversations teaching one entity land on ONE slug (the fragmentation fix)', async () => {
  const transport = entityTransport();
  const modelLayer = createModelLayer({ transport, tiers: { extractionModel: 'stub-model' } });
  createIngestionLoop({ store, modelLayer, ingestAdapter: adapter });
  const summary =
    (await modelLayer) &&
    (await (async () => {
      const loop = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js')).createIngestionLoop({
        store,
        modelLayer,
        ingestAdapter: adapter,
      });
      return loop.runPass({ userIds: [USER] });
    })());
  ok(summary.failedRows === 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const rows = await store.listRows(USER, {});
  const live = rows.filter((r) => r.lesson !== undefined && r.kind === undefined);
  ok(live.length >= 2, `both conversations persisted a row: ${live.length}`);
  const slugs = new Set(live.map((r) => r.entity.slug));
  assert.strictEqual(slugs.size, 1, `one entity, one slug: ${JSON.stringify([...slugs])}`);
  assert.ok(
    live.every((r) => r.entity.slug === 'verify-runtime-structures-before-patching'),
    `the exact-slug reuse lands: ${JSON.stringify(live.map((r) => r.entity.slug))}`,
  );
  // The page projection: ONE page for the entity. The two lessons are
  // near-duplicates (same method, one word differs), so the MM-140 Layer 2
  // projection collapse may display them as ONE fact — the fragmentation fix
  // is about SLUGS (one page, not two), not about defeating the collapse.
  const pages = await store.listPages(USER, {});
  const entityPages = pages.filter((p) => p.slug === 'verify-runtime-structures-before-patching');
  assert.strictEqual(entityPages.length, 1, `one page for the entity, got ${entityPages.length}`);
  ok(
    entityPages[0].fact_count >= 1,
    `the page carries the entity's facts: ${entityPages[0].fact_count}`,
  );
  // The LEDGER keeps both rows (the collapse is projection-side only).
  assert.strictEqual(live.length, 2, `the ledger keeps both rows: ${live.length}`);
});

test('teardown: drop mm_b161c_eval, print db list AFTER, assert unchanged', async () => {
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
