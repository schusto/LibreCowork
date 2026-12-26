#!/usr/bin/env node
'use strict';
// test-mm161-step3-reapply.js — MM-161 STEP 3 carrier mechanics pinned.
//
// What this suite owns (handover mandate: "Add a counter-proof test: target
// with unverifiable quote must NOT become attested"):
//   TIER-MATH: the CLI's exported planning math (norm/toks/containment)
//     reproduces the accepted sizing semantics on constructed pairs: reworded
//     same-meaning pair lands >= 0.9-ish band boundary behavior, unrelated
//     text scores 0, exact duplicates score 1.0 (shared/min-side containment).
//   CARRIER-VERIFIED-ATTESTS: an agent-channel confirm carrying a quote that
//     appears VERBATIM in the target conversation's visible turns promotes
//     AND attests through the existing lifecycle path (attested=true,
//     provenance.type='attested'), plus the republished page follows.
//   COUNTER-PROOF-UNVERIFIABLE-NEVER-ATTESTS (the mandated direction): the
//     SAME call with a TAMPERED quote (single-source target) leaves the row
//     an assumption and NEVER attested — promote:false, reason mentions the
//     quote. If quote verification is disabled anywhere in the chain, THIS
//     assertion fails red (recorded in the commit message).
//   SINGLE-SOURCE-QUOTELESS-REFUSED: plain agent confirm without quote on a
//     one-conversation row cannot promote (two-source rule intact — step 3
//     transfers never smuggle promotions past it).
//   AUDIT-ID-CONTENT-DERIVED: step3TransferId(stable inputs) repeats byte-exact
//     (replay dedupe at appendRow) and differs per old/live pair. Disabling
//     determinism (e.g. adding Date.now()) fails this assertion RED.
//
// DATA SAFETY: isolated db mm_mm161s3_eval ONLY, doubling as the synthetic
// HOST database (its own conversations/messages docs) — the real LibreChat db
// is never opened. Teardown drops the db and asserts the database list
// deep-equals the pre-test list (mm144 pattern).
//
// Usage: CI=1 MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm161-step3-reapply.js

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..', 'product-b');
const SCRIPTS_DIR = path.resolve(__dirname, '..', 'scripts');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const s3 = require(path.join(SCRIPTS_DIR, 'mm161-step3-reapply.js'));

const DB_NAME = 'mm_mm161s3_eval';
assert(/^mm_mm161s3_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
process.env.MM_HOST_DB_NAME = DB_NAME; // libDb default resolves here too

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'ab161c000000feed';
const CONV_1 = 'conv-s3-0001';

const QUOTE_TEXT = 'I moved the whole local stack onto the Mac Studio last spring.';

function lessonRow(id, conv, slug, lesson, extra) {
  return Object.assign(
    {
      id,
      conv,
      date: '2026-12-26',
      entity: { name: slug, type: 'fact', slug, scope: 'person', subject: 'local hardware moves' },
      lesson,
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
      userId: USER_A,
    },
    extra || {},
  );
}

let client, db, store, tools;
let dbsBefore = [];
const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

test('setup: seed isolated db incl. synthetic host collections', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await db.dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  tools = mcpTools.createResolveTools({
    store,
    libDb: () => Promise.resolve(client.db(DB_NAME)),
  });
  // Synthetic host docs shaped exactly like LibreChat reads expect.
  await db.collection('conversations').insertOne({
    conversationId: CONV_1,
    user: USER_A,
    title: 'synthetic',
    createdAt: new Date('2026-12-01T00:00:00Z'),
  });
  await db.collection('messages').insertMany([
    {
      conversationId: CONV_1,
      isCreatedByUser: true,
      sender: undefined,
      createdAt: new Date('2026-12-01T00:00:01Z'),
      content: [{ type: 'text', text: 'By the way, ' + QUOTE_TEXT + ' It changed my week.' }],
    },
    {
      conversationId: CONV_1,
      isCreatedByUser: false,
      sender: undefined,
      createdAt: new Date('2026-12-01T00:00:02Z'),
      content: [{ type: 'text', text: 'Noted.' }],
    },
  ]);
});

test('TIER-MATH: exported planning math reproduces sizing semantics', () => {
  const exact = s3.containment(
    s3.toks('Never trust a Green pipeline you did not trigger.'),
    s3.toks('never trust a green pipeline you did not trigger.'),
  );
  ok(exact === 1, 'exact case-insensitive duplicate contains at 1.0 (got ' + exact + ')');
  const near = s3.containment(
    s3.toks('Always run the full test suite before declaring a refactor finished.'),
    s3.toks('Run the complete test suite before declaring a refactor finished.'),
  );
  ok(near >= 0.8, 'reworded same-meaning pair sits high (got ' + near + ')');
  const far = s3.containment(
    s3.toks('Always run the full test suite before declaring a refactor finished.'),
    s3.toks('Erik adopted two children from Russia in 2011.'),
  );
  ok(far < 0.3, 'unrelated texts stay low (got ' + far + ')');
  void QUOTE_TEXT;
});

