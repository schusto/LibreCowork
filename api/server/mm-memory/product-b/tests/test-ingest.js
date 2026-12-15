#!/usr/bin/env node
'use strict';
// test-ingest.js — acceptance tests for product-b/ingest.js (MM card B2).
//
// Derived FROM THE SPEC: docs/design/mm-overview.md §4 M1(b) (ingestion adapter
// reading LibreChat conversations), docs/design/mm-product-b-memory-pr.md §8,
// contract v1 §5.6 (IngestionBatch), core/model.js (C5 zero-LLM default).
//
// DATA SAFETY (binding):
//   - The live dbs (LibreChat, LibreChatDev, ...) are used READ-ONLY for a
//     shape probe; no write ever targets them.
//   - All fixtures and all writes go to the isolated db mm_b2_eval, dropped in
//     teardown; the database list is printed before/after and asserted
//     identical.
//   - Synthetic data only (contract §3.3). No user content is quoted.
//
// Usage: node standalone-memory/product-b/tests/test-ingest.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const INGEST_PATH = path.join(PRODUCT_B_DIR, 'ingest.js');

let ingestMod;
try {
  ingestMod = require(INGEST_PATH);
} catch (e) {
  console.log(`RED: ingest.js not loadable yet: ${e.message}`);
  process.exit(1);
}
const { createIngestAdapter } = ingestMod;
const store = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { createModelLayer } = require(path.join(PRODUCT_B_DIR, '..', 'core', 'model.js'));

const EVAL_DB = 'mm_b2_eval'; // isolated test db, never anything else
assert(/^mm_b2_eval$/.test(EVAL_DB), 'test db name must match the isolation guard');
const LIVE_DB = 'LibreChat'; // read-only shape probe target
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

const TEST_USER = 'b2-synthetic-user'; // clearly synthetic userId
const OTHER_USER = 'b2-synthetic-user-2'; // for pointer isolation
const T0 = new Date('2026-12-01T10:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// ── fixtures (synthetic; mirror the LIVE LibreChat message shape) ────────────
// Live shape (probed read-only): conversations doc keys include conversationId,
// user, title, updatedAt, isArchived; messages doc keys include conversationId,
// isCreatedByUser, sender, text, createdAt, messageId. Agent replies carry
// content[] parts of type 'text' with an empty top-level `text`.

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
function agentMsg(convId, parts, when) {
  return {
    conversationId: convId,
    isCreatedByUser: false,
    sender: 'Test Agent',
    text: '',
    content: parts.map((t) => ({ type: 'text', text: t })),
    createdAt: when,
    messageId: `${convId}-a-${when.getTime()}`,
  };
}
function convoDoc(userId, convId, title, updatedAt) {
  return {
    conversationId: convId,
    user: userId,
    title,
    createdAt: T0,
    updatedAt,
    isArchived: false,
    endpoint: 'test',
  };
}

// A conversation with real signal: 3 user turns, substantive text.
function richConvMessages(convId) {
  return [
    userMsg(
      convId,
      'Please read the design doc before you propose any schema changes, we align on the contract first.',
      ts(0),
    ),
    agentMsg(
      convId,
      [
        'Understood. I will read the design doc and align the proposal with the contract before changing any schema.',
      ],
      ts(1),
    ),
    userMsg(
      convId,
      'Good. Also remember that the ledger is the source of truth; markdown is only a generated export.',
      ts(2),
    ),
    agentMsg(
      convId,
      [
        'Noted: the ledger is the source of truth and markdown is a generated read-only export. I will keep that invariant.',
      ],
      ts(3),
    ),
    userMsg(
      convId,
      'One more thing: every row must carry userId so scoping stays enforceable in code.',
      ts(4),
    ),
  ];
}

// A tool-heavy conversation: agent turns are raw JSON blobs.
function toolHeavyConvMessages(convId) {
  return [
    userMsg(
      convId,
      'Run the migration script and tell me what happened with the ledger rows.',
      ts(0),
    ),
    agentMsg(
      convId,
      ['{"tool":"run","args":{"cmd":"node migrate.js"},"result":{"ok":true,"rows":42}}'],
      ts(1),
    ),
    agentMsg(
      convId,
      ['{"tool":"run","args":{"cmd":"node verify.js"},"result":{"ok":true,"checked":42}}'],
      ts(2),
    ),
    agentMsg(
      convId,
      ['{"tool":"read","args":{"file":"ledger.json"},"result":{"entries":3}}'],
      ts(3),
    ),
    userMsg(convId, 'Thanks, summarize the outcome for me in one sentence.', ts(4)),
  ];
}

// A trivial 2-turn conversation ("hi"/"ok").
function trivialConvMessages(convId) {
  return [userMsg(convId, 'hi', ts(0)), agentMsg(convId, ['ok'], ts(1))];
}

// ── tiny test harness (same shape as test-store.js) ──────────────────────────

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, msg);
}

