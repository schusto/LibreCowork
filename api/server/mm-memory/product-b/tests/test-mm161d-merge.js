#!/usr/bin/env node
'use strict';
// test-mm161d-merge.js — MM-161d: the MERGE LAYER port (design doc
// 2026-12-25-mm-161-extraction-core-rewrite.md §2.4 / §4.4).
//
// The original memory MCP (mcp/memory/lib/work-graph.js) has two merge
// primitives the port lacked:
//   mergeEntity (work-graph.js:433) — folds a conversation's lessons into an
//     existing entity: dedup lessons, accumulate sources, merge see-also,
//     keywords, quoteOf, user_improvements.
//   mergeDuplicateEntities (work-graph.js:1033) — post-run pass; embeds page
//     identities and lessons; identity cosine >= 0.90 AND a lesson pair
//     >= 0.70 -> one page absorbs the other (survivor: more sources,
//     tie -> older page).
//
// PORT ADAPTATION (documented in product-b/merge.js): pages are projections
// regenerated wholesale from the ledger, so the absorbed slug is retired via
// an append-only kind:"alias" row (core/alias.js doctrine, same as
// alias-merge.js) — the original's file unlink + Qdrant delete cannot apply.
// core/alias.js aliasMap's union survivor is the LEXICOGRAPHICALLY SMALLER
// slug (stability property: the survivor depends only on the slug set). When
// the original's survivor rule (more sources, tie -> older page) disagrees
// with that, the alias row is still written in the lexicographic direction
// (readers resolve the pair to one identity either way) and the merge entry
// records survivorAligned:false. Conservative: never fight the resolver.
//
// Locked here:
//   1. mergeEntity folds a second conversation's lessons into the existing
//      entity row set: exact-lesson dedup (recurrence), near-duplicate
//      lessons dropped (first wording wins), sources accumulate, keywords
//      merge (cleaned, capped, newest last), see-also merges (first reason
//      wins, capped), user_improvements normalise to "**date**: text" and
//      prepend;
//   2. mergeDuplicateEntities absorbs a duplicate page into the survivor:
//      more sources wins; a tie resolves to the OLDER page (earliest row
//      date, page updated-stamp as fallback); the absorbed slug becomes an
//      alias row (append-only, idempotent, decided pairs never re-litigated);
//      attested pages and person/context pages are skipped in both
//      directions;
//   3. degradation: no embedder -> VISIBLE keyword fallback (token-overlap
//      similarity), never a throw; a throwing embedder -> visible skip with
//      a reason, never a throw, never fabricated merges.
//
// DATA SAFETY (binding): isolated db mm_b161d_eval only, dropped in teardown
// with the database list printed before/after. Synthetic data only (C8):
// no personal content anywhere.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node product-b/tests/test-mm161d-merge.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const MM_DIR = path.resolve(PRODUCT_B_DIR, '..');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { mergeEntity, mergePairPages, pageIdentity, mergeDuplicateEntities, MAX_KEYWORDS } = require(
  path.join(PRODUCT_B_DIR, 'merge.js'),
);
const { aliasMap } = require(path.join(MM_DIR, 'core', 'alias.js'));

