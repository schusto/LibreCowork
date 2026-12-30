#!/usr/bin/env node
'use strict';
// test-mm146a-subject-default.js — MM-146 Part A: the extraction section
// emits a subject.
//
// Measured root cause (card MM-146): the combined envelope's extraction item
// shape carried NO subject field, so extraction rows became hash-slug
// fragment pages that never cluster and the semantic search leg (keyed on
// page slug) could not find them. Erik's ruling: all facts have subjects.
//
// This test locks:
//   1. the envelope spec (combined-prompt.js) carries a subject field in the
//      EXTRACTION item shape (same spirit as the personal section);
//   2. transport normalizeItems: an extraction item carrying a subject keeps
//      keeps it (additive passthrough); a subjectless extraction item untouched;
//   3. ingest.js mapProposal (via the real proposeLessons path with a fake
//      transport): a proposal carrying entity_hint.subject forwards it onto
//      the contract Proposal; a subjectless proposal still works (never
//      throws);
//   4. ingest-loop.js proposalToRow: an extraction proposal carrying a real
//      subject yields a row whose entity.subject is set AND whose slug is the
//      STABLE slugify(subject) (the MM-141 rule, now reachable for extraction
//      rows); a subjectless proposal still works (degrades to the hash-slug
//      bucket, never throws);
//   5. LABELLED_SUBJECTS ('concrete','general','disputed') never count as a
//      real subject: the row keeps the hash-slug bucket AND carries no
//      entity.subject, regardless of letter case — the agent-improvement
//      bucket cannot be corrupted by the model emitting a label as subject.
//
// DATA SAFETY (binding): isolated db mm_b146_eval only, dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<mongodb install> \
//        node test-mm146a-subject-default.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const { createIngestAdapter, resolveDriverPath } = require(path.join(PRODUCT_B_DIR, 'ingest.js'));
const { createModelLayer } = require(path.join(MM_DIR, 'core', 'model.js'));
const { proposalToRow, slugify, slugify60, normalizeExtractionHint } = require(
  path.join(PRODUCT_B_DIR, 'ingest-loop.js'),
);
const { COMBINED_ENVELOPE_SPEC } = require(path.join(PRODUCT_B_DIR, 'combined-prompt.js'));

const DB_NAME = 'mm_b146_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b146_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b146-synthetic-user';
const T0 = new Date('2026-12-20T09:00:00Z');

let passed = 0,
  failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── fixtures (synthetic; LibreChat message shape) ───────────────────────────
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
function convoDoc(userId, convId) {
  return {
    conversationId: convId,
    user: userId,
    title: 'synthetic',
    createdAt: T0,
    updatedAt: new Date(T0.getTime() + 600000),
    isArchived: false,
    endpoint: 'test',
  };
}

// Extraction items as the (post-MM-146) envelope emits them: WITH subject.
const EXTRACTION_WITH_SUBJECT = {
  lesson: 'The nightly republish runs after the growth passes, never before.',
  kind: 'fact',
  quote: 'the nightly republish runs after the growth passes',
  scope: 'collaboration',
  subject: 'nightly republish order',
};
// The pre-MM-146 shape: NO subject at all (graceful degradation fixture).
const EXTRACTION_WITHOUT_SUBJECT = {
  lesson: 'Ledger rows are the source of truth; markdown is a generated export.',
  kind: 'fact',
  quote: 'ledger rows are the source of truth',
};

function fakeExtractionTransport(items) {
  return {
    calls: [],
    async call(req) {
      this.calls.push(req);
      return { verdict: { verdict: 'ok', proposals: items }, usage: { input_tokens: 100 } };
    },
  };
}

// ── lifecycle ───────────────────────────────────────────────────────────────

let client,
  evalDb,
  adapter,
  dbsBefore = [];