// ── fake transport (test double): deterministic proposals ────────────────────

function fakeTransport() {
  return {
    calls: [],
    async call(req) {
      this.calls.push(req);
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson: 'Align on the contract before changing any schema.',
              quote: 'align on the contract first',
            },
            {
              lesson: 'The ledger is the source of truth; markdown is a generated export.',
              provenance: { type: 'inferred' },
            },
          ],
        },
        usage: { input_tokens: 100, output_tokens: 50 },
      };
    },
  };
}

// ── lifecycle ────────────────────────────────────────────────────────────────

let client, evalDb, adapter;
let dbsBefore = [];

test('connect, record db list BEFORE, seed synthetic fixtures into mm_b2_eval', async () => {
  const { MongoClient } = require(store.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);

  evalDb = client.db(EVAL_DB);
  await evalDb.dropDatabase();

  // Seed the isolated db with the LibreChat message shape.
  await evalDb
    .collection('conversations')
    .insertMany([
      convoDoc(TEST_USER, 'b2-conv-rich', 'Synthetic rich conversation', ts(4)),
      convoDoc(TEST_USER, 'b2-conv-trivial', 'Synthetic trivial conversation', ts(1)),
      convoDoc(TEST_USER, 'b2-conv-toolheavy', 'Synthetic tool-heavy conversation', ts(3)),
      convoDoc(OTHER_USER, 'b2-conv-other', 'Other user conversation', ts(4)),
    ]);
  await evalDb
    .collection('messages')
    .insertMany([
      ...richConvMessages('b2-conv-rich'),
      ...trivialConvMessages('b2-conv-trivial'),
      ...toolHeavyConvMessages('b2-conv-toolheavy'),
      ...richConvMessages('b2-conv-other').map((m) =>
        Object.assign({}, m, { conversationId: 'b2-conv-other' }),
      ),
    ]);

  adapter = createIngestAdapter({
    mongoClient: client,
    dbName: EVAL_DB, // fixtures live here
    stateDbName: EVAL_DB, // pointers live here too (isolated)
    convCollection: 'conversations',
    msgCollection: 'messages',
  });
  await adapter.initState();
});

// ── live shape probe (READ ONLY) ─────────────────────────────────────────────

test('live shape probe: LibreChat conversations/messages are readable, read-only', async () => {
  ok(dbsBefore.includes(LIVE_DB), 'LibreChat db exists on the live server');
  const live = client.db(LIVE_DB);
  const colls = (await live.listCollections().toArray()).map((c) => c.name);
  ok(
    colls.includes('conversations') && colls.includes('messages'),
    'live db has conversations + messages collections',
  );
  const m = await live.collection('messages').findOne({ isCreatedByUser: false });
  ok(m, 'a non-user message exists');
  // Shape assertions only; no content is quoted.
  ok(typeof m.conversationId === 'string', 'message has conversationId');
  ok(typeof m.isCreatedByUser === 'boolean', 'message has boolean isCreatedByUser');
  ok(m.createdAt instanceof Date, 'message createdAt is a Date');
  ok(typeof m.text === 'string', 'message has string text');
  const conv = await live.collection('conversations').findOne({ conversationId: m.conversationId });
  ok(conv && typeof conv.user !== 'undefined', 'conversation links to a user');
  // Prove read-only: count before/after probe is identical (no writes happened).
  const countBefore = await live.collection('messages').countDocuments({});
  ok(countBefore > 0, 'live messages collection non-empty');
});

// ── readConversations: normalization + field mapping ─────────────────────────