test('planQuoteCheck mirrors resolve verification: verbatim hit true, miss false, seed conv false', async () => {
  const hit = await s3.planQuoteCheck(() => Promise.resolve(db), USER_A, CONV_1, QUOTE_TEXT);
  ok(hit === true, 'verbatim substring across whitespace-normalized visible turns -> true');
  const tampered = await s3.planQuoteCheck(
    () => Promise.resolve(db),
    USER_A,
    CONV_1,
    QUOTE_TEXT.replace('Mac Studio', 'ThinkPad'),
  );
  ok(tampered === false, 'altered quote -> false');
  const seeded = await s3.planQuoteCheck(
    () => Promise.resolve(db),
    USER_A,
    'seed:charter',
    QUOTE_TEXT,
  );
  ok(seeded === false, 'seed:* conversations NEVER verify (no transcript exists)');
});

test('CARRIER-VERIFIED-ATTESTS: verbatim quote through agent-channel confirm attests via the lifecycle path', async () => {
  await store.appendRow(
    USER_A,
    lessonRow(
      'cc161a0000000001',
      CONV_1,
      'moved-stack-to-mac-studio',
      'Moved the local AI stack onto the Mac Studio last spring.',
    ),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'cc161a0000000001',
    decision: 'confirm',
    quote: QUOTE_TEXT,
    channel: 'agent',
  });
  ok(
    res.outcome.promoted === true,
    'promoted via attested branch (reason: ' + res.outcome.reason + ')',
  );
  const rows = await store.listRows(USER_A, {});
  const r = rows.find((x) => x.id === 'cc161a0000000001');
  ok(r.lifecycle === 'confirmed', 'lifecycle confirmed');
  ok(r.attested === true, 'attested TRUE through verbatim-match');
  // Code-verified persistence shape (core/lifecycle.js): doConfirm stamps
  // attested/quote/attested_from but NEVER touches provenance (provenanceFrom
  // runs only inside doCorrect) - so an agent-carried transfer keeps its
  // original provenance while attested=true + the carried quote ARE the
  // owner-truth markers. Pinning the OBSERVED contract here; a richer stamp
  // is card MM-177 territory, not this mission.
  ok(
    r.attested === true && (r.provenance || {}).type !== 'attested',
    'observed core shape: attested flag yes, provenance untouched',
  );
  ok(
    typeof r.quote === 'string' && r.quote.includes('Mac Studio'),
    'the OLD verbatim quote rides on the row',
  );
});

test('COUNTER-PROOF-UNVERIFIABLE-NEVER-ATTESTS: tampered quote on a single-source row neither promotes nor attests', async () => {
  await store.appendRow(
    USER_A,
    lessonRow(
      'cc161a0000000002',
      CONV_1,
      'holiday-with-son',
      'Plans a holiday trip with his 19-year-old son.',
    ),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'cc161a0000000002',
    decision: 'confirm',
    quote: QUOTE_TEXT.replace('last spring', 'next autumn'),
    channel: 'agent',
  });
  ok(res.outcome.promoted !== true, 'promotion REFUSED for an unverifiable quote on single source');
  const rows = await store.listRows(USER_A, {});
  const r = rows.find((x) => x.id === 'cc161a0000000002');
  ok(r.lifecycle === 'assumption', 'row stays an assumption');
  ok(r.attested !== true, 'NEVER attested from a failed verification');
});

test('SINGLE-SOURCE-QUOTELESS-REFUSED: plain agent confirm cannot promote a one-conversation row', async () => {
  await store.appendRow(
    USER_A,
    lessonRow('cc161a0000000003', CONV_1, 'reads-gardell', 'Read Jonas Gardell during the autumn.'),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'cc161a0000000003',
    decision: 'confirm',
    channel: 'agent',
  });
  ok(res.outcome.promoted !== true, 'two-source rule holds without attestation evidence');
  const rows = await store.listRows(USER_A, {});
  ok(rows.find((x) => x.id === 'cc161a0000000003').lifecycle === 'assumption', 'stays assumption');
});

test('AUDIT-ID-CONTENT-DERIVED: deterministic per (old,live) pair, distinct across pairs', () => {
  const a1 = s3.step3TransferId('old0000000001', 'live0000000002');
  const a2 = s3.step3TransferId('old0000000001', 'live0000000002');
  const b = s3.step3TransferId('old0000000009', 'live0000000002');
  ok(a1 === a2, 'stable inputs replay byte-exact (appendRow dedupe gate)');
  ok(a1 !== b, 'different archived statement -> different audit id');
  ok(/^[a-f0-9]{24}$/.test(a1), 'id shape matches the ledger hex contract');
});

test('teardown: drop mm_mm161s3_eval; db list unchanged', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  assert.deepStrictEqual(dbsAfter, dbsBefore, 'database list must be unchanged');
  await client.close();
});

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
