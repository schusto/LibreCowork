#!/usr/bin/env node
'use strict';
// test-resolve-quote-verify.js — MM-77: resolve_assumption quote verification.
//
// DEFECT (this suite is the regression gate): attestation.type="attested" and
// verification.verifier="verbatim-match" used to be set merely because a
// `quote` string was supplied. No transcript comparison existed, so any
// supplied string became attested trusted content, bypassing the two-source
// rule. Doctrine: an agent-supplied quote never confirms anything.
//
// FIX under test: when a quote is supplied on confirm/correct, the resolve
// path loads the conversation the row's `conv` field names through the
// module's ownership-checked conversation reader (loadConversation, same
// module) and compares the quote VERBATIM with normalized whitespace (token
// free, zero model calls). Attested only on a real match; any miss, unloadable
// conversation or error falls to the non-attested path and NEVER throws into
// the resolve response.
//
// DEVIATION (documented): the card asks for verifier "quote-mismatch" on a
// miss. The resolve response carries no verification object (only the core's
// decision), so the mismatch signal is asserted through PERSISTED STATE
// instead: no attested flag, no promotion on a single-source row, unattested
// provenance on a correction. The verifier string itself lives in the
// verification input handed to core/lifecycle.js and is not part of the
// tool's return contract.
//
// Harness pattern: same tiny test()/ok/eq sequential harness as
// product-b/tests/test-mcp-tools.js.
//
// DATA SAFETY (binding): isolated db mm_b77_eval only, dropped in teardown,
// database list printed before/after, no stray db left behind. Synthetic
// data only (contract §3.3); no personal names anywhere (C8 gate).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb> MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/product-b/tests/test-resolve-quote-verify.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

const DB_NAME = 'mm_b77_eval'; // isolated test db, never anything else
assert(/^mm_b77_eval$/.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

const USER_A = 'aaaaaaaaaaaaaaaa';
const USER_B = 'bbbbbbbbbbbbbbbb';
const CONV_ID = 'conv-2026-0077';
const TRUE_QUOTE = 'please always verify the build before you claim it is fixed';
const FABRICATED_QUOTE = 'the build was verified and released on friday';

// ── tiny test harness (same shape as the other product-b tests) ─────────────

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

// ── fixtures (synthetic, contract-shaped) ───────────────────────────────────

function assumptionRow(over) {
  return Object.assign(
    {
      conv: CONV_ID,
      date: '2026-12-01',
      entity: {
        name: 'example-method',
        type: 'task-type',
        slug: 'example-method',
        scope: 'collaboration',
        applies_when: 'closing a task card',
        keywords: ['build', 'verify'],
      },
      lesson: 'Example Method: verify before claiming fixed.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, store, tools, toolsNoLib;
let dbsBefore = [];

test('setup: connect, drop isolated db, print db list BEFORE, seed store + host collections', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  await db.dropDatabase(); // clean slate FIRST
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);

  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();

  // Assumption rows for the two decisions under test. SINGLE SOURCE each:
  // the fabricated-quote cases must fail on their own merits, so no
  // recurrence sibling may carry the identical statement (a two-source row
  // would promote even with a broken quote check, masking the defect).
  await store.appendRow(
    USER_A,
    assumptionRow({ id: 'aaaaaa0000a1', lesson: 'Example Method: verify before claiming fixed.' }),
  );
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000b1',
      lesson: 'Example Method: release notes need a synthetic sign-off.',
    }),
  );

  // The host (LibreChat-shaped) conversations/messages collections inside the
  // SAME isolated db: the reader is ownership-checked (user: userId in the
  // query), so a foreign conversation yields the same not-found error.
  const now = new Date();
  await db.collection('conversations').insertMany([
    {
      _id: 'c1',
      conversationId: CONV_ID,
      title: 'Synthetic build chat',
      user: USER_A,
      isArchived: false,
      updatedAt: now,
    },
    {
      _id: 'c2',
      conversationId: 'conv-2026-0079',
      title: 'Foreign synthetic chat',
      user: USER_B,
      isArchived: false,
      updatedAt: now,
    },
  ]);
  await db.collection('messages').insertMany([
    {
      conversationId: CONV_ID,
      sender: 'user',
      isCreatedByUser: true,
      createdAt: now,
      text: TRUE_QUOTE,
    },
    {
      conversationId: CONV_ID,
      sender: 'assistant',
      isCreatedByUser: false,
      createdAt: now,
      content: [{ type: 'text', text: 'Understood: verifying before any claim.' }],
    },
    {
      conversationId: 'conv-2026-0079',
      sender: 'user',
      isCreatedByUser: true,
      createdAt: now,
      text: TRUE_QUOTE,
    },
  ]);

  // The module under test: resolve tools with the conversation-db factory
  // injected (MM-77: quote verification reads through it).
  tools = mcpTools.createResolveTools({ store, libDb: () => db });
  // A tools instance WITHOUT the factory: every quote must then fail to
  // non-attested (the conversation cannot be loaded), never throw.
  toolsNoLib = mcpTools.createResolveTools({ store });
});