const DB_NAME = 'mm_b161d_eval';
assert(/^mm_b161d_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b161d-synthetic-user';

const results = [];
let failures = 0;
function test(name, fn) {
  results.push({ name, fn });
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── synthetic fixtures (C8) ─────────────────────────────────────────────────

function lessonRow(id, conv, date, slug, name, lesson, extra) {
  return Object.assign(
    {
      id,
      conv,
      date,
      entity: { name, type: 'task-type', slug, scope: 'collaboration' },
      lesson,
      lifecycle: 'assumption',
      attested: false,
      provenance: { type: 'inferred' },
    },
    extra || {},
  );
}

// ── 1-4. pure merge arithmetic (no db) ──────────────────────────────────────

test('1: mergeEntity folds a second conversation — dedup, sources, keywords, see-also, improvements', () => {
  const existing = {
    name: 'Verify Runtime Structures',
    type: 'task-type',
    scope: 'collaboration',
    sources: 1,
    appliesWhen: 'You are about to patch code you have not executed.',
    keywords: ['verification'],
    retrospective: [
      'When attempting a fix, execute the change and read the output before claiming success.',
    ],
    quoteOf: {
      'When attempting a fix, execute the change and read the output before claiming success.':
        'please verify the build first (conv-a)',
    },
    dead_ends: [],
    key_files: [],
    seeAlso: [
      {
        slug: 'check-env-before-recommending',
        name: 'Check Environment',
        why: 'same failure mode',
      },
    ],
    user_improvements: [],
  };
  const update = {
    attested: true,
    attested_from: 'verbatim',
    applies_when: 'This wording must not overwrite the established one.',
    keywords: ['verification', 'runtime, checks'],
    retrospective: [
      // exact recurrence: the same lesson from another conversation
      'When attempting a fix, execute the change and read the output before claiming success.',
      // genuinely new lesson
      'When attempting a diagnosis, inspect the live structure before proposing a patch.',
    ],
    quoteOf: {
      'When attempting a diagnosis, inspect the live structure before proposing a patch.':
        'look at the running thing first (conv-b)',
    },
    dead_ends: ['rewriting the config file'],
    key_files: ['api/server/mm-memory/product-b/merge.js'],
    see_also: [
      { slug: 'check-env-before-recommending', name: 'Check Environment', why: 'duplicate reason' },
    ],
    user_improvements: ['Read the terminal output, not the narration.'],
  };
  const merged = mergeEntity(existing, update, '2026-12-21');

  // dedup: exact recurrence did NOT double the lesson
  assert.strictEqual(
    merged.retrospective.length,
    2,
    `dedup keeps 2 lessons, got ${merged.retrospective.length}`,
  );
  // sources accumulate (the recurrence IS the recurrence count)
  assert.strictEqual(merged.sources, 2, 'sources accumulate');
  // appliesWhen written once: the first conversation's wording stands
  ok(
    merged.appliesWhen.startsWith('You are about to patch'),
    `first wording stands, got ${merged.appliesWhen}`,
  );
  // attested rides through
  assert.strictEqual(merged.attested, true, 'attested flag rides');
  // keywords: cleaned (no comma-joined), deduped case-insensitively, newest last
  ok(merged.keywords.includes('verification'), 'existing keyword kept');
  ok(
    merged.keywords.includes('runtime checks'),
    `comma-joined cleaned, got ${JSON.stringify(merged.keywords)}`,
  );
  const vIdx = merged.keywords.findIndex((k) => k.toLowerCase() === 'verification');
  const rIdx = merged.keywords.findIndex((k) => k.toLowerCase() === 'runtime checks');
  ok(vIdx < rIdx, `newest last, got ${JSON.stringify(merged.keywords)}`);
  // quoteOf: existing wins per lesson; the new lesson gains its quote
  assert.strictEqual(
    merged.quoteOf[
      'When attempting a fix, execute the change and read the output before claiming success.'
    ],
    'please verify the build first (conv-a)',
    'existing quote wins',
  );
  assert.strictEqual(
    merged.quoteOf[
      'When attempting a diagnosis, inspect the live structure before proposing a patch.'
    ],
    'look at the running thing first (conv-b)',
    'new lesson carries its quote',
  );
  // see-also: union by slug, first reason wins, capped
  assert.strictEqual(
    merged.seeAlso.length,
    1,
    `see-also deduped by slug, got ${merged.seeAlso.length}`,
  );
  // dead ends deduped in
  ok(merged.dead_ends.includes('rewriting the config file'), 'dead end merged');
  // user_improvements normalised to "**date**: text" and prepended (newest first)
  assert.deepStrictEqual(
    merged.user_improvements,
    ['**2026-12-21**: Read the terminal output, not the narration.'],
    `improvement normalised, got ${JSON.stringify(merged.user_improvements)}`,
  );
});

test('2: mergeEntity near-duplicate lessons drop (first wording wins), keyword cap holds', () => {
  const existing = {
    name: 'Sample',
    type: 'task-type',
    scope: 'collaboration',
    sources: 1,
    keywords: [],
    retrospective: ['When attempting a fix, read the executed output before claiming success.'],
    quoteOf: {},
    dead_ends: [],
    key_files: [],
    seeAlso: [],
    user_improvements: [],
  };
  const update = {
    keywords: Array.from({ length: MAX_KEYWORDS + 4 }, (_, i) => `kw${String(i).padStart(2, '0')}`),
    retrospective: ['When attempting a fix, read the executed output before claiming success now.'],
  };
  const merged = mergeEntity(existing, update, '2026-12-22');
  assert.strictEqual(
    merged.retrospective.length,
    1,
    `near-duplicate dropped (Jaccard >= 0.7), got ${JSON.stringify(merged.retrospective)}`,
  );
  ok(
    merged.retrospective[0].includes('executed output before claiming success.'),
    'first wording wins',
  );
  assert.strictEqual(
    merged.keywords.length,
    MAX_KEYWORDS,
    `keyword cap ${MAX_KEYWORDS}, got ${merged.keywords.length}`,
  );
  assert.ok(
    merged.keywords[merged.keywords.length - 1] ===
      `kw${String(MAX_KEYWORDS + 3).padStart(2, '0')}`,
    'newest last',
  );
});

test('3: mergePairPages — pure page arithmetic (sources add, assumption + 2 sources -> confirmed)', () => {
  const survivor = {
    name: 'A',
    sources: 1,
    retrospective: ['lesson one'],
    lifecycle: 'assumption',
    updated: '2026-12-01',
    keywords: ['alpha'],
  };
  const absorbed = {
    name: 'B',
    sources: 2,
    retrospective: ['lesson one', 'lesson two'],
    lifecycle: 'assumption',
    updated: '2026-12-15',
    keywords: ['beta'],
  };
  const merged = mergePairPages(survivor, absorbed, '2026-12-22');
  assert.strictEqual(merged.sources, 3, 'sources add up');
  assert.deepStrictEqual(merged.retrospective, ['lesson one', 'lesson two'], 'lessons deduped');
  assert.strictEqual(merged.lifecycle, 'confirmed', 'merge IS the recurrence: 2+ sources confirms');
  assert.strictEqual(merged.single_source, false, 'single_source cleared');
  assert.strictEqual(merged.updated, '2026-12-22', 'updated takes the newest stamp');
  assert.deepStrictEqual(merged.keywords, ['alpha', 'beta'], 'keywords merged');
  // the inputs are not mutated
  assert.strictEqual(survivor.sources, 1, 'survivor not mutated');
});

test('4: pageIdentity — name + applies when, lowercased (the original formula)', () => {
  assert.strictEqual(
    pageIdentity({ name: 'Verify Runtime', appliesWhen: 'You patch code.' }),
    'verify runtime. you patch code.',
  );
  // The original formula is `${name}. ${appliesWhen || ''}`.trim(): with no
  // appliesWhen the trailing '. ' collapses to '.' (work-graph.js:1009).
  assert.strictEqual(pageIdentity({ name: 'Verify Runtime' }), 'verify runtime.');
});

// ── 5-12. mergeDuplicateEntities: store-backed ──────────────────────────────

let client,
  store,
  dbsBefore = [];

// A stub embedder: deterministic pseudo-vectors over a fixed vocabulary.
// The vocabulary covers BOTH identity words (name + applies_when) and lesson
// words, so identity texts of near-duplicate pages embed to near-identical
// vectors (cosine >= 0.90) while an unrelated page stays far below the bar.
// failAt makes the stub throw from call N onward (degradation test).
function stubEmbedder({ failAt } = {}) {
  const VOCAB = [
    'verify',
    'runtime',
    'structures',
    'before',
    'patching',
    'code',
    'inspect',
    'live',
    'state',
    'diagnosis',
    'ledger',
    'rows',
    'attempting',
    'fix',
    'about',
    'executed',
    'when',
    'first',
  ];
  return {
    enabled: true,
    calls: 0,
    async embed(text) {
      if (failAt != null && this.calls >= failAt) {
        throw new Error('stub embedder: endpoint down');
      }
      this.calls++;
      const t = String(text).toLowerCase();
      return VOCAB.map((w) => (t.includes(w) ? 1 : 0.01));
    },
  };
}

function seededPage(slug, name, facts, sources, extra) {
  return Object.assign(
    {
      slug,
      name,
      scope: 'collaboration',
      status: 'active',
      facts: facts.map((text) => ({ text })),
      see_also: [],
      sources,
      fact_count: facts.length,
      updated: '2026-12-20T00:00:00.000Z',
      front_matter: { title: name, scope: 'collaboration' },
    },
    extra || {},
  );
}

// The duplicate pair used by the main scenario. Identities share the
// identity vocabulary; the lessons share most tokens (lesson cosine >= 0.70).
const DUP_APPLIES = 'You are about to patch code you have not executed.';
const DUP_LESSON_A = 'When attempting a fix, verify runtime structures before patching code.';

async function seedUser(userId) {
  // Two duplicate collaboration pages (same identity, near-identical lessons)
  // and one unrelated page. The duplicate pair exercises the merge; the
  // unrelated page must never be touched.
  const otherLesson = 'When writing a ledger row, carry the entity slug from the named entity.';
  const rows = [
    // page "verify-runtime-structures-before-patching": 2 sources (2 convs)
    lessonRow(
      'a1000000000000001',
      'conv-dup-1',
      '2026-12-10',
      'verify-runtime-structures-before-patching',
      'Verify Runtime Structures Before Patching',
      DUP_LESSON_A,
      {
        entity: {
          name: 'Verify Runtime Structures Before Patching',
          type: 'task-type',
          slug: 'verify-runtime-structures-before-patching',
          scope: 'collaboration',
          applies_when: DUP_APPLIES,
        },
      },
    ),
    lessonRow(
      'a1000000000000002',
      'conv-dup-1',
      '2026-12-10',
      'verify-runtime-structures-before-patching',
      'Verify Runtime Structures Before Patching',
      'When attempting a diagnosis, inspect live state before patching code.',
      {
        entity: {
          name: 'Verify Runtime Structures Before Patching',
          type: 'task-type',
          slug: 'verify-runtime-structures-before-patching',
          scope: 'collaboration',
          applies_when: DUP_APPLIES,
        },
      },
    ),
    lessonRow(
      'a1000000000000003',
      'conv-dup-2',
      '2026-12-12',
      'verify-runtime-structures-before-patching',
      'Verify Runtime Structures Before Patching',
      DUP_LESSON_A,
      {
        entity: {
          name: 'Verify Runtime Structures Before Patching',
          type: 'task-type',
          slug: 'verify-runtime-structures-before-patching',
          scope: 'collaboration',
          applies_when: DUP_APPLIES,
        },
      },
    ),
    // page "inspect-live-state-before-patching-code": 1 source, NEWER page
    lessonRow(
      'a1000000000000004',
      'conv-dup-3',
      '2026-12-18',
      'inspect-live-state-before-patching-code',
      'Verify Runtime Structures Before Patching Code',
      DUP_LESSON_A,
      {
        entity: {
          name: 'Verify Runtime Structures Before Patching Code',
          type: 'task-type',
          slug: 'inspect-live-state-before-patching-code',
          scope: 'collaboration',
          applies_when: DUP_APPLIES,
        },
      },
    ),
    // unrelated page
    lessonRow(
      'a1000000000000005',
      'conv-other',
      '2026-12-15',
      'carry-entity-slug-ledger-rows',
      'Carry Entity Slug On Ledger Rows',
      otherLesson,
    ),
  ];
  for (const r of rows) await store.appendRow(userId, r);
  await store.upsertPage(
    userId,
    seededPage(
      'verify-runtime-structures-before-patching',
      'Verify Runtime Structures Before Patching',
      [DUP_LESSON_A, 'When attempting a diagnosis, inspect live state before patching code.'],
      2,
      { subject: 'verify runtime structures before patching code' },
    ),
  );
  await store.upsertPage(
    userId,
    seededPage(
      'inspect-live-state-before-patching-code',
      'Verify Runtime Structures Before Patching Code',
      [DUP_LESSON_A],
      1,
      { updated: '2026-12-21T00:00:00.000Z' },
    ),
  );
  await store.upsertPage(
    userId,
    seededPage(
      'carry-entity-slug-ledger-rows',
      'Carry Entity Slug On Ledger Rows',
      [otherLesson],
      1,
    ),
  );
}

test('setup: connect, record db list BEFORE, drop and seed mm_b161d_eval', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await store.init();
  await seedUser(USER);
});

test('5: duplicate pages absorb — more sources wins; absorbed slug becomes an alias row', async () => {
  const embedder = stubEmbedder();
  const r = await mergeDuplicateEntities({ store, userId: USER, embedder });
  ok(r && Array.isArray(r.merged), `result shape: ${JSON.stringify(r)}`);
  assert.strictEqual(r.merged.length, 1, `exactly one merge: ${JSON.stringify(r.merged)}`);
  const m = r.merged[0];
  assert.strictEqual(
    m.absorbed,
    'inspect-live-state-before-patching-code',
    `absorbed side: ${m.absorbed}`,
  );
  assert.strictEqual(
    m.survivor,
    'verify-runtime-structures-before-patching',
    `survivor side: ${m.survivor}`,
  );
  assert.strictEqual(m.sources, 3, `sources add up: ${m.sources}`);

  // The alias row exists in the ledger (append-only, contract-valid).
  const rows = await store.listRows(USER, {});
  const aliasRows = rows.filter((x) => x.kind === 'alias');
  assert.strictEqual(
    aliasRows.length,
    1,
    `one alias row: ${JSON.stringify(aliasRows.map((x) => x.id))}`,
  );
  // core/alias.js doctrine: old/new follow the lexicographic direction so
  // aliasMap's union survivor is stable. The merge entry records whether
  // the resolver's survivor matches the original's rule.
  assert.strictEqual(
    aliasRows[0].old,
    'verify-runtime-structures-before-patching',
    'lex-larger is old (absorbed side)',
  );
  assert.strictEqual(
    aliasRows[0].new,
    'inspect-live-state-before-patching-code',
    'lex-smaller is new (resolver survivor)',
  );
  assert.strictEqual(
    m.survivorAligned,
    false,
    'original survivor (more sources) != resolver survivor (lex): flagged',
  );

  // Reader resolution: both slugs resolve to ONE identity (the resolver's
  // lexicographic survivor). The pair is merged either way.
  const map = aliasMap(rows);
  const ra = map.get('verify-runtime-structures-before-patching');
  const rb = map.get('inspect-live-state-before-patching-code');
  assert.ok(ra && ra === rb, `one identity: ${ra} vs ${rb}`);

  // The unrelated page is untouched: no alias touches it, no rows changed.
  const otherRows = rows.filter(
    (x) => x.entity && x.entity.slug === 'carry-entity-slug-ledger-rows',
  );
  assert.strictEqual(otherRows.length, 1, 'unrelated row untouched');
  const otherPage = await store.getPage(USER, { slug: 'carry-entity-slug-ledger-rows' });
  ok(otherPage && otherPage.status === 'active', 'unrelated page untouched');
});

test('6: idempotent — a replay appends nothing new', async () => {
  const embedder = stubEmbedder();
  const r2 = await mergeDuplicateEntities({ store, userId: USER, embedder });
  assert.strictEqual(r2.merged.length, 0, `replay merges nothing: ${JSON.stringify(r2.merged)}`);
  const rows = await store.listRows(USER, {});
  assert.strictEqual(rows.filter((x) => x.kind === 'alias').length, 1, 'still one alias row');
});

test('7: survivor rule — a tie on sources resolves to the OLDER page', async () => {
  // Fresh user: two pages, equal sources (1 each). The older page (earlier
  // row dates) must survive per the original's rule. Slugs chosen so the
  // lexicographic order is INVERTED vs the age order: the older page is
  // 'mmm-...' (lex-larger). The alias row follows the lex direction
  // (resolver stability), but the merge entry must name the OLDER page as
  // the survivor and flag the disagreement.
  const uid = `${USER}-tie`;
  const lesson = 'When attempting a fix, verify runtime structures before patching code.';
  await store.appendRow(
    uid,
    lessonRow(
      'b1000000000000001',
      'conv-tie-new',
      '2026-12-20',
      'aaa-runtime-structures-first',
      'Verify Runtime Structures First',
      lesson,
      {
        entity: {
          name: 'Verify Runtime Structures First',
          type: 'task-type',
          slug: 'aaa-runtime-structures-first',
          scope: 'collaboration',
          applies_when: 'You are about to patch code you have not executed.',
        },
      },
    ),
  );
  await store.appendRow(
    uid,
    lessonRow(
      'b1000000000000002',
      'conv-tie-old',
      '2026-11-01',
      'mmm-runtime-structures-first',
      'Verify Runtime Structures First',
      lesson,
      {
        entity: {
          name: 'Verify Runtime Structures First',
          type: 'task-type',
          slug: 'mmm-runtime-structures-first',
          scope: 'collaboration',
          applies_when: 'You are about to patch code you have not executed.',
        },
      },
    ),
  );
  await store.upsertPage(
    uid,
    seededPage('aaa-runtime-structures-first', 'Verify Runtime Structures First', [lesson], 1),
  );
  await store.upsertPage(
    uid,
    seededPage('mmm-runtime-structures-first', 'Verify Runtime Structures First', [lesson], 1),
  );
  const r = await mergeDuplicateEntities({ store, userId: uid, embedder: stubEmbedder() });
  assert.strictEqual(r.merged.length, 1, `one merge: ${JSON.stringify(r.merged)}`);
  assert.strictEqual(
    r.merged[0].survivor,
    'mmm-runtime-structures-first',
    `the older page is the survivor on a tie: ${JSON.stringify(r.merged[0])}`,
  );
  assert.strictEqual(
    r.merged[0].absorbed,
    'aaa-runtime-structures-first',
    'the newer page is absorbed',
  );
  assert.strictEqual(r.merged[0].survivorAligned, false, 'lex resolver disagrees: flagged');
});

test('8: attested pages are skipped in both directions', async () => {
  const uid = `${USER}-attested`;
  const lesson = 'When attempting a fix, verify runtime structures before patching code.';
  await store.appendRow(
    uid,
    lessonRow(
      'c1000000000000001',
      'conv-att-1',
      '2026-12-10',
      'attested-dup-one',
      'Attested Dup One',
      lesson,
      { attested: true, attested_from: 'verbatim' },
    ),
  );
  await store.appendRow(
    uid,
    lessonRow(
      'c1000000000000002',
      'conv-att-2',
      '2026-12-12',
      'plain-dup-two',
      'Plain Dup Two',
      lesson,
    ),
  );
  await store.upsertPage(
    uid,
    seededPage('attested-dup-one', 'Attested Dup One', [lesson], 1, { attested: true }),
  );
  await store.upsertPage(uid, seededPage('plain-dup-two', 'Plain Dup Two', [lesson], 1));
  const r = await mergeDuplicateEntities({ store, userId: uid, embedder: stubEmbedder() });
  assert.strictEqual(
    r.merged.length,
    0,
    `attested page never absorbed: ${JSON.stringify(r.merged)}`,
  );
});

test('9: person/context pages are skipped', async () => {
  const uid = `${USER}-person`;
  const lesson = 'The colleague prefers short status updates in the evening.';
  await store.appendRow(
    uid,
    lessonRow(
      'd1000000000000001',
      'conv-p-1',
      '2026-12-10',
      'colleague-status-prefs',
      'Colleague Status Prefs',
      lesson,
      {
        entity: {
          name: 'Colleague Status Prefs',
          type: 'preference',
          slug: 'colleague-status-prefs',
          scope: 'person',
        },
      },
    ),
  );
  await store.appendRow(
    uid,
    lessonRow(
      'd1000000000000002',
      'conv-p-2',
      '2026-12-12',
      'colleague-evening-updates',
      'Colleague Evening Updates',
      lesson,
      {
        entity: {
          name: 'Colleague Evening Updates',
          type: 'preference',
          slug: 'colleague-evening-updates',
          scope: 'person',
        },
      },
    ),
  );
  await store.upsertPage(
    uid,
    seededPage('colleague-status-prefs', 'Colleague Status Prefs', [lesson], 1, {
      scope: 'person',
    }),
  );
  await store.upsertPage(
    uid,
    seededPage('colleague-evening-updates', 'Colleague Evening Updates', [lesson], 1, {
      scope: 'person',
    }),
  );
  const r = await mergeDuplicateEntities({ store, userId: uid, embedder: stubEmbedder() });
  assert.strictEqual(r.merged.length, 0, `person pages never merged: ${JSON.stringify(r.merged)}`);
});

test('10: no embedder -> visible keyword fallback, never a throw', async () => {
  const uid = `${USER}-fallback`;
  const l1 = 'When attempting a fix, verify runtime structures before patching code.';
  await store.appendRow(
    uid,
    lessonRow('e1000000000000001', 'conv-fb-1', '2026-12-10', 'fb-dup-one', 'Fallback Dup One', l1),
  );
  await store.appendRow(
    uid,
    lessonRow('e1000000000000002', 'conv-fb-2', '2026-12-14', 'fb-dup-two', 'Fallback Dup One', l1),
  );
  await store.upsertPage(uid, seededPage('fb-dup-one', 'Fallback Dup One', [l1], 2));
  await store.upsertPage(uid, seededPage('fb-dup-two', 'Fallback Dup One', [l1], 1));
  const r = await mergeDuplicateEntities({ store, userId: uid, embedder: null });
  ok(r && Array.isArray(r.merged), `no throw, result shape: ${JSON.stringify(r)}`);
  assert.strictEqual(r.mode, 'keyword', `degraded mode is visible: ${JSON.stringify(r)}`);
  assert.strictEqual(
    r.merged.length,
    1,
    `keyword fallback still merges exact duplicates: ${JSON.stringify(r.merged)}`,
  );
});

test('11: throwing embedder -> visible skip with a reason, never a throw', async () => {
  const uid = `${USER}-embedfail`;
  const l1 = 'When attempting a fix, verify runtime structures before patching code.';
  await store.appendRow(
    uid,
    lessonRow(
      'f1000000000000001',
      'conv-ef-1',
      '2026-12-10',
      'ef-dup-one',
      'Embed Fail Dup One',
      l1,
    ),
  );
  await store.appendRow(
    uid,
    lessonRow(
      'f1000000000000002',
      'conv-ef-2',
      '2026-12-14',
      'ef-dup-two',
      'Embed Fail Dup Two',
      l1,
    ),
  );
  await store.upsertPage(uid, seededPage('ef-dup-one', 'Embed Fail Dup One', [l1], 1));
  await store.upsertPage(uid, seededPage('ef-dup-two', 'Embed Fail Dup Two', [l1], 1));
  const embedder = stubEmbedder({ failAt: 0 }); // fails on the first call
  const r = await mergeDuplicateEntities({ store, userId: uid, embedder });
  ok(r && Array.isArray(r.merged), `no throw: ${JSON.stringify(r)}`);
  assert.strictEqual(r.merged.length, 0, 'nothing merged when embedding fails');
  ok(
    r.skipped && /embed/i.test(String(r.skipped)),
    `skip is visible with a reason: ${JSON.stringify(r.skipped)}`,
  );
});

test('teardown: drop mm_b161d_eval, print db list AFTER, assert unchanged', async () => {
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
