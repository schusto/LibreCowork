#!/usr/bin/env node
'use strict';
// test-page-staleness.js — acceptance tests for MM-41 (card BE-3):
// persist `updated` / `last_used` on page projections so the MM-36
// client-side staleness filter has real data instead of stale-unknown.
//
// Derived FROM THE CONTRACT: contract v1.2.0 (CHANGELOG entry for MM-41):
//   - `updated`  (RFC 3339, optional): set on EVERY republish of the page.
//   - `last_used` (RFC 3339, optional): set ONLY by a genuine usage event
//     (a search hit in mcp-tools search_work_graph); absent when never
//     observed — never fabricated.
//   - Both optional: pages without them deserialize cleanly (no migration).
//
// Surface under test: product-b/store.js (markPageUsed), product-b/mcp-tools.js
// (search_work_graph usage stamping, republishPage via resolve_assumption) and
// the browse endpoints GET /pages, GET /page (routes/mm-memory.js).
//
// DATA SAFETY (binding): tests run ONLY against the isolated database
// mm_b41_eval. The db is dropped in the teardown test and the database list is
// printed before/after to prove the live Mongo is untouched.
//
// Synthetic data only (contract §3.3).
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        node api/server/mm-memory/tests/test-page-staleness.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const mcpTools = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
const { _createCoexistenceSwitch } = require(path.join(PRODUCT_B_DIR, 'coexistence.js'));

const DB_NAME = 'mm_b41_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_b41_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/;

// ── stubs for the route file's unresolvable imports (test-browse-routes.js pattern) ──

const stubbedIds = new Map();
function stubModule(id, exports) {
  stubbedIds.set(id, exports);
  const m = new Module();
  m.id = m.filename = id;
  m.loaded = true;
  m.exports = exports;
  require.cache[id] = m;
}
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (stubbedIds.has(request)) return request;
  return origResolve.call(this, request, ...rest);
};
function fakeExpress() {
  const router = {
    routes: [],
    get: (...a) => router.routes.push(a),
    post: (...a) => router.routes.push(a),
  };
  const app = { use: () => app };
  app.Router = () => router;
  return app;
}
function fakeRequireJwtAuth(req, res, next) {
  next();
}
stubModule('express', fakeExpress());
const MIDDLEWARE_STUB = { requireJwtAuth: fakeRequireJwtAuth };
stubModule(path.join(MM_DIR, '..', 'middleware.js'), MIDDLEWARE_STUB);
stubModule('~/server/middleware', MIDDLEWARE_STUB);
// MM-96: the route loads the capability system at require time; these tests
// never exercise the admin gate, so a permissive stub keeps the route loadable.
stubModule('~/server/middleware/roles/capabilities', {
  hasCapability: async () => true,
});
stubModule('@librechat/data-schemas', {
  SystemCapabilities: { ACCESS_ADMIN: 'access:admin' },
});

const ROUTE_CANDIDATES = [
  path.resolve(MM_DIR, '..', 'routes', 'mm-memory.js'), // base layout
  path.resolve(MM_DIR, '..', '..', '..', 'api', 'server', 'routes', 'mm-memory.js'),
];
const ROUTE_FILE = ROUTE_CANDIDATES.find((p) => fs.existsSync(p));
if (!ROUTE_FILE) {
  console.log(
    'SKIP: routes/mm-memory.js not present in this tree (canonical carries no host routes). Run from base/ to execute.',
  );
  process.exit(0);
}
const routeMod = require(ROUTE_FILE);
const router = routeMod.router || routeMod;
const handlers = {};
for (const entry of router.routes || []) {
  const [routePath, ...fns] = entry;
  const fn = fns[fns.length - 1];
  if (typeof fn === 'function') handlers[routePath] = fn;
}

// ── fixtures (synthetic, contract-shaped) ───────────────────────────────────

function lessonRow(over) {
  return Object.assign(
    {
      id: 'b41a000000a1',
      conv: 'conv-2026-0041',
      date: '2026-12-10',
      entity: {
        name: 'example-method',
        type: 'task-type',
        slug: 'example-method',
        scope: 'collaboration',
        keywords: ['widget', 'calibration'],
      },
      lesson: 'Example lesson about widget calibration for synthetic testing.',
      provenance: { type: 'inferred' },
      lifecycle: 'confirmed',
    },
    over || {},
  );
}