// ── confirm: fabricated quote ───────────────────────────────────────────────

test('confirm with a FABRICATED quote: NOT attested, verifier quote-mismatch, no promotion', async () => {
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000a1',
    decision: 'confirm',
    quote: FABRICATED_QUOTE,
  });
  eq(
    res.outcome.promoted,
    false,
    `fabricated quote must not promote: ${JSON.stringify(res.outcome)}`,
  );
  const row = await store.getRow(USER_A, { id: 'aaaaaa0000a1' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
  ok(row.attested !== true, 'no attested flag on a fabricated quote');
});

// ── confirm: true verbatim quote ────────────────────────────────────────────

test('confirm with the TRUE verbatim quote: attested, verifier verbatim-match, promoted', async () => {
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000a1',
    decision: 'confirm',
    quote: TRUE_QUOTE,
  });
  eq(res.outcome.promoted, true, `verbatim quote promotes: ${JSON.stringify(res.outcome)}`);
  const row = await store.getRow(USER_A, { id: 'aaaaaa0000a1' });
  eq(row.lifecycle, 'confirmed', 'row confirmed');
  eq(row.attested, true, 'attested flag set');
});

// ── correct: fabricated quote ───────────────────────────────────────────────

test('correct with a FABRICATED quote: new row lands as assumption, NOT attested', async () => {
  // Recurrence pair: even with two sources the correction must NOT promote
  // when the quote does not match the transcript (attestation is the only
  // path that confirms a correction; recurrence promotes confirm only).
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000b1',
      lesson: 'Example Method: release notes need a synthetic sign-off.',
    }),
  );
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000b2',
      conv: 'conv-2026-0078',
      lesson: 'Example Method: release notes need a synthetic sign-off.',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000b1',
    decision: 'correct',
    new_text: 'Example Method: release notes need a signed synthetic checklist.',
    quote: FABRICATED_QUOTE,
  });
  ok(res.outcome.new_row_id, 'a new row id is returned');
  const fresh = await store.getRow(USER_A, { id: res.outcome.new_row_id });
  ok(fresh, 'new row persisted');
  eq(fresh.lifecycle, 'assumption', 'unverified correction lands as an assumption, not confirmed');
  ok(fresh.attested !== true, 'no attested flag on a fabricated quote');
  eq(
    fresh.provenance.type,
    'user',
    'provenance stays unattested (user, not attested) without a verified quote',
  );
});

// ── correct: true verbatim quote ────────────────────────────────────────────

test('correct with the TRUE verbatim quote: new row attested and confirmed', async () => {
  // Fresh single-source target: the previous correct test tombstoned b1/b2.
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000b4',
      lesson: 'Example Method: the verbatim correct probe fact.',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000b4',
    decision: 'correct',
    new_text: 'Example Method: release notes need a signed synthetic checklist.',
    quote: TRUE_QUOTE,
  });
  ok(res.outcome.new_row_id, 'a new row id is returned');
  const fresh = await store.getRow(USER_A, { id: res.outcome.new_row_id });
  eq(fresh.lifecycle, 'confirmed', 'attested correction is confirmed');
  eq(fresh.attested, true, 'attested flag set');
  eq(fresh.provenance.type, 'attested', 'provenance attested');
});

// ── whitespace normalization ────────────────────────────────────────────────

test('quote matching normalizes whitespace: the true quote with different spacing still attests', async () => {
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000c1',
      lesson: 'Example Method: the spacing probe fact.',
      conv: CONV_ID,
    }),
  );
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000c2',
      lesson: 'Example Method: the spacing probe fact.',
      conv: 'conv-2026-0078',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000c1',
    decision: 'confirm',
    quote: '  please   always\tverify the build\nbefore you claim it is fixed  ',
  });
  eq(
    res.outcome.promoted,
    true,
    `whitespace-normalized verbatim quote promotes: ${JSON.stringify(res.outcome)}`,
  );
});

// ── MM-107: NFC/NFD drift ───────────────────────────────────────────────────

// The MM-105 diagnostic: transcripts may store Swedish 'ä' as a combining
// diaeresis (NFD: 'a' + U+0308) while a re-emitted quote carries the
// precomposed NFC form (U+00E4). normQuoteText collapsed whitespace only, so
// a character-perfect quote failed the verbatim comparison. Same fix as the
// ingestion quote gate (MM-107): normalize both sides to NFC.
const NFC_A = '\u00e4'; // precomposed ä
const NFD_A = 'a\u0308'; // a + combining diaeresis
const NFD_MESSAGE =
  'jag har jobbat med ' + NFD_A + 'lagen i ' + NFD_A + 'tvälvue̊ r och det ' + NFC_A + 'r viktigt';
const NFC_QUOTE = 'jag har jobbat med ' + NFC_A + 'lagen';
assert.strictEqual(NFD_A.normalize('NFC'), NFC_A, 'fixtures are equal under NFC');