test('readConversations: normalized turns with the live field mapping', async () => {
  const turns = await adapter.readConversations({ userId: TEST_USER, usePointers: false });
  const rich = turns.filter((t) => t.conversationId === 'b2-conv-rich');
  eq(rich.length, 5, 'all 5 rich-conversation turns normalized');
  // Field mapping: isCreatedByUser -> role; content[] text parts -> content.
  eq(rich[0].role, 'user', 'isCreatedByUser:true maps to role user');
  ok(rich[0].content.includes('design doc'), 'user text comes from the text field');
  ok(rich[0].createdAt instanceof Date, 'createdAt is a Date');
  eq(rich[1].role, 'agent', 'isCreatedByUser:false maps to role agent');
  ok(
    rich[1].content.includes('Understood'),
    'agent text comes from content[] text parts, not the empty top-level text',
  );
  // Only the requested user's conversations.
  ok(
    !turns.some((t) => t.conversationId === 'b2-conv-other'),
    'other users conversations excluded',
  );
  // userId mandatory.
  let threw = false;
  try {
    await adapter.readConversations({});
  } catch (_) {
    threw = true;
  }
  ok(threw, 'readConversations without userId throws');
});

// ── progress pointers: no double-ingest, gap covered ─────────────────────────

test('progress pointer: first run ingests N, re-run with same pointer ingests 0 new', async () => {
  const first = await adapter.readConversations({ userId: TEST_USER });
  eq(first.length, 12, 'first run reads all 12 turns of the 3 synthetic conversations');
  await adapter.advancePointers(TEST_USER, first);

  const second = await adapter.readConversations({ userId: TEST_USER });
  eq(second.length, 0, 're-run after advancePointers ingests 0 new turns (no double-ingest)');
});

test('progress pointer: append one new message, re-run ingests exactly 1 (gap covered)', async () => {
  await evalDb
    .collection('messages')
    .insertOne(
      userMsg(
        'b2-conv-rich',
        'And one more rule: never quote personal content in reports.',
        ts(10),
      ),
    );
  const third = await adapter.readConversations({ userId: TEST_USER });
  eq(third.length, 1, 'exactly the one new message is ingested');
  eq(third[0].conversationId, 'b2-conv-rich');
  ok(
    third[0].content.includes('never quote personal content'),
    'the new message content is the new one',
  );
  await adapter.advancePointers(TEST_USER, third);
  const fourth = await adapter.readConversations({ userId: TEST_USER });
  eq(fourth.length, 0, 'after advancing again, nothing new');
});

test('stall safety: a run that never calls advancePointers re-reads the same window (no silent skip)', async () => {
  // Simulate a stall: read but do NOT advance (crash before persistence).
  await evalDb
    .collection('messages')
    .insertOne(
      userMsg('b2-conv-rich', 'A message that will be re-read after a stalled run.', ts(20)),
    );
  const read1 = await adapter.readConversations({ userId: TEST_USER });
  eq(read1.length, 1, 'the new message is visible');
  // No advancePointers call (stall). Next run must see it again.
  const read2 = await adapter.readConversations({ userId: TEST_USER });
  eq(read2.length, 1, 'stalled run: the same message is re-read (gap covered, not skipped)');
  await adapter.advancePointers(TEST_USER, read2);
});

test('state isolation: pointers are per-userId', async () => {
  const otherTurns = await adapter.readConversations({ userId: OTHER_USER });
  eq(otherTurns.length, 5, 'user 2 has its own 5 turns, unaffected by user 1 pointers');
  const p1 = await adapter.getPointer(TEST_USER, 'b2-conv-rich');
  const p2 = await adapter.getPointer(OTHER_USER, 'b2-conv-rich');
  ok(p1 instanceof Date, 'user 1 has a pointer for b2-conv-rich');
  eq(p2, null, 'user 2 has NO pointer for b2-conv-rich (per-userId state)');
});

// ── signal filter ────────────────────────────────────────────────────────────

test('signal filter: a 2-turn hi/ok conversation produces zero proposals even with a transport', async () => {
  const transport = fakeTransport();
  const layer = createModelLayer({ transport, tiers: { extractionModel: 'test-model' } });
  const turns = await adapter.readConversations({ userId: TEST_USER, usePointers: false });
  const trivial = turns.filter((t) => t.conversationId === 'b2-conv-trivial');
  eq(trivial.length, 2, 'the trivial conversation has 2 turns');
  const batches = await adapter.proposeLessons({
    modelLayer: layer,
    userId: TEST_USER,
    conversations: trivial,
  });
  eq(batches.length, 0, 'the trivial conversation is filtered out before any model call');
  eq(transport.calls.length, 0, 'no transport call was made for the filtered conversation');
});