function assumptionRow(over) {
  return Object.assign(
    {
      id: 'b41a000000b1',
      conv: 'conv-2026-0041',
      date: '2026-12-11',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        subject: 'Example Person',
      },
      lesson: 'Example Person prefers morning standups.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
}

function page(over) {
  return Object.assign(
    {
      slug: 'example-method',
      name: 'Example Method',
      scope: 'collaboration',
      status: 'active',
      lifecycle: 'confirmed',
      facts: [
        {
          text: 'Example lesson about widget calibration for synthetic testing.',
          provenance: { type: 'inferred' },
        },
      ],
      see_also: [],
      sources: 1,
      fact_count: 1,
      front_matter: { title: 'Example Method', scope: 'collaboration', links: [] },
    },
    over || {},
  );
}

// ── tiny test harness (same shape as the other suites) ──────────────────────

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

// ── minimal req/res ─────────────────────────────────────────────────────────

const config = { memory: { mm: { enabled: true, dbName: DB_NAME } } };
function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(c) {
      res.statusCode = c;
      return res;
    },
    json(b) {
      res.body = b;
      return res;
    },
  };
  return res;
}
async function call(handler, userId, query) {
  const res = makeRes();
  await handler({ config, user: { id: userId }, body: {}, query: query || {} }, res);
  if (res.statusCode !== 200) {
    throw new Error(`expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s, tools;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  tools = mcpTools.createMcpTools({ store: s });

  // user-a: a confirmed page + row (search target), an assumption pair
  // (republish target), and a LEGACY page with neither new field.
  await s.appendRow('user-a', lessonRow());
  await s.upsertPage('user-a', page());
  await s.appendRow('user-a', assumptionRow());
  await s.appendRow('user-a', assumptionRow({ id: 'b41a000000b2', conv: 'conv-2026-0042' }));
  await s.upsertPage(
    'user-a',
    page({
      slug: 'example-person',
      name: 'Example Person',
      lifecycle: 'assumption',
      facts: [
        { text: 'Example Person prefers morning standups.', provenance: { type: 'inferred' } },
      ],
      front_matter: { title: 'Example Person', scope: 'person', links: [] },
    }),
  );
  await s.upsertPage(
    'user-a',
    page({
      slug: 'legacy-method',
      name: 'Legacy Method',
      lifecycle: 'confirmed',
      facts: [
        {
          text: 'A pre-MM-41 page carrying neither updated nor last_used.',
          provenance: { type: 'inferred' },
        },
      ],
      front_matter: { title: 'Legacy Method', scope: 'collaboration', links: [] },
    }),
  );
  // user-b: one page that must never be stamped by user-a activity.
  await s.upsertPage('user-b', page({ slug: 'beta-secret-page', name: 'Beta Secret Page' }));
});

// ── 1. republish bumps `updated` ────────────────────────────────────────────

test('republish (resolve_assumption confirm) stamps top-level updated + front_matter mirror', async () => {
  const before = await s.getPage('user-a', { slug: 'example-person' });
  ok(before, 'page exists before the decision');
  ok(before.updated === undefined, 'seeded page has no top-level updated yet');

  const res = await tools.resolve_assumption({
    userId: 'user-a',
    id: 'b41a000000b1',
    decision: 'confirm',
  });
  eq(res.outcome.promoted, true, 'two-source promotion happened, so the page republished');

  const after = await s.getPage('user-a', { slug: 'example-person' });
  ok(
    typeof after.updated === 'string' && RFC3339.test(after.updated),
    `top-level updated is an RFC 3339 stamp, got ${JSON.stringify(after.updated)}`,
  );
  eq(
    after.front_matter.updated,
    after.updated,
    'front_matter mirror agrees with the top-level stamp',
  );
  ok(
    Date.parse(after.updated) > Date.parse(before.front_matter.updated || '2000-01-01T00:00:00Z'),
    'stamp is newer than the pre-republish state',
  );
});

test('a second republish bumps updated again (EVERY republish, not just the first)', async () => {
  const first = (await s.getPage('user-a', { slug: 'example-person' })).updated;
  // A second decision on the same slug republishes again.
  await s.appendRow(
    'user-a',
    assumptionRow({ id: 'b41a000000b3', lesson: 'Example Person owns a blue bicycle.' }),
  );
  await s.appendRow(
    'user-a',
    assumptionRow({
      id: 'b41a000000b4',
      conv: 'conv-2026-0043',
      lesson: 'Example Person owns a blue bicycle.',
    }),
  );
  await tools.resolve_assumption({ userId: 'user-a', id: 'b41a000000b3', decision: 'confirm' });
  const second = (await s.getPage('user-a', { slug: 'example-person' })).updated;
  ok(typeof second === 'string' && RFC3339.test(second), 'second stamp present');
  ok(Date.parse(second) >= Date.parse(first), 'second stamp is not older than the first');
});

// ── 2. usage event sets last_used; absence is never fabricated ──────────────

// The search + republish-preservation pair runs on a DEDICATED slug so the
// two tests cannot couple through one page's lifecycle.
test('search hit stamps last_used on the hit page (the genuine usage event)', async () => {
  await s.appendRow(
    'user-a',
    lessonRow({
      id: 'b41a000000e1',
      conv: 'conv-2026-0045',
      entity: {
        name: 'usage-method',
        type: 'task-type',
        slug: 'usage-method',
        scope: 'collaboration',
        keywords: ['widget', 'calibration'],
      },
      lesson: 'Usage-tracked example lesson about widget calibration.',
    }),
  );
  await s.upsertPage(
    'user-a',
    page({
      slug: 'usage-method',
      name: 'Usage Method',
      facts: [
        {
          text: 'Usage-tracked example lesson about widget calibration.',
          provenance: { type: 'inferred' },
        },
      ],
      front_matter: { title: 'Usage Method', scope: 'collaboration', links: [] },
    }),
  );

  const before = await s.getPage('user-a', { slug: 'usage-method' });
  ok(before.last_used === undefined, 'no last_used before any search');

  const res = await tools.search_work_graph({ query: 'widget calibration', userId: 'user-a' });
  ok(
    res.hits.some((h) => h.slug === 'usage-method'),
    'the page surfaces as a hit',
  );

  const after = await s.getPage('user-a', { slug: 'usage-method' });
  ok(
    typeof after.last_used === 'string' && RFC3339.test(after.last_used),
    `last_used stamped as RFC 3339, got ${JSON.stringify(after.last_used)}`,
  );
  eq(after.front_matter.last_used, after.last_used, 'front_matter mirror agrees');
  // This page was never republished, so it has no `updated` to preserve; the
  // usage stamp must not have invented one.
  ok(after.updated === undefined, 'the usage stamp did not fabricate an updated');
});

test('pages NOT hit by a search keep last_used absent (never fabricated)', async () => {
  // 'legacy-method' shares no keywords with the query above; it stays unobserved.
  const legacy = await s.getPage('user-a', { slug: 'legacy-method' });
  ok(legacy.last_used === undefined, 'unhit page keeps last_used absent');
  ok(legacy.updated === undefined, 'unhit page keeps updated absent too');
  const b = await s.getPage('user-b', { slug: 'beta-secret-page' });
  ok(b.last_used === undefined, "user B's page is never stamped by user-a activity");
});

test('republish preserves an existing last_used and does not invent one', async () => {
  // Dedicated slug: seed a recurrence pair (assumptions), stamp usage via a
  // search, then republish through a confirm and check the stamp survives.
  const seed = (id, conv) => ({
    id,
    conv,
    date: '2026-12-12',
    entity: {
      name: 'preserve-method',
      type: 'task-type',
      slug: 'preserve-method',
      scope: 'collaboration',
      keywords: ['gadget', 'assembly'],
    },
    lesson: 'Preservation example lesson about gadget assembly.',
    provenance: { type: 'inferred' },
    lifecycle: 'assumption',
  });
  await s.appendRow('user-a', seed('b41a000000d1', 'conv-2026-0046'));
  await s.appendRow('user-a', seed('b41a000000d2', 'conv-2026-0047'));
  await s.upsertPage(
    'user-a',
    page({
      slug: 'preserve-method',
      name: 'Preserve Method',
      lifecycle: 'assumption',
      facts: [
        {
          text: 'Preservation example lesson about gadget assembly.',
          provenance: { type: 'inferred' },
          lifecycle: 'assumption',
        },
      ],
      front_matter: { title: 'Preserve Method', scope: 'collaboration', links: [] },
    }),
  );

  const search = await tools.search_work_graph({ query: 'gadget assembly', userId: 'user-a' });
  ok(
    search.hits.some((h) => h.slug === 'preserve-method'),
    'preserve-method surfaces as a hit',
  );
  const before = await s.getPage('user-a', { slug: 'preserve-method' });
  ok(before.last_used, 'the search stamped last_used');

  const res = await tools.resolve_assumption({
    userId: 'user-a',
    id: 'b41a000000d1',
    decision: 'confirm',
  });
  eq(res.outcome.promoted, true, 'recurrence pair promoted, so the page republished');
  const after = await s.getPage('user-a', { slug: 'preserve-method' });
  eq(
    after.last_used,
    before.last_used,
    'republish carries the observed last_used forward unchanged',
  );
  ok(typeof after.updated === 'string' && RFC3339.test(after.updated), 'republish stamped updated');
});

test('store.markPageUsed: stamps a page, no-ops on an unknown slug, guards userId', async () => {
  const stamped = await s.markPageUsed('user-b', 'beta-secret-page');
  eq(stamped, true, 'existing page stamped');
  const b = await s.getPage('user-b', { slug: 'beta-secret-page' });
  ok(
    typeof b.last_used === 'string' && RFC3339.test(b.last_used),
    'last_used present after markPageUsed',
  );
  const missing = await s.markPageUsed('user-b', 'no-such-page');
  eq(missing, false, 'unknown slug is a no-op returning false');
  await assert.rejects(() => s.markPageUsed('', 'x'), /userId/);
});

// ── 3. legacy pages (no new fields) read back cleanly everywhere ────────────

test('legacy page deserializes cleanly through the store (no migration)', async () => {
  const legacy = await s.getPage('user-a', { slug: 'legacy-method' });
  ok(legacy, 'legacy page reads back');
  eq(legacy.slug, 'legacy-method');
  ok(
    legacy.updated === undefined && legacy.last_used === undefined,
    'fields stay absent, not null-filled',
  );
  const all = await s.listPages('user-a', {});
  ok(
    all.some((p) => p.slug === 'legacy-method'),
    'legacy page present in listPages',
  );
});

test('GET /page: legacy page returns with null stamps; stamped page returns real stamps', async () => {
  const legacyOut = await call(handlers['/page'], 'user-a', { slug: 'legacy-method' });
  eq(legacyOut.page.updated, null, 'absent updated surfaces as null (explicit, not fabricated)');
  eq(legacyOut.page.last_used, null, 'absent last_used surfaces as null');
  eq(legacyOut.rows.length, 0, 'the legacy page has no ledger rows of its own');

  const stampedOut = await call(handlers['/page'], 'user-a', { slug: 'preserve-method' });
  ok(RFC3339.test(stampedOut.page.updated), 'updated stamp present on the stamped page');
  ok(RFC3339.test(stampedOut.page.last_used), 'last_used stamp present on the stamped page');
  ok(stampedOut.rows.length >= 2, "the page's ledger rows are attached");
});

test('GET /pages: every page carries updated/last_used keys; legacy = null, stamped = RFC 3339', async () => {
  const all = await call(handlers['/pages'], 'user-a');
  ok(all.pages.length >= 3, 'all user-a pages listed');
  for (const p of all.pages) {
    ok('updated' in p && 'last_used' in p, `${p.slug}: both keys present on the wire`);
    if (p.updated !== null)
      ok(RFC3339.test(p.updated), `${p.slug}: updated is RFC 3339 when present`);
    if (p.last_used !== null)
      ok(RFC3339.test(p.last_used), `${p.slug}: last_used is RFC 3339 when present`);
  }
  const legacy = all.pages.find((p) => p.slug === 'legacy-method');
  eq(legacy.updated, null, 'legacy page: null, never fabricated');
  eq(legacy.last_used, null, 'legacy page: null, never fabricated');
  const stamped = all.pages.find((p) => p.slug === 'preserve-method');
  ok(stamped.last_used !== null, 'searched+republished page carries its real stamp');
});

// ── MM-121: facetCounts (the review pills' full-corpus counts) ──────────────
//
// The client's 200-page load used to undercount every pill once the corpus
// grew past the cap (the screenshot defect: 25+170 pills vs a 295-page
// corpus). facetCounts counts over the UNFILTERED set server-side.

test('facetCounts: lifecycle/status/domain/staleness over the full corpus', async () => {
  // Seed a fresh user with a known page mix (the file's page() fixture shape:
  // sources/fact_count/front_matter are contract-required).
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 200 * 86400000).toISOString();
  await s.upsertPage(
    'facet-user',
    page({
      slug: 'fa',
      name: 'A',
      scope: 'person',
      lifecycle: 'assumption',
      domains: ['world', 'personal'],
      facts: [{ text: 'a', valid_from: now }],
    }),
  );
  await s.upsertPage(
    'facet-user',
    page({
      slug: 'fb',
      name: 'B',
      scope: 'person',
      status: 'tombstone',
      lifecycle: 'confirmed',
      domains: ['reflection'],
      facts: [{ text: 'b', valid_from: old }],
    }),
  );
  // The legacy shape (no lifecycle, no domains) cannot go through upsertPage
  // (contract-validated): insert the raw document, the way pre-discipline
  // rows actually exist in the ledger.
  await db.collection('mm_pages').insertOne({
    userId: 'facet-user',
    slug: 'fc',
    name: 'C',
    scope: 'person',
    status: 'active',
    facts: [{ text: 'c' }], // no lifecycle, no domains, no dates
    see_also: [],
    sources: 1,
    fact_count: 1,
    front_matter: { title: 'C', scope: 'person', links: [] },
  });
  // A page for ANOTHER user must never be counted.
  await s.upsertPage(
    'facet-other',
    page({
      slug: 'fo',
      name: 'O',
      scope: 'person',
      lifecycle: 'assumption',
      domains: ['world'],
      facts: [{ text: 'o', valid_from: now }],
    }),
  );

  const f = await s.facetCounts('facet-user');
  eq(f.total, 3, 'total counts only this user');
  eq(f.lifecycle.assumption, 1, 'lifecycle: assumption');
  eq(f.lifecycle.confirmed, 1, 'lifecycle: confirmed');
  eq(f.status.active, 2, 'status: active');
  eq(f.status.tombstone, 1, 'status: tombstone (the contract enum: active|tombstone)');
  eq(f.domain.world, 1, 'domain: world counts once (fa)');
  eq(f.domain.personal, 1, 'domain: personal (fa)');
  eq(f.domain.reflection, 1, 'domain: reflection (fb)');
  eq(f.domain.unsegmented, 1, 'domain: unsegmented is exactly the unstamped page (fc)');
  eq(f.staleness.fresh, 1, 'staleness: fresh (fa, now)');
  eq(f.staleness.stale, 2, 'staleness: stale includes old (fb) and unknown (fc)');
});

test('facetCounts: the /pages route carries facets alongside the page slice', async () => {
  // This file's call() invokes the registered handler directly (the file
  // records handlers by path, not middleware tuples).
  const out = await call(handlers['/pages'], 'facet-user', { limit: '1' });
  ok(out.facets, 'facets present');
  eq(out.facets.total, 3, 'facets count the FULL corpus, not the slice');
  eq(out.pages.length, 1, 'the slice honours limit');
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_b41_eval and print db list AFTER', async () => {
  await db.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_b41_eval is gone');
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