test('MM-107: NFD transcript + NFC quote: character-perfect under NFC attests', async () => {
  await db.collection('messages').insertOne({
    conversationId: 'conv-mm107-a',
    sender: 'user',
    isCreatedByUser: true,
    createdAt: new Date(),
    text: NFD_MESSAGE,
  });
  await db.collection('conversations').insertOne({
    _id: 'c-mm107-a',
    conversationId: 'conv-mm107-a',
    title: 'Synthetic NFC probe chat',
    user: USER_A,
    isArchived: false,
    updatedAt: new Date(),
  });
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa00000a1',
      lesson: 'Example Method: the NFD-transcript probe fact.',
      conv: 'conv-mm107-a',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa00000a1',
    decision: 'confirm',
    quote: NFC_QUOTE,
  });
  eq(
    res.outcome.promoted,
    true,
    `NFC quote against NFD transcript must attest: ${JSON.stringify(res.outcome)}`,
  );
  const row = await store.getRow(USER_A, { id: 'aaaaaa00000a1' });
  eq(row.attested, true, 'attested flag set on the NFC match');
});

test('MM-107: NFC transcript + NFD quote attests (reverse direction)', async () => {
  const nfdQuote = 'jag har jobbat med ' + NFD_A + 'lagen';
  await db.collection('messages').insertOne({
    conversationId: 'conv-mm107-b',
    sender: 'user',
    isCreatedByUser: true,
    createdAt: new Date(),
    text: 'jag har jobbat med ' + NFC_A + 'lagen och det ' + NFC_A + 'r viktigt',
  });
  await db.collection('conversations').insertOne({
    _id: 'c-mm107-b',
    conversationId: 'conv-mm107-b',
    title: 'Synthetic NFC probe chat B',
    user: USER_A,
    isArchived: false,
    updatedAt: new Date(),
  });
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa00000b2',
      lesson: 'Example Method: the NFC-transcript probe fact.',
      conv: 'conv-mm107-b',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa00000b2',
    decision: 'confirm',
    quote: nfdQuote,
  });
  eq(
    res.outcome.promoted,
    true,
    `NFD quote against NFC transcript must attest: ${JSON.stringify(res.outcome)}`,
  );
});

test('MM-107: control — normalization does not attest a quote never said', async () => {
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa00000c3',
      lesson: 'Example Method: the NFC negative-control probe fact.',
      conv: 'conv-mm107-a',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa00000c3',
    decision: 'confirm',
    quote: 'jag har jobbat med ' + NFC_A + 'kalas',
  });
  eq(res.outcome.promoted, false, 'a fabricated quote still fails under NFC normalization');
  const row = await store.getRow(USER_A, { id: 'aaaaaa00000c3' });
  ok(row.attested !== true, 'no attested flag on the fabricated quote');
});

// ── fail closed: no libDb factory ───────────────────────────────────────────

test('no conversation reader injected: a quote fails to non-attested and NEVER throws', async () => {
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000d1',
      lesson: 'Example Method: the fail-closed probe fact.',
      conv: CONV_ID,
    }),
  );
  const res = await toolsNoLib.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000d1',
    decision: 'confirm',
    quote: TRUE_QUOTE,
  });
  eq(res.outcome.promoted, false, 'unverifiable quote does not promote');
  const row = await store.getRow(USER_A, { id: 'aaaaaa0000d1' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
  ok(row.attested !== true, 'no attested flag without a verifiable quote');
});

// ── fail closed: foreign conversation ───────────────────────────────────────

test('row whose conv belongs to another user: quote fails to non-attested, no existence leak', async () => {
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000e1',
      lesson: 'Example Method: the foreign-conv probe fact.',
      conv: 'conv-2026-0079',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000e1',
    decision: 'confirm',
    quote: TRUE_QUOTE,
  });
  eq(res.outcome.promoted, false, 'foreign conversation cannot attest');
  const row = await store.getRow(USER_A, { id: 'aaaaaa0000e1' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
  ok(row.attested !== true, 'no attested flag');
});

// ── unchanged: no quote at all ──────────────────────────────────────────────

test('no quote supplied: unchanged non-attested path (recurrence still promotes)', async () => {
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000f1',
      lesson: 'Example Method: the no-quote probe fact.',
      conv: CONV_ID,
    }),
  );
  await store.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000f2',
      lesson: 'Example Method: the no-quote probe fact.',
      conv: 'conv-2026-0078',
    }),
  );
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000f1',
    decision: 'confirm',
  });
  eq(res.outcome.promoted, true, 'two-source recurrence promotes without any quote');
  const row = await store.getRow(USER_A, { id: 'aaaaaa0000f1' });
  eq(row.lifecycle, 'confirmed', 'row confirmed by recurrence');
  ok(row.attested !== true, 'no attested flag: recurrence is not attestation');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b77_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b77_eval is gone');
  await client.close();
  console.log(`DROP CONFIRMED: ${DB_NAME} dropped.`);
});

// ── runner ──────────────────────────────────────────────────────────────────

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