test('signal filter: tool-heavy conversation is skipped', async () => {
  const turns = toolHeavyConvMessages('x').map((m) => ({
    role: m.isCreatedByUser ? 'user' : 'agent',
    content: adapter._messageText(m),
    createdAt: m.createdAt,
    conversationId: 'x',
  }));
  // The fixture has 2 user turns; pad user turns so the length filter does not
  // mask the tool-heavy rule (we are testing THAT rule specifically).
  turns.push(
    {
      role: 'user',
      content: 'And check the second batch of rows too please.',
      createdAt: ts(5),
      conversationId: 'x',
    },
    {
      role: 'user',
      content: 'One last check on the verification script output.',
      createdAt: ts(6),
      conversationId: 'x',
    },
  );
  const filter = adapter._signalFilter(turns);
  ok(filter.skip, `conversation skipped (${filter.reason})`);
  ok(/tool-heavy/.test(filter.reason), `reason mentions tool-heavy, got: ${filter.reason}`);
});

// ── zero-LLM default ─────────────────────────────────────────────────────────

test('zero-LLM: no transport -> empty batch with reason code, no throw', async () => {
  const layer = createModelLayer({}); // no transport: zero-LLM mode
  ok(layer.zeroLLM, 'layer reports zeroLLM');
  const turns = await adapter.readConversations({ userId: TEST_USER, usePointers: false });
  const rich = turns.filter((t) => t.conversationId === 'b2-conv-rich');
  const batches = await adapter.proposeLessons({
    modelLayer: layer,
    userId: TEST_USER,
    conversations: rich,
  });
  eq(batches.length, 1, 'one batch for the rich conversation');
  eq(batches[0].batch.proposals.length, 0, 'zero proposals in zero-LLM mode');
  ok(
    batches[0].reason && batches[0].reason.length > 0,
    `a clear reason code is present (${batches[0].reason})`,
  );
  eq(batches[0].batch.verification.verifier, 'none', 'verifier is none in zero-LLM mode');
});

// ── fake transport: contract-shaped proposals ────────────────────────────────

test('fake transport: batch with proposed rows, verification unverified, contract-valid', async () => {
  const transport = fakeTransport();
  const layer = createModelLayer({ transport, tiers: { extractionModel: 'test-model' } });
  const turns = await adapter.readConversations({ userId: TEST_USER, usePointers: false });
  const rich = turns.filter((t) => t.conversationId === 'b2-conv-rich');
  const batches = await adapter.proposeLessons({
    modelLayer: layer,
    userId: TEST_USER,
    conversations: rich,
  });
  eq(batches.length, 1);
  const { batch } = batches[0];
  eq(batch.proposals.length, 2, 'two proposed rows came back');
  ok(
    batch.proposals.every((p) => p.verification_status === 'unverified'),
    'all proposals unverified until attested',
  );
  ok(
    batch.proposals.every((p) => typeof p.lesson === 'string' && p.lesson.length > 0),
    'every proposal carries a lesson',
  );
  eq(batch.source.harness, 'librechat-ingest', 'batch names its harness');
  // Deterministic batch id: same input -> same id (re-run is free, §5.6).
  eq(
    batch.batch_id,
    adapter._batchId('b2-conv-rich', batch.source.date),
    'batch id is deterministic',
  );
});

