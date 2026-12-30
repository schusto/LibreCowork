#!/usr/bin/env node
'use strict';
// test-mm161f-entity-context.js — MM-161f: the ENTITY-REUSE CONTEXT feeders
// (design doc 2026-12-25-mm-161-extraction-core-rewrite.md §2.6 / §4.6).
//
// The original memory MCP FEEDS the extractor the existing entities/subjects:
//   ledgerEntities(cfg, limit=80) (work-graph.js:2498) — existing entities
//     from the ledger, most lessons first.
//   formatEntityContext (work-graph.js:319) — renders "## EXISTING ENTITIES
//     IN THE WIKI ... Use the exact slug. Only create a new entity when none
//     of these is a reasonable match."
//   subjectCatalogue(cfg) (person.js:1350) — clustered, ranked existing
//     subjects; title-shaped subjects deliberately excluded ("never copy or
//     re-create those shapes").
// The port fed the extractor NOTHING: the prompts instruct "Reuse an existing
// entity from the list" / "A section ## EXISTING SUBJECTS is appended after
// these instructions" but no list was ever appended. MM-161f ports the
// feeders (product-b/entity-context.js, read-only over the store) and wires
// them into the three extraction paths in ingest-loop.js.
//
// Locked here:
//   1. ledgerEntities: existing entities from the ledger, MOST LESSONS FIRST,
//      capped at the limit; bookkeeping rows (kind present) and entity-less
//      rows skipped;
//   2. formatEntityContext: renders the "## EXISTING ENTITIES IN THE WIKI"
//      section with the exact slugs and the reuse instruction; EMPTY catalogue
//      appends NOTHING (the instruction stands alone; never fabricate);
//   3. subjectCatalogue: clustered (by entity.subject), ranked (most
//      corroboration first), capped; title-shaped subjects EXCLUDED with the
//      "never copy or re-create those shapes" note; empty -> "";
//   4. combined-path memo identity: the context rides OUTSIDE the hashed
//      material (combinedPromptHash unchanged; the memo key stays
//      prompt-identity + per-conversation shaped input);
//   5. end-to-end (isolated db mm_b161f_eval): the SECOND conversation's
//      extraction call carries the FIRST conversation's entity in the
//      appended context, on ALL THREE paths (proposeLessons extraction,
//      combined, personal);
//   6. a first-ever run (empty ledger) appends NO section anywhere.
//
// DEFERRAL (design §4.6 "if cheap"): relevantPagesFor (the 3 closest
// existing pages in full) is NOT ported here: it needs the embedding leg
// wired into the ingestion call sites, which is not cheap at these call
// sites; deferred over a fragile integration.
//
// DATA SAFETY (binding): isolated db mm_b161f_eval only, dropped in teardown
// with the database list printed before/after. Synthetic data only (C8):
// no personal content anywhere.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node product-b/tests/test-mm161f-entity-context.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const promptStoreMod = require(path.join(PRODUCT_B_DIR, 'prompt-store.js'));
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
const passesMod = require(path.join(PRODUCT_B_DIR, 'ingest-passes.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const { combinedPromptHash } = require(path.join(PRODUCT_B_DIR, 'combined-prompt.js'));
const ec = require(path.join(PRODUCT_B_DIR, 'entity-context.js'));

const DB_NAME = 'mm_b161f_eval';
assert(/^mm_b161f_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b161f-synthetic-user';
const T0 = new Date('2026-12-29T09:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);

// ── synthetic fixtures (C8) ─────────────────────────────────────────────────
const Q_USER = 'please always verify the build before you claim it is fixed';
const Q_SELF = 'prefer intervalHours over cron for scheduled jobs';
const L_GOOD =
  'When attempting a fix, execute the change and read the executed output before claiming success.';

// The entity the first conversation teaches; the second conversation's model
// call must SEE it in the appended context (that is the whole card).
const ENTITY = {
  name: 'Verify Runtime Structures Before Patching',
  type: 'task-type',
  slug: 'verify-runtime-structures-before-patching',
  applies_when: 'You are about to patch code you have not executed.',
};
// A durable subject (personal path) and a title-shaped sink (excluded).
const SUBJECT_DURABLE = 'Build Verification Practice';
const SUBJECT_TITLE_SHAPED = 'MATCHA: kompetens mot uppdrag';

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// A minimal store stub for the pure feeder locks: listRows returns rows,
// nothing else is touched (the feeders are read-only).
function stubStore(rows) {
  return { listRows: async () => rows };
}
function lessonRow(id, entity) {
  return {
    id,
    conv: 'c',
    date: '2026-12-29',
    entity,
    lesson: `lesson ${id}`,
    lifecycle: 'assumption',
  };
}
const ROWS = [
  lessonRow('r1', {
    name: ENTITY.name,
    type: ENTITY.type,
    slug: ENTITY.slug,
    scope: 'collaboration',
    applies_when: ENTITY.applies_when,
  }),
  lessonRow('r2', {
    name: ENTITY.name,
    type: ENTITY.type,
    slug: ENTITY.slug,
    scope: 'collaboration',
    applies_when: ENTITY.applies_when,
  }),
  lessonRow('r3', {
    name: 'Read The Governing Document',
    type: 'task-type',
    slug: 'read-the-governing-document',
    scope: 'collaboration',
  }),
  lessonRow('r4', {
    name: SUBJECT_DURABLE,
    type: 'fact',
    slug: 'build-verification-practice',
    scope: 'person',
    subject: SUBJECT_DURABLE,
  }),
  lessonRow('r5', {
    name: SUBJECT_DURABLE,
    type: 'fact',
    slug: 'build-verification-practice',
    scope: 'person',
    subject: SUBJECT_DURABLE,
  }),
  lessonRow('r6', {
    name: SUBJECT_TITLE_SHAPED,
    type: 'fact',
    slug: 'matcha',
    scope: 'person',
    subject: SUBJECT_TITLE_SHAPED,
  }),
  // Bookkeeping: carries a kind, must never count as a lesson.
  {
    id: 'r7',
    kind: 'cooccur',
    conv: 'c',
    date: '2026-12-29',
    entity: { name: ENTITY.name, slug: ENTITY.slug },
    lesson: undefined,
  },
  // Entity-less lesson row: skipped before any .entity access.
  { id: 'r8', conv: 'c', date: '2026-12-29', lesson: 'no entity here' },
];

// ── 1-3. pure feeder locks (no db, no model) ────────────────────────────────

test('1: ledgerEntities returns existing entities, most lessons first, capped at the limit', async () => {
  const ents = await ec.ledgerEntities(stubStore(ROWS), USER);
  // Subject-bearing rows are the SUBJECT catalogue's domain (person.js
  // clusters them separately); the entity list offers the method entities.
  assert.strictEqual(
    ents.length,
    2,
    `two method entities (subject rows + bookkeeping + entity-less skipped): ${JSON.stringify(ents.map((e) => e.slug))}`,
  );
  assert.strictEqual(ents[0].slug, ENTITY.slug, `most lessons first: ${JSON.stringify(ents[0])}`);
  assert.strictEqual(ents[0].n, 2, `count n=2: ${ents[0].n}`);
  assert.strictEqual(ents[0].name, ENTITY.name);
  assert.strictEqual(
    ents[0].appliesWhen,
    ENTITY.applies_when,
    'appliesWhen carried from applies_when',
  );
  assert.strictEqual(ents[1].slug, 'read-the-governing-document');
  // The cap: limit 2 -> the top two, never more.
  const capped = await ec.ledgerEntities(stubStore(ROWS), USER, 1);
  assert.strictEqual(capped.length, 1, `capped at the limit: ${capped.length}`);
  assert.strictEqual(capped[0].slug, ENTITY.slug);
  // An empty ledger -> empty array (never fabricated entities).
  const empty = await ec.ledgerEntities(stubStore([]), USER);
  assert.deepStrictEqual(empty, [], 'empty ledger -> []');
});

test('2: formatEntityContext renders the section with exact slugs and the reuse instruction', () => {
  const section = ec.formatEntityContext([
    {
      slug: ENTITY.slug,
      name: ENTITY.name,
      type: ENTITY.type,
      appliesWhen: ENTITY.applies_when,
      n: 2,
    },
    {
      slug: 'read-the-governing-document',
      name: 'Read The Governing Document',
      type: 'task-type',
      n: 1,
    },
  ]);
  ok(section.includes('## EXISTING ENTITIES IN THE WIKI'), `section header: ${section}`);
  ok(section.includes(`slug "${ENTITY.slug}"`), `exact slug quoted: ${section}`);
  ok(section.includes(ENTITY.name), 'entity name rendered');
  ok(section.includes('applies when'), `applies-when line: ${section}`);
  ok(/Use the exact slug/.test(section), 'exact-slug instruction');
  ok(
    /Only create a new entity when none of these is a reasonable match/.test(section),
    'new-entity-only-when-no-match instruction',
  );
  // Conservative on ambiguity: empty catalogue appends NOTHING.
  assert.strictEqual(ec.formatEntityContext([]), '', 'empty -> empty string');
  assert.strictEqual(ec.formatEntityContext(null), '', 'null -> empty string');
});

test('3: subjectCatalogue clusters by subject, ranks by corroboration, EXCLUDES title-shaped subjects', async () => {
  const cat = await ec.subjectCatalogue(stubStore(ROWS), USER);
  ok(cat.includes('## EXISTING SUBJECTS'), `header: ${cat}`);
  ok(
    cat.includes(`- ${SUBJECT_DURABLE} [person]`),
    `durable subject offered with scope: ${JSON.stringify(cat)}`,
  );
  ok(!cat.includes(SUBJECT_TITLE_SHAPED), `title-shaped subject excluded: ${cat}`);
  ok(/never copy or re-create those shapes/.test(cat), `the exclusion note names the rule: ${cat}`);
  // Empty store -> empty string (the prompt instruction stands alone).
  assert.strictEqual(await ec.subjectCatalogue(stubStore([]), USER), '', 'empty -> ""');
});

test('4: wiring + memo identity — context rides OUTSIDE the hashed material', () => {
  // combinedPromptHash material is (extractionText + personalText + spec):
  // the per-conversation catalogue is NOT part of it. The memo key stays
  // prompt-identity; the context is per-conversation data appended to the
  // assembled messages (system message), outside the hash.
  const h1 = combinedPromptHash('prompt A', 'prompt B');
  const h2 = combinedPromptHash('prompt A', 'prompt B');
  assert.strictEqual(h1, h2, 'hash is a pure function of the prompt texts');
  // Source locks: the three call sites append the catalogue sections.
  const fs = require('fs');
  const loopSrc = fs.readFileSync(path.join(PRODUCT_B_DIR, 'ingest-loop.js'), 'utf8');
  ok(/entityContextFor\(/.test(loopSrc), 'ingest-loop builds the entity context');
  ok(/subjectCatalogueFor\(/.test(loopSrc), 'ingest-loop builds the subject catalogue');
  ok(/mm161fContext/.test(loopSrc), 'the context is threaded into the model call');
  // The combined path: the hash call stays the two-text construction
  // (no context argument added).
  ok(
    /combinedPromptHash\(extractionText, personalText\)/.test(loopSrc),
    'combinedPromptHash call unchanged (context outside the hash)',
  );
  // relevantPagesFor DEFERRED (design §4.6 "if cheap"): documented here and
  // absent from the ported module.
  // The deferral is DOCUMENTED in the module (the literal name would trip
  // this lock itself); the embedding-dependent feeder is absent.
  const ecSrc = fs.readFileSync(path.join(PRODUCT_B_DIR, 'entity-context.js'), 'utf8');
  ok(
    /DEFERRAL/.test(ecSrc) && /embedding leg/.test(ecSrc),
    'the relevantPagesFor deferral is documented',
  );
  ok(!/embeddings?\.js|vector-search/.test(ecSrc), 'no embedding dependency in the feeders');
});

// ── 5-6. end-to-end through the ingestion loop (isolated db) ────────────────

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
// Signal-rich conversation (>= 3 user turns, > 60 user chars). The first
// user turn carries Q_USER verbatim (the quote gate requires it).
function filler(cid, n) {
  return [
    userMsg(cid, `${Q_USER} (${cid})`, ts(n)),
    userMsg(cid, `also write the migration script before touching the schema (${cid})`, ts(n + 1)),
    userMsg(cid, `and remember: synthetic test data only, never real content (${cid})`, ts(n + 2)),
    userMsg(cid, `I ${Q_SELF}, that has worked well for years (${cid})`, ts(n + 3)),
    agentMsg(cid, `Understood (${cid}).`, ts(n + 4)),
  ];
}

// The captured wire bodies: one entry per model call, in order.
let wireCalls = [];
function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}
function chatBody(content) {
  return { choices: [{ message: { content } }], usage: {} };
}
// Extraction tier: the entity-shaped output (the original's shape). The
// quote is verbatim from the first user turn of whichever conversation is
// being processed (the tag suffix proves which).
function extractionFetch() {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    wireCalls.push({ tier: 'extraction', body });
    const text = body.messages.map((m) => String(m.content || '')).join('\n');
    const cid = (text.match(/conv-b161f-(?:first|second)/) || [null])[0];
    return okResponse(
      chatBody(
        JSON.stringify([
          {
            name: ENTITY.name,
            type: ENTITY.type,
            slug: ENTITY.slug,
            applies_when: ENTITY.applies_when,
            keywords: ['verification'],
            retrospective: [{ lesson: L_GOOD, quote: `${Q_USER} (${cid})` }],
          },
        ]),
      ),
    );
  };
}
// Combined tier: both sections; the extraction item reuses the existing
// entity's exact slug.
function combinedFetch() {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    wireCalls.push({ tier: 'combined', body });
    const text = body.messages.map((m) => String(m.content || '')).join('\n');
    const cid = (text.match(/conv-b161f-(?:first|second)/) || [null])[0];
    return okResponse(
      chatBody(
        JSON.stringify({
          extraction: [
            {
              name: ENTITY.name,
              type: ENTITY.type,
              slug: ENTITY.slug,
              applies_when: ENTITY.applies_when,
              keywords: ['verification'],
              retrospective: [{ lesson: L_GOOD, quote: `${Q_USER} (${cid})` }],
            },
          ],
          personal: [
            {
              statement: 'The user prefers intervalHours over cron for scheduled jobs.',
              quote: `${Q_SELF}, that has worked well for years (${cid})`,
              subject: 'Scheduling Preferences',
              scope: 'person',
            },
          ],
        }),
      ),
    );
  };
}

let client,
  store,
  adapter,
  dbsBefore = [];

async function runLoop({ fetchImpl, passes }) {
  const transport = transportMod.createExtractionTransport({
    baseUrl: 'http://example.test/v1',
    model: 'stub-model',
    fetchImpl,
  });
  const modelLayer = createModelLayer({
    transport,
    tiers: {
      extractionModel: 'stub-model',
      combinedModel: 'stub-model',
      personalModel: 'stub-model',
    },
  });
  const ps = promptStoreMod.createPromptStore({
    mongoClient: client,
    dbName: DB_NAME,
    adminEditable: true,
  });
  await ps.init();
  const resolvedPasses = passes || {};
  if (
    resolvedPasses.personalLearningPass === undefined &&
    resolvedPasses.personalLearning === true
  ) {
    resolvedPasses.personalLearningPass = passesMod.createPersonalLearningPass({
      promptStore: ps,
      store,
    });
  }
  const loop = createIngestionLoop({
    store,
    modelLayer,
    ingestAdapter: adapter,
    promptStore: ps,
    passes: resolvedPasses,
  });
  return loop.runPass({ userIds: [USER] });
}
function resetPointers() {
  return client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
}

test('setup: connect, record db list BEFORE, drop and seed mm_b161f_eval', async () => {
  const { MongoClient } = require(resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  for (let i = 0; i < 20; i++) {
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    if (!dbsBefore.includes(DB_NAME)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log(`DBS BASELINE (post-drop): ${JSON.stringify(dbsBefore)}`);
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
    .insertMany([convoDoc('conv-b161f-first'), convoDoc('conv-b161f-second')]);
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b161f-first', 1));
  await client.db(DB_NAME).collection('messages').insertMany(filler('conv-b161f-second', 10));
});

test("5a: extraction path — the SECOND conversation's call carries the FIRST entity in the appended context", async () => {
  wireCalls = [];
  const summary = await runLoop({
    fetchImpl: extractionFetch(),
    passes: { extraction: true, combined: false, agentImprovement: false, personalLearning: false },
  });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const extractionCalls = wireCalls.filter((c) => c.tier === 'extraction');
  assert.strictEqual(extractionCalls.length, 2, `two extraction calls: ${extractionCalls.length}`);
  const [firstCall, secondCall] = extractionCalls;
  const firstText = firstCall.body.messages.map((m) => String(m.content)).join('\n');
  const secondText = secondCall.body.messages.map((m) => String(m.content)).join('\n');
  // The first conversation runs against an EMPTY ledger: no section is
  // appended (conservative: never fabricate).
  ok(
    !firstText.includes('## EXISTING ENTITIES'),
    `first call appends nothing on an empty ledger: ${firstText.slice(0, 200)}`,
  );
  // The second conversation's call SEES the first conversation's entity.
  ok(
    secondText.includes('## EXISTING ENTITIES IN THE WIKI'),
    `section appended on the second call: ${JSON.stringify(secondText.slice(-400))}`,
  );
  ok(
    secondText.includes(`slug "${ENTITY.slug}"`),
    `the first conversation's entity is in the context: ${secondText.slice(0, 400)}`,
  );
  ok(secondText.includes(ENTITY.name), 'entity name in the context');
  // The row landed on the reused slug (the reuse is mechanical end to end).
  const rows = await store.listRows(USER, {});
  const live = rows.filter((r) => r.lesson !== undefined && r.kind === undefined);
  ok(live.length >= 2, `both conversations persisted: ${live.length}`);
  ok(
    live.every((r) => r.entity.slug === ENTITY.slug),
    `both rows on the reused slug: ${JSON.stringify(live.map((r) => r.entity.slug))}`,
  );
});

test('5b: combined path — the second call carries the entity context; the memo hash stays prompt-identity', async () => {
  await resetPointers();
  // 5a left rows behind: reset the ledger so the combined run starts from
  // the EMPTY state the first-call assertion expects (the store is the
  // test's own isolated db; the reset is test hygiene, not a product path).
  const stale = await store.listRows(USER, {});
  for (const r of stale)
    await client
      .db(DB_NAME)
      .collection('mm_ledger')
      .deleteOne({ userId: r.userId || USER, id: r.id });
  const stalePages = await store.listPages(USER, {});
  for (const pg of stalePages)
    await client
      .db(DB_NAME)
      .collection('mm_pages')
      .deleteOne({ userId: pg.userId || USER, slug: pg.slug });
  wireCalls = [];
  const summary = await runLoop({
    fetchImpl: combinedFetch(),
    passes: { extraction: true, agentImprovement: false, personalLearning: true },
  });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  const combinedCalls = wireCalls.filter((c) => c.tier === 'combined');
  assert.strictEqual(combinedCalls.length, 2, `two combined calls: ${combinedCalls.length}`);
  const [firstCall, secondCall] = combinedCalls;
  const firstSys = String(firstCall.body.messages.find((m) => m.role === 'system').content);
  const secondSys = String(secondCall.body.messages.find((m) => m.role === 'system').content);
  const firstUser = String(firstCall.body.messages.find((m) => m.role === 'user').content);
  const secondUser = String(secondCall.body.messages.find((m) => m.role === 'user').content);
  ok(
    !firstSys.includes('## EXISTING ENTITIES'),
    'first combined call: empty ledger, no entity section',
  );
  ok(
    !firstUser.includes('## EXISTING ENTITIES'),
    'first combined call: no entity section on the user message',
  );
  // The ENTITY section rides on the USER message (the shaped input; the
  // memo key carries it).
  ok(
    secondUser.includes('## EXISTING ENTITIES IN THE WIKI'),
    `entity section on the second call's user message: ${secondUser.slice(-300)}`,
  );
  ok(secondUser.includes(`slug "${ENTITY.slug}"`), 'the existing entity rides in the context');
  // The SUBJECT catalogue rides on the SYSTEM message (personalText
  // extension): the durable subject is offered, the title-shaped sink is not.
  ok(
    secondSys.includes('## EXISTING SUBJECTS'),
    `subject catalogue on the second call's system message: ${secondSys.slice(-300)}`,
  );
  ok(!secondSys.includes(SUBJECT_TITLE_SHAPED), 'the title-shaped sink is never offered');
  ok(
    !secondUser.includes(SUBJECT_TITLE_SHAPED),
    'the title-shaped sink is never on the user message',
  );
  ok(summary.errors.length === 0, `no errors: ${JSON.stringify(summary.errors)}`);
});

test('5c: personal path — the standalone personal pass appends the subject catalogue', async () => {
  await resetPointers();
  wireCalls = [];
  const summary = await runLoop({
    fetchImpl: combinedFetch(),
    passes: {
      extraction: false,
      agentImprovement: false,
      personalLearning: true,
      personalLearningPass: passesMod.createPersonalLearningPass({
        promptStore: promptStoreMod.createPromptStore({
          mongoClient: client,
          dbName: DB_NAME,
          adminEditable: true,
        }),
        store,
      }),
    },
  });
  assert.strictEqual(summary.failedRows, 0, `no failed rows: ${JSON.stringify(summary.errors)}`);
  // The personal tier's input is a single user message carrying promptText +
  // the catalogue. Find calls whose text mentions the catalogue header.
  const withCatalogue = wireCalls.filter((c) =>
    c.body.messages.some((m) => String(m.content).includes('## EXISTING SUBJECTS')),
  );
  ok(
    withCatalogue.length >= 1,
    `the personal call carries the subject catalogue: ${JSON.stringify(wireCalls.map((c) => String(c.body.messages[0].content).slice(0, 80)))}`,
  );
  ok(
    withCatalogue.every(
      (c) =>
        !String(c.body.messages.map((m) => m.content).join('\n')).includes(SUBJECT_TITLE_SHAPED),
    ),
    'the title-shaped sink is never offered on the personal path either',
  );
});

test('6: an empty catalogue appends NOTHING anywhere (conservative contract)', async () => {
  // The pure-contract lock: the feeders return "" for an empty catalogue and
  // the loop appends the section only when the string is non-empty. The
  // e2e proof of the empty-ledger case is 5a/5b's FIRST call (no section).
  const empty = await ec.subjectCatalogue(stubStore([]), USER);
  assert.strictEqual(empty, '', 'empty subject catalogue -> ""');
  const emptyEnts = await ec.ledgerEntities(stubStore([]), USER);
  assert.deepStrictEqual(emptyEnts, [], 'empty ledger -> []');
  assert.strictEqual(ec.formatEntityContext(emptyEnts), '', 'empty entities -> "" section');
});

test('teardown: drop mm_b161f_eval, print db list AFTER, assert unchanged', async () => {
  await store.close();
  await adapter.close();
  await client.db(DB_NAME).dropDatabase();
  let dbsAfter = [];
  for (let i = 0; i < 20; i++) {
    dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    if (!dbsAfter.includes(DB_NAME)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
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