(async () => {
  const { MongoClient } = require(resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  evalDb = client.db(DB_NAME);
  await evalDb.dropDatabase();
  await evalDb.collection('conversations').insertOne(convoDoc(USER, 'b146-conv-0001'));
  await evalDb
    .collection('messages')
    .insertMany([
      userMsg(
        'b146-conv-0001',
        'The nightly republish runs after the growth passes, always.',
        new Date(T0.getTime() + 1000),
      ),
      userMsg(
        'b146-conv-0001',
        'Ledger rows are the source of truth; markdown is a generated export.',
        new Date(T0.getTime() + 2000),
      ),
      userMsg(
        'b146-conv-0001',
        'And remember: synthetic test data only, never real content.',
        new Date(T0.getTime() + 3000),
      ),
    ]);
  adapter = createIngestAdapter({
    mongoClient: client,
    dbName: DB_NAME,
    stateDbName: DB_NAME,
    convCollection: 'conversations',
    msgCollection: 'messages',
  });
  await adapter.initState();

  // ── 1. the envelope spec carries the subject field in the extraction shape ──

  await test('1: COMBINED_ENVELOPE_SPEC — the extraction item shape carries subject', () => {
    const shapeLine = COMBINED_ENVELOPE_SPEC.split('\n').find((l) => l.startsWith('{"lesson"'));
    ok(shapeLine, 'the extraction item shape line exists');
    ok(
      /"subject"/.test(shapeLine),
      `the extraction item shape must carry a subject field, got: ${shapeLine}`,
    );
    ok(
      /noun phrase/.test(shapeLine),
      'the subject field is described as a noun phrase (personal-section spirit)',
    );
  });

  // ── 2. transport: additive subject passthrough ─────────────────────────────

  await test('2: transport — extraction items pass subject through additively', async () => {
    const { createExtractionTransport } = require(path.join(PRODUCT_B_DIR, 'transport.js'));
    const transport = createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      model: 'test-model',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  extraction: [EXTRACTION_WITH_SUBJECT, EXTRACTION_WITHOUT_SUBJECT],
                  personal: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        }),
      }),
    });
    const res = await transport.call({ tier: 'combined', model: 'test-model', input: 'x' });
    assert.strictEqual(res.verdict.verdict, 'ok');
    const items = res.verdict.sections.extraction.proposals;
    assert.strictEqual(items.length, 2, 'both items survived normalization');
    assert.strictEqual(
      items[0].subject,
      'nightly republish order',
      'the subject passes through additively',
    );
    assert.strictEqual(
      items[1].subject,
      undefined,
      'a subjectless item stays subjectless (no fabrication)',
    );
  });

  // ── 3. ingest.js mapProposal forwards entity_hint.subject ──────────────────

  await test('3: proposeLessons — mapProposal forwards entity_hint.subject', async () => {
    const transport = fakeExtractionTransport([
      {
        ...EXTRACTION_WITH_SUBJECT,
        entity_hint: {
          name: 'nightly republish order',
          type: 'fact',
          scope: 'collaboration',
          subject: 'nightly republish order',
        },
      },
      { ...EXTRACTION_WITHOUT_SUBJECT },
    ]);
    const layer = createModelLayer({ transport, tiers: { extractionModel: 'test-model' } });
    const turns = await adapter.readConversations({ userId: USER, usePointers: false });
    const batches = await adapter.proposeLessons({
      modelLayer: layer,
      userId: USER,
      conversations: turns,
    });
    assert.strictEqual(batches.length, 1, 'one batch for the conversation');
    const props = batches[0].batch.proposals;
    assert.strictEqual(props.length, 2, 'both proposals survived mapping');
    assert.ok(
      props[0].entity_hint && props[0].entity_hint.subject === 'nightly republish order',
      `the subject is forwarded onto the contract Proposal, got ${JSON.stringify(props[0].entity_hint)}`,
    );
    assert.ok(
      !props[1].entity_hint || props[1].entity_hint.subject === undefined,
      'a subjectless proposal stays subjectless (never throws, never fabricates)',
    );
  });

  // ── 4. proposalToRow: real subject -> entity.subject + stable slug ─────────

  await test('4: proposalToRow — a real subject sets entity.subject and the stable slug', () => {
    const batch = {
      batch_id: 'combined-b146-0001',
      source: { conversation_id: 'b146-conv-0001', date: '2026-12-20' },
    };
    const row = proposalToRow(
      {
        lesson: EXTRACTION_WITH_SUBJECT.lesson,
        kind: 'fact',
        quote: EXTRACTION_WITH_SUBJECT.quote,
        verification_status: 'unverified',
        entity_hint: {
          name: 'nightly republish order',
          type: 'fact',
          scope: 'collaboration',
          subject: 'nightly republish order',
        },
      },
      batch,
      'world',
    );
    assert.ok(row, 'row produced');
    assert.strictEqual(row.entity.subject, 'nightly republish order', 'entity.subject is set');
    assert.strictEqual(
      row.entity.slug,
      slugify('nightly republish order').slice(0, 60),
      `the slug is the STABLE subject slug (no batch/lesson hash), got ${row.entity.slug}`,
    );
  });

  await test('4b: proposalToRow — a subjectless extraction proposal degrades gracefully', () => {
    const batch = {
      batch_id: 'combined-b146-0001',
      source: { conversation_id: 'b146-conv-0001', date: '2026-12-20' },
    };
    const row = proposalToRow(
      {
        lesson: EXTRACTION_WITHOUT_SUBJECT.lesson,
        kind: 'fact',
        quote: EXTRACTION_WITHOUT_SUBJECT.quote,
        verification_status: 'unverified',
      },
      batch,
      'world',
    );
    assert.ok(row, 'row produced (never throws)');
    // MM-161c: this fixture carries NO entity_hint.name and NO subject, so it
    // is a FALLBACK row. The MM-158 derivation may set entity.subject from
    // the lesson (pre-existing contract, unchanged by MM-161c); what MM-161c
    // guarantees is that the slug never derives from the LESSON TEXT with a
    // batch hash when an honest identity (derived subject) exists.
    // MM-161c fallback-row contract: when an honest identity exists (the
    // MM-158 derived subject, here the lesson's first clause), the slug is
    // its slugified form with NO batch/lesson hash. The hash suffix survives
    // ONLY when nothing honest exists.
    ok(
      !/-[a-f0-9]{6}$/.test(row.entity.slug) || !row.entity.subject,
      `a hash-suffixed slug means NO honest identity existed, got slug=${row.entity.slug} subject=${row.entity.subject}`,
    );
    if (row.entity.subject) {
      // MM-161c: the stable-slug path uses the 60-char slugify (the contract
      // limit), not the legacy 40-char one.
      const subjectSlug = slugify60(row.entity.subject);
      ok(
        row.entity.slug === subjectSlug,
        `fallback slug is the subject's slugified form, got ${row.entity.slug} vs ${subjectSlug}`,
      );
    }
  });

  // ── 5. LABELLED_SUBJECTS guard ─────────────────────────────────────────────

  await test('5: proposalToRow — labelled subjects are never real subjects (case-insensitive)', () => {
    const batch = {
      batch_id: 'combined-b146-0001',
      source: { conversation_id: 'b146-conv-0001', date: '2026-12-20' },
    };
    for (const label of ['concrete', 'general', 'disputed', 'Concrete', 'GENERAL']) {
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
      assert.ok(row, 'row produced');
      // MM-161c: the LABELLED_SUBJECTS guard is UNTOUCHED — a label never
      // becomes entity.subject. The row carries hint.name 'agent-improvement',
      // so the slug derives from the ENTITY NAME (stable, no hash): the
      // MM-142 bucket behavior the guard protects is preserved through the
      // name slug, not the hash bucket.
      // MM-146 guard: the LABEL itself never lands on entity.subject.
      // (MM-158 may derive a subject from the lesson afterwards — that is
      // the pre-existing derivation contract, not label corruption.)
      assert.notStrictEqual(
        row.entity.subject,
        label,
        `the label '${label}' must NOT land on entity.subject verbatim`,
      );
      assert.notStrictEqual(
        row.entity.subject && row.entity.subject.toLowerCase(),
        label.toLowerCase(),
        `the label '${label}' must NOT land on entity.subject (any case)`,
      );
      ok(
        row.entity.slug.startsWith('agent-improvement'),
        `subject '${label}' keeps the agent-improvement identity, got ${row.entity.slug}`,
      );
      ok(
        !row.entity.slug.endsWith(slugify(label)),
        `subject '${label}' must not slugify to the label, got ${row.entity.slug}`,
      );
    }
  });

  // ── 6. combined path: top-level subject reaches entity.subject end to end ──

  await test('6: normalizeExtractionHint — a combined extraction item with a top-level subject yields entity.subject + stable slug', () => {
    // The combined path feeds transport-normalized section items (subject is
    // TOP-LEVEL) straight into proposalToRow. Without the lift, the subject
    // never reaches entity.subject and the row lands on the hash-slug bucket.
    const batch = {
      batch_id: 'combined-b146-0002',
      source: { conversation_id: 'b146-conv-0002', date: '2026-12-20' },
    };
    const item = {
      lesson: EXTRACTION_WITH_SUBJECT.lesson,
      kind: 'fact',
      quote: EXTRACTION_WITH_SUBJECT.quote,
      subject: 'nightly republish order',
      scope: 'collaboration',
    };
    const row = proposalToRow(normalizeExtractionHint(item), batch, 'world');
    assert.ok(row, 'row produced');
    assert.strictEqual(
      row.entity.subject,
      'nightly republish order',
      'entity.subject is set via the lift',
    );
    assert.strictEqual(
      row.entity.slug,
      slugify('nightly republish order').slice(0, 60),
      `the slug is the STABLE subject slug, got ${row.entity.slug}`,
    );
  });

  await test('6b: normalizeExtractionHint — additive and safe: no subject, existing hint.subject, labelled subject', () => {
    // (a) no subject anywhere: the item passes through untouched semantics
    // (subjectless row, hash-slug bucket, never throws).
    const batch = {
      batch_id: 'combined-b146-0003',
      source: { conversation_id: 'b146-conv-0003', date: '2026-12-20' },
    };
    const bare = {
      lesson: EXTRACTION_WITHOUT_SUBJECT.lesson,
      kind: 'fact',
      quote: EXTRACTION_WITHOUT_SUBJECT.quote,
    };
    const bareRow = proposalToRow(normalizeExtractionHint(bare), batch, 'world');
    assert.ok(bareRow, 'bare item still produces a row');
    // MM-161c: a bare item is a FALLBACK row. The MM-158 derivation may set
    // entity.subject from the lesson (pre-existing contract). The MM-161c
    // guarantee: the slug never carries the lesson text with a batch hash
    // when an honest identity exists.
    // MM-161c fallback-row contract (same as 4b): honest identity -> stable
    // subject slug, no batch/lesson hash.
    ok(
      !/-[a-f0-9]{6}$/.test(bareRow.entity.slug) || !bareRow.entity.subject,
      `a hash-suffixed slug means NO honest identity existed, got slug=${bareRow.entity.slug} subject=${bareRow.entity.subject}`,
    );

    // (b) an existing entity_hint.subject wins: the lift never overwrites.
    const withHint = {
      lesson: 'x',
      subject: 'top level subject',
      entity_hint: { name: 'n', type: 'fact', scope: 'collaboration', subject: 'hint subject' },
    };
    const lifted = normalizeExtractionHint(withHint);
    assert.strictEqual(
      lifted.entity_hint.subject,
      'hint subject',
      'entity_hint.subject is never overwritten',
    );

    // (c) a LABELLED_SUBJECT top-level subject stays out of entity.subject.
    const labelled = {
      lesson: 'When the agent runs tool output, wait for a summary before continuing.',
      subject: 'concrete',
    };
    const labelledRow = proposalToRow(normalizeExtractionHint(labelled), batch, 'world');
    assert.ok(labelledRow, 'row produced');
    // MM-146 guard: the LABEL itself never lands on entity.subject (MM-158
    // may derive one from the lesson afterwards — pre-existing contract).
    assert.notStrictEqual(
      labelledRow.entity.subject && labelledRow.entity.subject.toLowerCase(),
      'concrete',
      'a labelled subject never lands on entity.subject as the label',
    );
    ok(
      !labelledRow.entity.slug.endsWith(slugify('concrete')),
      `a labelled subject never slugifies to the label, got ${labelledRow.entity.slug}`,
    );
  });

  // ── teardown ───────────────────────────────────────────────────────────────

  await test('teardown: drop mm_b146_eval, print db list AFTER, assert unchanged', async () => {
    await evalDb.dropDatabase();
    const dbsAfter = (await client.db().admin().listDatabases()).databases
      .map((d) => d.name)
      .sort();
    console.log(`DBS AFTER : ${JSON.stringify(dbsAfter)}`);
    await client.close();
    assert.deepStrictEqual(
      dbsAfter,
      dbsBefore,
      'no database created or destroyed outside teardown',
    );
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', (e && e.stack) || e);
  process.exit(1);
});
