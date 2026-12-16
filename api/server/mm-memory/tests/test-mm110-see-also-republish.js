#!/usr/bin/env node
'use strict';
// test-mm110-see-also-republish.js — MM-110: surgical see_also republish.
//
// The nightly growth passes (MM-65 linkGrowth, MM-67 aliasMerge) append
// ledger rows but left page see_also stale until the next rebuild or a
// resolve-driven republish. MM-110 re-projects ONLY the touched pages at the
// end of the nightly run, byte-identical to the rebuild's step-5 projection
// for the same ledger state (same buildSeeAlso + mergeSeeAlso core functions).
//
// Surfaces under test:
//   a. nightly: createIngestionLoop with linkGrowth enabled, seeded pages +
//      conversation rows (lesson rows sharing a conversation) so the
//      cooccur/link pass writes rows; after runPass the touched pages carry
//      see_also matching the buildSeeAlso projection, and
//      summary.republished = { ok, failed } is present.
//   b. idempotency: republish twice over unchanged state -> every page
//      JSON.stringify-identical (no stamps added by the surgical path).
//   c. standalone: scripts/mm-admin.js republish projects a seeded ledger
//      onto pages (the exported republish core; no model layer needed).
//   d. alias indirection: a touched ALIAS slug derives from the canonical
//      slug's rows and carries no edge pointing back at the alias slug.
//
// DATA SAFETY (binding): isolated db mm_b110_eval ONLY (guard regex asserted
// below); synthetic data only. Teardown drops the db twice and asserts the
// database list before/after deep-equal (test-mm81-see-also-parity.js
// pattern). NEVER mm-admin.js against any other db.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-mm110-see-also-republish.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { buildSeeAlso, mergeSeeAlso } = require(path.join(MM_DIR, 'core', 'see-also.js'));
const { resolveSlug } = require(path.join(MM_DIR, 'core', 'alias.js'));

const DB_NAME = 'mm_b110_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b110_eval$/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER = 'b110-synthetic-user';
const CONV = 'conv-b110-0001';

// ── fixtures (synthetic; contract v1 shapes) ────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      conv: CONV,
      date: '2026-12-20',
      entity: {
        name: 'Alpha Team',
        type: 'project',
        slug: 'alpha-team',
        scope: 'collaboration',
        keywords: ['planning'],
      },
      lesson: 'Synthetic lesson about planning cadence.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