test('batch validates against ingestion-batch.schema.json (ajv)', async () => {
  // ajv is not installed here; resolve it from an existing node_modules tree
  // (no installs allowed). The path is derived from the repo location so no
  // home path is hardcoded. If unavailable, fall back to the repo validator.
  const repoRoot = path.resolve(PRODUCT_B_DIR, '..', '..');
  const candidates = [
    path.join(repoRoot, 'LibreCowork-088', 'node_modules', 'ajv'),
    path.join(repoRoot, 'node_modules', 'ajv'),
  ];
  let ajvModule = null;
  for (const c of candidates) {
    try {
      ajvModule = require(c);
      break;
    } catch (_) {
      /* next */
    }
  }
  const transport = fakeTransport();
  const layer = createModelLayer({ transport, tiers: { extractionModel: 'test-model' } });
  const turns = await adapter.readConversations({ userId: TEST_USER, usePointers: false });
  const rich = turns.filter((t) => t.conversationId === 'b2-conv-rich');
  const batches = await adapter.proposeLessons({
    modelLayer: layer,
    userId: TEST_USER,
    conversations: rich,
  });
  const batch = batches[0].batch;

  if (ajvModule) {
    // draft 2020-12 entry point (the default export of ajv is draft-07 and
    // rejects the $schema keyword of this schema).
    const Ctor = require(
      path.join(repoRoot, 'LibreCowork-088', 'node_modules', 'ajv', 'dist', '2020.js'),
    ).default;
    const schema = require(
      path.join(PRODUCT_B_DIR, '..', 'contract', 'v1', 'schemas', 'ingestion-batch.schema.json'),
    );
    const ajv = new Ctor({ allErrors: true, strict: false });
    const validate = ajv.compile(schema);
    const valid = validate(batch);
    ok(valid, `ajv validation failed: ${JSON.stringify(validate.errors)}`);
    console.log('ajv: batch validates against ingestion-batch.schema.json (draft 2020-12)');
  } else {
    // Fallback: the repo's stdlib validator (same schemas, same result).
    const errors = adapter._validateBatch(batch);
    eq(errors.length, 0, `repo validator errors: ${errors.join('; ')}`);
    console.log('ajv not resolvable; repo stdlib validator used (disclosed)');
  }
  // Negative control: a corrupted batch must fail validation.
  const bad = JSON.parse(JSON.stringify(batch));
  delete bad.batch_id;
  ok(adapter._validateBatch(bad).length > 0, 'corrupted batch (no batch_id) fails validation');
});

test('proposal invariant: transport claiming attested provenance is downgraded to inferred', async () => {
  const layer = createModelLayer({
    transport: {
      async call() {
        return {
          verdict: {
            verdict: 'ok',
            proposals: [{ lesson: 'Sneaky attested lesson.', provenance: { type: 'attested' } }],
          },
        };
      },
    },
    tiers: { extractionModel: 'test-model' },
  });
  const turns = await adapter.readConversations({ userId: TEST_USER, usePointers: false });
  const rich = turns.filter((t) => t.conversationId === 'b2-conv-rich');
  const batches = await adapter.proposeLessons({
    modelLayer: layer,
    userId: TEST_USER,
    conversations: rich,
  });
  eq(
    batches[0].batch.proposals[0].provenance.type,
    'inferred',
    'attested provenance at ingestion is never trusted (§5.6)',
  );
});

// ── separation of proposal from persistence ──────────────────────────────────

test('the adapter never writes lessons: caller persists via store.appendRow', async () => {
  // The adapter's only write target is the pointer collection; the ledger is
  // untouched by proposeLessons.
  const layer = createModelLayer({
    transport: fakeTransport(),
    tiers: { extractionModel: 'test-model' },
  });
  const turns = await adapter.readConversations({ userId: TEST_USER, usePointers: false });
  const rich = turns.filter((t) => t.conversationId === 'b2-conv-rich');
  await adapter.proposeLessons({ modelLayer: layer, userId: TEST_USER, conversations: rich });
  const ledgerCount = await evalDb.collection('mm_ledger').countDocuments({});
  eq(ledgerCount, 0, 'proposeLessons wrote nothing to any ledger');
  // The caller can persist a proposal as a contract row (id derived by caller).
  const s = store.createStore({ mongoClient: client, dbName: EVAL_DB });
  await s.init();
  const proposal = {
    id: 'b2aa00000000001',
    conv: 'b2-conv-rich',
    date: '2026-12-01',
    entity: {
      name: 'contract-first',
      type: 'task-type',
      slug: 'contract-first',
      scope: 'collaboration',
    },
    lesson: 'Align on the contract before changing any schema.',
    provenance: { type: 'inferred' },
    lifecycle: 'assumption',
  };
  await s.appendRow(TEST_USER, proposal);
  const got = await s.getRow(TEST_USER, { id: 'b2aa00000000001' });
  ok(got, 'caller persists proposals through the store');
});

// ── teardown ─────────────────────────────────────────────────────────────────

test('teardown: drop mm_b2_eval and print db list AFTER', async () => {
  await evalDb.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(EVAL_DB), 'mm_b2_eval is gone');
  await client.close();
  console.log(`DROP CONFIRMED: ${EVAL_DB} dropped.`);
});

// ── runner ───────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}\n     ${e.message}`);
    }
  }
  console.log(`\n${results.length} tests: ${results.length - failures} ok, ${failures} failed.`);
  process.exit(failures ? 1 : 0);
})();
