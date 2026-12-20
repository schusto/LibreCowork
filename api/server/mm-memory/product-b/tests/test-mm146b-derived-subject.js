#!/usr/bin/env node
'use strict';
// test-mm146b-derived-subject.js — MM-146 Part B: republish derives a
// stable subject for subjectless rows.
//
// When a ledger row carries no subject and the existing page has none, the
// projection DERIVES a deterministic subject from the row's lesson text:
// same derivation for the same row every time (pages must not churn on
// republish). When no honest subject can be derived (garbage lesson), the
// subject stays ABSENT — never fabricated. A derived subject is never a
// LABELLED_SUBJECT value ('concrete'/'general'/'disputed', any case).
//
// This test locks:
//   1. republishPage on a subjectless row DERIVES a subject; deriving twice
//      yields the IDENTICAL subject (stability, no page churn);
//   2. the derivation is deterministic across DIFFERENT page states too
//      (a fresh page and a page that already carries other fields derive
//      the same subject from the same row);
//   3. a row where no honest subject can be derived keeps the subject
//      ABSENT (no fabrication);
//   4. the derived subject is never a LABELLED_SUBJECT value;
//   5. an existing row/page subject is NEVER overwritten by derivation
//      (rows keep their own subject; derivation only fills the gap).
//
// DATA SAFETY (binding): isolated db mm_b146_eval only, dropped in teardown
// with the database list printed before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<mongodb install> \
//        node test-mm146b-derived-subject.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const republishMod = require(path.join(PRODUCT_B_DIR, 'republish.js'));

const DB_NAME = 'mm_b146_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b146_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b146b-synthetic-user';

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

// ── fixtures (synthetic; contract v1 shapes) ────────────────────────────────

function lessonRow(id, slug, lesson, over) {
  return Object.assign(
    {
      id,
      conv: 'conv-b146b-0001',
      date: '2026-12-20',
      entity: { name: 'Alpha Team', type: 'project', slug, scope: 'collaboration' },
      lesson,
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

const L_SUBJECTLESS =
  'The nightly republish runs after the growth passes, never before it.';
// A lesson with no honest subject derivable: no content tokens at all
// (digits and symbols only). A letter-run like 'zzz qqq xyz' DOES derive
// (the rule is honest-derivation from content tokens, not a gibberish
// detector), so the garbage fixture must carry no letters.
const L_GARBAGE = '### 123 !! 456';

// ── lifecycle ───────────────────────────────────────────────────────────────

let client, s, dbsBefore = [];

(async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();

  await s.appendRow(USER, lessonRow('b146b0000001', 'alpha-team', L_SUBJECTLESS));
  await s.appendRow(USER, lessonRow('b146b0000002', 'garbage-team', L_GARBAGE));
  await s.appendRow(
    USER,
    lessonRow('b146b0000003', 'kept-team', 'The deploy freeze holds every Friday afternoon.', {
      entity: {
        name: 'Kept Team',
        type: 'project',
        slug: 'kept-team',
        scope: 'collaboration',
        subject: 'deploy freeze',
      },
    }),
  );

  // ── 1. derivation happens; it is stable across republishes ─────────────────

  await test('1: republishPage DERIVES a subject for a subjectless row, stable across republishes', async () => {
    const first = await republishMod.republishPage(s, USER, 'alpha-team', null);
    ok(first && first.slug === 'alpha-team', 'page returned');
    ok(
      typeof first.subject === 'string' && first.subject.trim().length > 0,
      `a subjectless row must DERIVE a subject, got ${JSON.stringify(first.subject)}`,
    );
    const second = await republishMod.republishPage(s, USER, 'alpha-team', null);
    assert.strictEqual(
      second.subject,
      first.subject,
      `deriving twice yields the identical subject (no churn): ${JSON.stringify(first.subject)} vs ${JSON.stringify(second.subject)}`,
    );
    // The stored page carries it too (the projection is rebuilt from the
    // ledger each republish, so this must hold from the ledger alone).
    const stored = await s.getPage(USER, { slug: 'alpha-team' });
    assert.strictEqual(stored.subject, first.subject, 'the stored page carries the derived subject');
  });

  // ── 2. derivation is deterministic from the row, independent of page state ─

  await test('2: the derivation depends only on the row (fresh vs existing page state)', async () => {
    // Same lesson text, different slug/page: the derivation of the SAME row
    // text must be the same phrase wherever it appears.
    await s.appendRow(
      USER,
      lessonRow('b146b0000004', 'other-team', L_SUBJECTLESS),
    );
    const other = await republishMod.republishPage(s, USER, 'other-team', null);
    const alpha = await republishMod.republishPage(s, USER, 'alpha-team', null);
    assert.strictEqual(
      other.subject,
      alpha.subject,
      `the same lesson text derives the same subject on any page: ${JSON.stringify(other.subject)} vs ${JSON.stringify(alpha.subject)}`,
    );
  });

  // ── 3. garbage: no honest subject derivable -> stays absent ────────────────

  await test('3a: deriveSubject unit — pure determinism and the honesty gate', () => {
    const d = republishMod.deriveSubject;
    assert.strictEqual(typeof d, 'function', 'deriveSubject exported');
    const lesson = 'The nightly republish runs after the growth passes, never before it.';
    assert.strictEqual(d(lesson), d(lesson), 'same input, same output (pure)');
    assert.strictEqual(d('### 123 !! 456'), null, 'no content tokens -> null');
    assert.strictEqual(d(''), null, 'empty -> null');
    assert.strictEqual(d(null), null, 'null -> null');
    assert.strictEqual(d('ok'), null, 'too short -> null');
    // The labelled-subject guard: a lesson whose only content tokens ARE the
    // labels derives nothing.
    assert.strictEqual(d('concrete general'), null, 'labelled subject -> null');
  });

  await test('3b: a garbage lesson derives NO subject (absent, never fabricated)', async () => {
    const page = await republishMod.republishPage(s, USER, 'garbage-team', null);
    ok(page && page.slug === 'garbage-team', 'page returned');
    ok(
      page.subject === undefined,
      `no honest subject derivable from '${L_GARBAGE}': the subject must stay absent, got ${JSON.stringify(page.subject)}`,
    );
  });

  // ── 4. the derived subject is never a LABELLED_SUBJECT ─────────────────────

  await test('4: the derived subject is never a LABELLED_SUBJECT value', async () => {
    const LABELLED = new Set(['concrete', 'general', 'disputed']);
    const pages = await s.listPages(USER, {});
    for (const p of pages) {
      if (!p || !p.subject) continue;
      ok(
        !LABELLED.has(String(p.subject).toLowerCase()),
        `derived subject '${p.subject}' must never be a labelled subject`,
      );
    }
  });

  // ── 5. existing subjects are never overwritten ─────────────────────────────

  await test('5: an existing row subject is kept, never replaced by derivation', async () => {
    const page = await republishMod.republishPage(s, USER, 'kept-team', null);
    assert.strictEqual(page.subject, 'deploy freeze', 'the row subject wins over derivation');
  });

  // ── teardown ───────────────────────────────────────────────────────────────

  await test('teardown: drop mm_b146_eval, print db list AFTER, assert unchanged', async () => {
    await client.db(DB_NAME).dropDatabase();
    const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS AFTER : ${JSON.stringify(dbsAfter)}`);
    await client.close();
    assert.deepStrictEqual(dbsAfter, dbsBefore, 'no database created or destroyed outside teardown');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', (e && e.stack) || e);
  process.exit(1);
});
