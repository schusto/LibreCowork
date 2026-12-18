#!/usr/bin/env node
'use strict';
// test-mm135-link-invalidate.js — MM-135: the link_invalidate WRITER.
//
// The gap: MM had the READER (core/see-also.js buildSeeAlso honours
// kind:link_invalidate by dropping the edge) but NO WRITER: nothing ever
// appended a link_invalidate row, so a refuted fact never reopened the
// accepted link pairs that depended on it. The writer is ported faithfully
// from mcp/memory/lib/work-graph.js:1457-1469 (appendFactRejectionEvents)
// into core/see-also.js (linkInvalidateRows) and wired into the resolve
// reject/correct path (product-b/resolve.js reopenAcceptedPairs).
//
// The round trip under test (the card's acceptance):
//   refute a fact -> the dependent link pair is invalidated ->
//   buildSeeAlso drops it -> republish purges it from see_also.
//
// DATA SAFETY (binding): isolated db mm_mm135_eval only (guard regex),
// dropped in teardown with the database list asserted before/after.
// Synthetic data only. NEVER mm_memory_test.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm135-link-invalidate.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.join(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const seeAlsoMod = require(path.join(MM_DIR, 'core', 'see-also.js'));
const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));

const DB_NAME = 'mm_mm135_eval';
assert(/^mm_mm135_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'mm135-synthetic-a';

// ── tiny harness (test-mm112 pattern) ────────────────────────────────────────
const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── fixtures ─────────────────────────────────────────────────────────────────
function lessonRow(id, slug, name, lesson) {
  return {
    id,
    conv: `conv-${id}`,
    date: '2026-12-10',
    entity: { name, type: 'project', slug, scope: 'collaboration', keywords: [] },
    lesson,
    provenance: { type: 'inferred' },
    lifecycle: 'confirmed',
  };
}
function linkRow(a, b, date) {
  return {
    id: seeAlsoMod.linkId(a, b),
    kind: 'link',
    a: a < b ? a : b,
    b: a < b ? b : a,
    an: a,
    bn: b,
    why: 'synthetic: shared quokka planning vocabulary',
    date: date || '2026-12-15',
  };
}
function page(slug, name, seeAlso) {
  return {
    slug,
    name,
    scope: 'collaboration',
    status: 'active',
    facts: [{ text: `Synthetic fact for ${slug}.` }],
    see_also: seeAlso || [],
    sources: 1,
    fact_count: 1,
    front_matter: { title: name, scope: 'collaboration', links: [] },
  };
}

let client,
  store,
  tools,
  dbsBefore = [];

async function main() {
  test('connect, record db list BEFORE, drop and seed mm_mm135_eval', async () => {
    const { MongoClient } = require(storeMod.resolveDriverPath());
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
    await client.db(DB_NAME).dropDatabase();
    store = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
    await store.init();
    tools = createResolveTools({ store });

    // The refuted fact's page + its partner + an untouched control page.
    await store.appendRow(
      USER,
      lessonRow('aaaaaa135001', 'alpha-team', 'Alpha Team', 'Alpha plans the quokka rollout.'),
    );
    await store.appendRow(
      USER,
      lessonRow('bbbbbb135002', 'beta-project', 'Beta Project', 'Beta tracks the quokka budget.'),
    );
    await store.appendRow(
      USER,
      lessonRow('cccccc135003', 'gamma-notes', 'Gamma Notes', 'Gamma keeps unrelated notes.'),
    );
    // Accepted pair touching alpha-team (the pair the refutation must reopen).
    await store.appendRow(USER, linkRow('alpha-team', 'beta-project'));
    // Accepted pair NOT touching alpha-team (must stay accepted).
    await store.appendRow(USER, linkRow('beta-project', 'gamma-notes', '2026-12-14'));
    // A rejected pair touching alpha-team (never accepted: must NOT reopen).
    await store.appendRow(USER, {
      id: seeAlsoMod.linkRejectId('alpha-team', 'delta-ops'),
      kind: 'link_reject',
      a: 'alpha-team',
      b: 'delta-ops',
      date: '2026-12-14',
    });
    // Pages carrying the projected edges.
    await store.upsertPage(
      USER,
      page('alpha-team', 'Alpha Team', [
        {
          type: 'related',
          to: 'beta-project',
          why: 'synthetic: shared quokka planning vocabulary',
        },
      ]),
    );
    await store.upsertPage(
      USER,
      page('beta-project', 'Beta Project', [
        { type: 'related', to: 'alpha-team', why: 'synthetic: shared quokka planning vocabulary' },
        { type: 'related', to: 'gamma-notes', why: 'synthetic: shared quokka planning vocabulary' },
      ]),
    );
  });

  test('unit: linkInvalidateRows reopens only currently-ACCEPTED pairs touching the slug', () => {
    const rows = [
      linkRow('alpha-team', 'beta-project'),
      linkRow('beta-project', 'gamma-notes', '2026-12-14'),
      {
        id: seeAlsoMod.linkRejectId('alpha-team', 'delta-ops'),
        kind: 'link_reject',
        a: 'alpha-team',
        b: 'delta-ops',
        date: '2026-12-14',
      },
    ];
    const out = seeAlsoMod.linkInvalidateRows(rows, 'aaaaaa135001', 'alpha-team', '2026-12-18');
    ok(out.length === 1, 'exactly one invalidation row (the accepted alpha pair)');
    ok(out[0].kind === 'link_invalidate', 'row kind');
    ok(out[0].fact_id === 'aaaaaa135001', 'fact_id is the refuted row id');
    ok(out[0].a === 'alpha-team' && out[0].b === 'beta-project', 'a<b sorted');
    ok(
      out[0].id === seeAlsoMod.linkInvalId('alpha-team', 'beta-project', 'aaaaaa135001'),
      'content-derived id (reference tuple)',
    );
    // An already-invalidated pair does NOT reopen (linkKnowledge: undecided).
    const out2 = seeAlsoMod.linkInvalidateRows(
      rows.concat([
        {
          kind: 'link_invalidate',
          id: 'eeeeee135099',
          a: 'alpha-team',
          b: 'beta-project',
          fact_id: 'dddddd135000',
          date: '2026-12-16',
        },
      ]),
      'aaaaaa135001',
      'alpha-team',
      '2026-12-18',
    );
    ok(out2.length === 0, 'an already-invalidated pair is undecided, not re-invalidated');
  });

  test('reject: the dependent pair is invalidated and republish purges it from see_also', async () => {
    const res = await tools.resolve_assumption({
      userId: USER,
      id: 'aaaaaa135001',
      decision: 'reject',
      reason: 'synthetic refutation',
    });
    ok(res.outcome.tombstoned === 'aaaaaa135001', 'row tombstoned');
    ok(
      Array.isArray(res.persisted.reopened_pairs) && res.persisted.reopened_pairs.length === 1,
      'persisted.reopened_pairs carries exactly the reopened pair',
    );
    const inval = (await store.listRows(USER, { kind: 'link_invalidate' })).filter(
      (r) => r.fact_id === 'aaaaaa135001' && r.a === 'alpha-team' && r.b === 'beta-project',
    );
    ok(inval.length === 1, 'one link_invalidate row persisted for the accepted pair');
    ok(
      inval[0].id === seeAlsoMod.linkInvalId('alpha-team', 'beta-project', 'aaaaaa135001'),
      'persisted row carries the reference id',
    );
    // The projection: buildSeeAlso drops the edge...
    const all = await store.listRows(USER, {});
    const proj = seeAlsoMod.buildSeeAlso(all);
    ok(
      !(proj['alpha-team'] || []).some((e) => e.to === 'beta-project'),
      'buildSeeAlso drops the invalidated edge',
    );
    // ...and the resolve-driven republish already purged it from the page.
    // NOTE (fixture discipline): republishPage republishes exactly the page
    // whose fact was refuted (alpha-team). beta-project's page carries no
    // ledger rows of its own here, so it is NOT republished by the decision;
    // its projection is asserted through republishPageSeeAlso, the same
    // surgical projection the nightly republish block uses.
    const alpha = await store.getPage(USER, { slug: 'alpha-team' });
    ok(
      alpha && !alpha.see_also.some((e) => e.to === 'beta-project'),
      'republish purged the edge from see_also',
    );
    const { republishPageSeeAlso } = require(path.join(PRODUCT_B_DIR, 'republish.js'));
    const r = await republishPageSeeAlso(store, USER, 'beta-project', all);
    ok(r, 'beta-project page republished');
    const beta = await store.getPage(USER, { slug: 'beta-project' });
    ok(
      beta && !beta.see_also.some((e) => e.to === 'alpha-team'),
      'reverse side purged by the projection',
    );
    // The untouched pair survives the same republish.
    ok(beta && beta.see_also.some((e) => e.to === 'gamma-notes'), 'unrelated pair untouched');
  });

  test('correct: the refuted statement reopens its pairs too (doCorrect tombstones)', async () => {
    // A fresh fact on a fresh slug with an accepted pair.
    await store.appendRow(
      USER,
      lessonRow(
        'eeeeee135004',
        'epsilon-notes',
        'Epsilon Notes',
        'Epsilon plans the mangosteen pilot.',
      ),
    );
    await store.appendRow(
      USER,
      lessonRow('ffffff135005', 'zeta-team', 'Zeta Team', 'Zeta runs the mangosteen ops.'),
    );
    await store.appendRow(USER, linkRow('epsilon-notes', 'zeta-team'));
    const res = await tools.resolve_assumption({
      userId: USER,
      id: 'eeeeee135004',
      decision: 'correct',
      new_text: 'Epsilon never planned the mangosteen pilot.',
    });
    ok(
      Array.isArray(res.persisted.reopened_pairs) && res.persisted.reopened_pairs.length === 1,
      'correct reopens the accepted pair (the tombstoned statement was refuted)',
    );
    const proj = seeAlsoMod.buildSeeAlso(await store.listRows(USER, {}));
    ok(
      !(proj['epsilon-notes'] || []).some((e) => e.to === 'zeta-team'),
      'corrected pair drops from the projection',
    );
  });

  test('non-refutation decisions never call the MM-135 writer', async () => {
    // Scoped assertion: zero NEW rows with fact_id = a lesson row id (the
    // writer's signature). The resolve diff loop appends its OWN
    // link_invalidate audit rows for in-place lifecycle changes (a: b:
    // fact_id: the row id, reason 'lifecycle ...'); that is pre-existing
    // MM behaviour, NOT the MM-135 writer, and is deliberately untouched.
    const writerRows = async () =>
      (await store.listRows(USER, { kind: 'link_invalidate' })).filter(
        (r) => r.a !== r.b, // the writer emits real pairs; the diff loop emits a===b
      );
    const before = (await writerRows()).length;
    // confirm on an untouched live row: the decision path runs, writes no
    // pair invalidation.
    await tools.resolve_assumption({ userId: USER, id: 'cccccc135003', decision: 'confirm' });
    // A move (refile + relocation): a move is not a refutation.
    await tools.resolve_assumption({
      userId: USER,
      id: 'bbbbbb135002',
      decision: 'move',
      title: 'Beta Project',
    });
    const after = await writerRows();
    ok(after.length === before, 'zero new pair link_invalidate rows on confirm/move');
  });

  test('teardown: drop mm_mm135_eval, assert the db list is unchanged', async () => {
    await client.db(DB_NAME).dropDatabase();
    const dbsAfter = (await client.db().admin().listDatabases()).databases
      .map((d) => d.name)
      .sort();
    console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
    assert.deepStrictEqual(dbsAfter, dbsBefore, 'live Mongo untouched: db list identical');
    await client.close();
  });

  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}: ${e.message}`);
    }
  }
  console.log(failures ? `FAILED: ${failures}` : 'ALL PASS');
  process.exitCode = failures ? 1 : 0;
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exitCode = 1;
});