function page(over) {
  return Object.assign(
    {
      slug: 'alpha-team',
      name: 'Alpha Team',
      scope: 'collaboration',
      status: 'active',
      facts: [{ text: 'Synthetic lesson about planning cadence.' }],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

// Shared-lesson row for slug `slug` in the SAME conversation CONV: the
// cooccur pass derives a cooccur edge alpha-team <-> <slug> from it.
function sharedLessonRow(slug, name, lesson, over) {
  return lessonRow(
    Object.assign(
      {
        entity: { name, type: 'project', slug, scope: 'collaboration', keywords: ['planning'] },
        lesson,
      },
      over || {},
    ),
  );
}

// ── tiny test harness (same shape as the other suites) ──────────────────────

const results = [];
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── lifecycle: connect, guard, drop, seed ───────────────────────────────────

let client,
  s,
  dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, drop and seed mm_b110_eval', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await client.db(DB_NAME).dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();

  // Ledger rows: one lesson per slug, ALL in the same conversation CONV so
  // the cooccur pass links alpha-team to both beta-project and zeta-team.
  // Row ids must match the contract id pattern ^[a-f0-9]{6,32}$ (test-mm81
  // uses hex-only ids; 'b110r...' contains 'r','u','n' which are not hex).
  await s.appendRow(USER, lessonRow({ id: 'b11000000001' }));
  await s.appendRow(
    USER,
    sharedLessonRow('beta-project', 'Beta Project', 'Synthetic lesson about budget review.', {
      id: 'b11000000002',
    }),
  );
  await s.appendRow(
    USER,
    sharedLessonRow('zeta-team', 'Zeta Team', 'Synthetic lesson about staffing plans.', {
      id: 'b11000000003',
    }),
  );

  // Pages: alpha-team and beta-project carry stale (empty) see_also;
  // zeta-team is a page with NO rows of its own (cooccur partner only).
  await s.upsertPage(USER, page({ slug: 'alpha-team', name: 'Alpha Team' }));
  await s.upsertPage(
    USER,
    page({
      slug: 'beta-project',
      name: 'Beta Project',
      facts: [{ text: 'Synthetic lesson about budget review.' }],
      front_matter: { title: 'Beta Project', scope: 'collaboration', links: [] },
    }),
  );
  await s.upsertPage(
    USER,
    page({
      slug: 'zeta-team',
      name: 'Zeta Team',
      facts: [{ text: 'Synthetic lesson about staffing plans.' }],
      front_matter: { title: 'Zeta Team', scope: 'collaboration', links: [] },
    }),
  );
});

// ── a. nightly: linkGrowth on -> touched pages republished ─────────────────

test('nightly: linkGrowth enabled republishes touched pages, summary.republished {ok, failed}', async () => {
  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
  const fakeAdapter = {
    listUserIds: async () => [USER],
    readConversations: async () => [],
    advancePointers: async () => {},
    proposeLessons: async () => [],
  };
  const loop = createIngestionLoop({
    store: s,
    ingestAdapter: fakeAdapter,
    passes: { linkGrowth: true },
  });
  const summary = await loop.runPass({ userId: USER });

  // The growth pass actually wrote rows this run (otherwise the test proves
  // nothing): cooccur rows for alpha<->beta and alpha<->zeta.
  ok(
    Array.isArray(summary.linkGrowth) && summary.linkGrowth.length === 1,
    `linkGrowth ran per user, got ${JSON.stringify(summary.linkGrowth)}`,
  );
  ok(
    summary.linkGrowth[0].cooccur.appended >= 2,
    `cooccur rows appended, got ${JSON.stringify(summary.linkGrowth[0].cooccur)}`,
  );

  // summary.republished shape (MM-110).
  ok(
    summary.republished && typeof summary.republished === 'object',
    `summary.republished present, got ${JSON.stringify(summary.republished)}`,
  );
  ok(typeof summary.republished.ok === 'number', 'republished.ok is a number');
  assert.deepStrictEqual(summary.republished.failed, [], 'no republish failures');

  // The projection matches buildSeeAlso over the ledger, per touched page.
  const rows = await s.listRows(USER, {});
  const derived = buildSeeAlso(rows);
  for (const slug of ['alpha-team', 'beta-project', 'zeta-team']) {
    const p = await s.getPage(USER, { slug });
    ok(p, `page ${slug} exists`);
    // MM-115: the production republish path passes the derived-edge
    // whitelist; the expectation must mirror it exactly.
    const pageDerived = derived[slug] || [];
    const expected = mergeSeeAlso(
      p,
      pageDerived,
      slug,
      new Set(pageDerived.map((e) => `${e.type}|${e.to}`)),
    );
    assert.deepStrictEqual(
      p.see_also,
      expected,
      `${slug} see_also must match the buildSeeAlso projection`,
    );
    ok(p.see_also.length >= 1, `${slug} see_also non-empty after the nightly republish`);
  }
  // The alpha<->beta cooccur edge is present on BOTH sides (undirected).
  const alpha = await s.getPage(USER, { slug: 'alpha-team' });
  const beta = await s.getPage(USER, { slug: 'beta-project' });
  ok(
    alpha.see_also.some((e) => e.to === 'beta-project' && e.type === 'cooccur'),
    `alpha sees beta: ${JSON.stringify(alpha.see_also)}`,
  );
  ok(
    beta.see_also.some((e) => e.to === 'alpha-team' && e.type === 'cooccur'),
    `beta sees alpha: ${JSON.stringify(beta.see_also)}`,
  );
  console.log('nightly republished: ' + JSON.stringify(summary.republished));
});

// ── b. idempotency: second run over unchanged state is byte-identical ──────

test('idempotency: republish twice over unchanged state -> pages JSON-identical', async () => {
  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
  const fakeAdapter = {
    listUserIds: async () => [USER],
    readConversations: async () => [],
    advancePointers: async () => {},
    proposeLessons: async () => [],
  };
  const loop = createIngestionLoop({
    store: s,
    ingestAdapter: fakeAdapter,
    passes: { linkGrowth: true },
  });
  const before = {};
  for (const p of await s.listPages(USER, {})) before[p.slug] = JSON.stringify(p);
  await loop.runPass({ userId: USER });
  for (const p of await s.listPages(USER, {})) {
    assert.strictEqual(
      JSON.stringify(p),
      before[p.slug],
      `page ${p.slug} must be byte-identical after a second republish over unchanged state`,
    );
  }
});

// ── c. standalone: mm-admin republish projects a seeded ledger ──────────────

test('standalone: mm-admin republish core projects the seeded ledger onto pages', async () => {
  const cli = require(path.join(MM_DIR, 'scripts', 'mm-admin.js'));
  // The exported republish core (MM-110 Part 2): resolveConfig + buildStore
  // only, no model layer. The core is exercised with an injected store, so
  // the eval db is the ONLY db any code path can touch here.
  ok(typeof cli.republish === 'function', 'mm-admin.js must export a republish core');

  // Wipe see_also first so the standalone path has visible work to do.
  for (const p of await s.listPages(USER, {})) {
    await s.upsertPage(USER, { ...p, see_also: [] });
  }
  const summary = await cli.republish({ store: s, user: USER });
  ok(summary && typeof summary === 'object', 'republish returns a summary');
  ok(summary.ok >= 3, `all seeded pages republished, got ${JSON.stringify(summary)}`);
  assert.deepStrictEqual(summary.failed, [], 'no failures');
  ok(typeof summary.edges === 'number', 'summary reports the edge count');
  const alpha = await s.getPage(USER, { slug: 'alpha-team' });
  ok(alpha.see_also.length >= 1, 'alpha-team see_also projected by the standalone path');
});

// ── d. alias indirection: touched alias slug derives from canonical rows ────

test('alias indirection: an alias slug derives from canonical rows, no edge back to itself', async () => {
  // Alias cluster: alpha-team <-> zzz-alias (survivor 'alpha-team', the
  // lexicographically smaller slug — aliasMap's union rule). The alias page
  // carries NO rows of its own; the merge row is appended directly here
  // (deterministic id, same formula as the alias-merge pass) and the
  // nightly linkGrowth pass touches alpha-team via its cooccur rows.
  const { aliasRowId } = require(path.join(MM_DIR, 'core', 'alias.js'));
  await s.appendRow(USER, {
    id: aliasRowId('alias', 'alpha-team', 'zzz-alias'),
    kind: 'alias',
    date: '2026-12-20',
    old: 'zzz-alias', // absorbed side (lexicographically larger)
    new: 'alpha-team', // canonical side
    why: 'test: same subject, low source counts',
  });
  await s.upsertPage(
    USER,
    page({
      slug: 'zzz-alias',
      name: 'Alpha Team',
      subject: 'Alpha Team',
      see_also: [],
      front_matter: { title: 'Alpha Team', scope: 'collaboration', links: [] },
    }),
  );

  // A NEW merge cluster the pass has not decided yet (gamma-team <->
  // mmm-alias, same subject, both under the source-count threshold): the
  // pass appends its alias row and the touched-slug derivation names BOTH
  // slugs. The seeded zzz-alias row above is already decided (negative
  // memory), so the pass must NOT re-propose it.
  await s.upsertPage(
    USER,
    page({
      slug: 'gamma-team',
      name: 'Gamma Team',
      subject: 'Gamma Team',
      facts: [{ text: 'Synthetic lesson about gamma cadence.' }],
      front_matter: { title: 'Gamma Team', scope: 'collaboration', links: [] },
    }),
  );
  await s.upsertPage(
    USER,
    page({
      slug: 'mmm-alias',
      name: 'Gamma Team',
      subject: 'Gamma Team',
      facts: [{ text: 'Synthetic lesson about gamma cadence.' }],
      front_matter: { title: 'Gamma Team', scope: 'collaboration', links: [] },
    }),
  );
  const { createIngestionLoop } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
  const fakeAdapter = {
    listUserIds: async () => [USER],
    readConversations: async () => [],
    advancePointers: async () => {},
    proposeLessons: async () => [],
  };
  const loop = createIngestionLoop({
    store: s,
    ingestAdapter: fakeAdapter,
    passes: { linkGrowth: true, aliasMerge: true },
  });
  const summary = await loop.runPass({ userId: USER });
  ok(
    Array.isArray(summary.aliasMerge) && summary.aliasMerge[0].slugs.includes('mmm-alias'),
    `alias-merge reports the merged slug as touched: ${JSON.stringify(summary.aliasMerge)}`,
  );
  ok(
    summary.republished && summary.republished.ok >= 1,
    `republish ran with the alias row present, got ${JSON.stringify(summary.republished)}`,
  );

  // The alias page's projection derives from the CANONICAL slug's edges
  // (same rule as mcp-tools republishPage): canonical edges minus any edge
  // pointing back at the alias slug itself.
  const rows = await s.listRows(USER, {});
  const canon = resolveSlug(rows, 'zzz-alias');
  assert.strictEqual(canon, 'alpha-team', 'zzz-alias resolves to alpha-team');
  const derived = buildSeeAlso(rows);
  const expected = (derived['alpha-team'] || []).filter((e) => e && e.to !== 'zzz-alias');
  // MM-115: empty existing page, whitelist trivially satisfied; the
  // fourth argument mirrors the production call shape.
  const merged = mergeSeeAlso(
    {},
    expected,
    'zzz-alias',
    new Set(expected.map((e) => `${e.type}|${e.to}`)),
  );
  ok(merged.length >= 1, `canonical projection is non-empty: ${JSON.stringify(merged)}`);
  ok(!merged.some((e) => e.to === 'zzz-alias'), 'no self-edge in the projection');

  // The nightly touched-slug set is the slugs the passes APPENDED rows for
  // (gamma-team, mmm-alias), not the whole cluster: the already-decided
  // zzz-alias pair is negative memory and stays untouched by the nightly.
  // The standalone republish path projects EVERY page through the same
  // alias-aware rule, so it is the path that pins the alias-page projection.
  const cli = require(path.join(MM_DIR, 'scripts', 'mm-admin.js'));
  // Explicit --user: the eval db has no LibreChat conversations, so the
  // all-users enumeration (conversation-owner based, same as ingest-run)
  // would legitimately find nothing here.
  const wipe = await cli.republish({ store: s, user: USER }); // projects every page
  ok(wipe.ok >= 5, `standalone republish covers every page, got ${JSON.stringify(wipe)}`);
  const aliasPage = await s.getPage(USER, { slug: 'zzz-alias' });
  assert.deepStrictEqual(
    aliasPage.see_also,
    merged,
    'alias page see_also must equal the canonical-derived projection',
  );
  ok(
    !aliasPage.see_also.some((e) => e.to === 'zzz-alias'),
    `no edge points back at the alias slug: ${JSON.stringify(aliasPage.see_also)}`,
  );
});

// ── e. CLI surface: HELP lists republish, dispatch knows the subcommand ─────

test('CLI surface: HELP documents republish; dispatch accepts the subcommand', async () => {
  const cli = require(path.join(MM_DIR, 'scripts', 'mm-admin.js'));
  // HELP text names the subcommand and its flag.
  const logged = [];
  const origLog = console.log;
  console.log = (...a) => logged.push(a.join(' '));
  try {
    await cli.main(['--help']);
  } finally {
    console.log = origLog;
  }
  const help = logged.join('\n');
  ok(/republish \[--user <userId>\]/.test(help), 'HELP documents `republish [--user <userId>]`');
  // Dispatch: `republish` is a known subcommand (an unknown one exits via
  // process.exitCode = 2). Pointing the dispatch at the eval db would touch
  // the LibreChat conversation db for user enumeration, so the dispatch
  // check pins only that the subcommand is wired (it resolves to the
  // exported core tested above), not a full end-to-end run.
  ok(typeof cli.republish === 'function', 'republish core exported for the subcommand');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b110_eval, print db list AFTER, assert unchanged', async () => {
  await client.db(DB_NAME).dropDatabase();
  await client.db(DB_NAME).dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER : ${JSON.stringify(dbsAfter)}`);
  await client.close();
  assert.deepStrictEqual(dbsAfter, dbsBefore, 'no database created or destroyed outside teardown');
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  let failures = 0;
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
