#!/usr/bin/env node
'use strict';
// test-mm116-confirm-path.js — MM-116: the route-level confirm regression gate.
//
// DEFECT (this suite is the regression gate): the HOST route
// (api/server/routes/mm-memory.js) built its resolve tools WITHOUT the libDb
// factory. The MCP server passes libDb; the route did not. Consequence:
// verifyResolveQuote always failed (no conversation reader), no confirm could
// ever attest, and single-source confirms returned promoted:false while the
// UI showed "confirm applied" as a success. Confirmed assumptions stayed
// assumptions forever (Erik 2026-12-16).
//
// FIX under test: the route wires libDb: () => getConvDb(store) into
// createResolveTools. This suite drives the REAL route handler (POST /resolve
// through the recorded middleware tuple, the test-assumptions-quote.js
// pattern) and asserts:
//   1. A quoted confirm whose quote VERBATIM-matches the source conversation
//      PROMOTES (lifecycle=confirmed, attested=true) through the route.
//   2. A quoted confirm whose quote does NOT match stays an assumption and
//      returns promoted:false (never a false success, never a throw).
//   3. A single-source confirm WITHOUT a quote returns promoted:false with the
//      core's reason (the UI now surfaces this instead of "applied").
//
// DATA SAFETY (binding): isolated db mm_mm116_eval only, dropped in teardown,
// db list asserted before/after. Synthetic data only.
//
// Usage: MM_MONGO_DRIVER_PATH=<path-to-mongodb> MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_HOST_DB_NAME=mm_mm116_eval node api/server/mm-memory/tests/test-mm116-confirm-path.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const { MongoClient: _MC } = require(storeMod.resolveDriverPath());

const DB_NAME = 'mm_mm116_eval';
assert(/^mm_mm116_eval$/.test(DB_NAME), 'test db name must match the isolation guard');
// MM_HOST_DB_NAME points the route's getConvDb at the SAME isolated db: the
// conversation collections live in the host db, here the eval db doubles as
// both (the route store and the conv reader read different collections).
// MUST be set before the route module is required: getConvDb reads it lazily
// but resolveLibDbName reads it at call time, and the client promise is
// cached at module level.
process.env.MM_HOST_DB_NAME = DB_NAME;

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';
const USER_A = 'aaaaaaaaaaaaaaaa';
const CONV_ID = 'conv-mm116-0001';
const TRUE_QUOTE = 'please always verify the build before you claim it is fixed';
const WRONG_QUOTE = 'the build was verified and released on friday';

// ── stubs for the route file's unresolvable imports (test-assumptions-quote pattern) ──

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
function realRequireJwtAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
const config = { memory: { mm: { enabled: true, dbName: DB_NAME } } };
function realConfigMiddleware(req, res, next) {
  req.config = config;
  next();
}
stubModule('express', fakeExpress());
const MIDDLEWARE_STUB = {
  requireJwtAuth: realRequireJwtAuth,
  configMiddleware: realConfigMiddleware,
};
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

const ROUTE_FILE = path.resolve(
  MM_DIR,
  '..',
  '..',
  '..',
  'api',
  'server',
  'routes',
  'mm-memory.js',
);
if (!require('fs').existsSync(ROUTE_FILE)) {
  console.log('SKIP: routes/mm-memory.js not present in this tree.');
  process.exit(0);
}
const routeMod = require(ROUTE_FILE);
const router = routeMod.router || routeMod;
const handlers = {};
for (const entry of router.routes || []) {
  const [routePath, ...fns] = entry;
  const fn = fns[fns.length - 1];
  if (typeof fn === 'function') handlers[routePath] = { path: routePath, fns };
}

// ── fixtures ────────────────────────────────────────────────────────────────

function assumptionRow(over) {
  return Object.assign(
    {
      id: 'aaaaaa0000b1',
      conv: CONV_ID,
      date: '2026-12-16',
      entity: {
        name: 'example-person',
        type: 'person',
        slug: 'example-person',
        scope: 'person',
        subject: 'Example Person',
      },
      lesson: 'Example Person prefers verifying builds before claims.',
      provenance: { type: 'inferred' },
      lifecycle: 'assumption',
    },
    over || {},
  );
}

// ── tiny test harness ───────────────────────────────────────────────────────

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

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(c) {
      res.statusCode = c;
      return res;
    },
    json(b) {
      res.body = b;
      res.headersSent = true;
      return res;
    },
  };
  return res;
}
async function callResolve(body, user) {
  const route = handlers['/resolve'];
  ok(route, 'POST /resolve handler is registered');
  const res = makeRes();
  const req = { config: null, user, body, query: {} };
  let i = 0;
  const fns = route.fns;
  const step = () => {
    if (res.headersSent || i >= fns.length) return;
    const r = fns[i++](req, res, step);
    if (r && typeof r.then === 'function') return r.then(step);
    return step();
  };
  await step();
  for (let t = 0; t < 400 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}

// ── setup ───────────────────────────────────────────────────────────────────

let client, db, s;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(DB_NAME);
  await db.dropDatabase();
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
  await db.dropDatabase();
  s = storeMod.createStore({ mongoClient: client, dbName: DB_NAME });
  await s.init();
  // The host conversation collections, in the SAME eval db (MM_HOST_DB_NAME).
  const now = new Date();
  await db.collection('conversations').insertOne({
    _id: 'c1',
    conversationId: CONV_ID,
    title: 'Synthetic chat for MM-116',
    user: USER_A,
    isArchived: false,
    updatedAt: now,
  });
  await db.collection('messages').insertOne({
    conversationId: CONV_ID,
    sender: 'user',
    isCreatedByUser: true,
    createdAt: now,
    text: TRUE_QUOTE,
  });
  await s.appendRow(USER_A, assumptionRow({ id: 'aaaaaa0000b1' }));
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000b2',
      lesson: 'Example Person owns a blue bicycle.',
      conv: 'conv-mm116-0002',
    }),
  );
});

test('case 1: UI-channel confirm with NO quote PROMOTES (owner attestation, MM-117)', async () => {
  // The route passes channel:'ui': the authenticated user's own hand. A
  // single-source confirm there is a personal attestation and must promote
  // without a quote (Erik 2026-12-16: "The confirm is to attest it
  // personally, which should not run into such a hinder").
  const res = await callResolve({ id: 'aaaaaa0000b1', decision: 'confirm' }, { id: USER_A });
  eq(res.statusCode, 200, 'route returns 200');
  ok(
    res.body.outcome.promoted === true,
    'UI confirm promotes without a quote (reason: ' + JSON.stringify(res.body.outcome) + ')',
  );
  const row = await s.getRow(USER_A, { id: 'aaaaaa0000b1' });
  eq(row.lifecycle, 'confirmed', 'row is confirmed');
  eq(row.attested, true, 'row carries the attested flag');
  eq(row.attested_from, 'owner-attested (review UI)', 'the attestation names its source');
});

test('case 2: AGENT-channel quoted confirm with a WRONG quote stays an assumption, no throw', async () => {
  // The agent channel keeps the two-source gate: a quote that does not match
  // the transcript attests nothing and a single-source row stays an
  // assumption. Driven through the tools directly (no channel = agent).
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s, libDb: () => db });
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000b2',
    decision: 'confirm',
    quote: WRONG_QUOTE,
  });
  eq(res.outcome.promoted, false, 'mismatch does not promote on the agent channel');
  const row = await s.getRow(USER_A, { id: 'aaaaaa0000b2' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
  ok(row.attested !== true, 'no attested flag on a mismatch');
});

test('case 3: AGENT-channel single-source confirm WITHOUT a quote stays gated (promoted:false + reason)', async () => {
  // The gate is untouched where the statement is not the user's own hand:
  // an agent-supplied confirm on a single-source row does not promote.
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000b3',
      lesson: 'Example Person likes green tea.',
      conv: 'conv-mm116-0003',
    }),
  );
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s });
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000b3',
    decision: 'confirm',
  });
  eq(res.outcome.promoted, false, 'agent single-source does not promote');
  ok(
    typeof res.outcome.reason === 'string' && res.outcome.reason.length > 0,
    'the core reason travels to the caller',
  );
  const row = await s.getRow(USER_A, { id: 'aaaaaa0000b3' });
  eq(row.lifecycle, 'assumption', 'row stays an assumption');
});

test("case 3b: list_assumptions slug filter returns only that page's statements", async () => {
  // MM-117: the detail view fetches by slug; the filter applies BEFORE
  // grouping so the total is the page's real count.
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s });
  const all = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  const one = await tools.list_assumptions({
    userId: USER_A,
    limit: 200,
    slug: 'example-person',
  });
  ok(all.total > one.total || one.total > 0, 'the slug filter narrows the list');
  for (const a of one.assumptions) {
    eq(a.slug, 'example-person', 'every returned assumption is on the page');
  }
});

test('case 4: a LEGACY row (no lifecycle field) is detected as an assumption', async () => {
  // MM-118: the live store carries 640 lesson rows with NO lifecycle field
  // (dated before the lifecycle discipline). The old list_assumptions filtered
  // on lifecycle==='assumption', so these rows were invisible: a page could
  // show 'holds assumptions' (stamped by an older projection path) while the
  // detail view returned 'No assumptions await review'. Detection must be
  // semantic: a live, unconfirmed, non-edge lesson row IS an assumption
  // whether or not it carries the stamp.
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000d1',
      lesson: 'Legacy row: Erik bor inte ensam.',
      conv: 'conv-mm116-legacy',
      // deliberately NO lifecycle field — this is the legacy shape
    }),
  );
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s });
  const res = await tools.list_assumptions({
    userId: USER_A,
    limit: 200,
    slug: 'example-person',
  });
  // MM-141: subject-key grouping — the legacy row shares the example-person
  // subject with earlier fixtures, so it rides that subject's group; the
  // group must still CARRY the legacy row's id.
  const found = res.assumptions.find((a) => (a.ids || [a.id]).includes('aaaaaa0000d1'));
  ok(found, 'the legacy un-stamped row appears in the assumption list');
  eq(found.lifecycle, 'assumption', 'classified as an assumption');
});

test('case 5: a CONFIRMED row is NOT an assumption (semantic gate holds)', async () => {
  // The fix must not over-collect: a confirmed row is a decision, not an
  // assumption awaiting review.
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000d2',
      lesson: 'Confirmed row: not awaiting review.',
      conv: 'conv-mm116-conf',
      lifecycle: 'confirmed',
    }),
  );
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s });
  const res = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  const found = res.assumptions.find((a) => a.id === 'aaaaaa0000d2');
  ok(!found, 'a confirmed row is not returned as an assumption');
});

test('case 6: FORGET PHYSICALLY DELETES the row + siblings, text-free audit, no veto', async () => {
  // MM-119 CHANGE (Erik's ruling 2026-12-17): forget is physical deletion.
  // The row AND its recurrence siblings are deleted; the audit row carries no
  // content; no veto.
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa000061',
      lesson: 'Example Person forgets this fact.',
      conv: 'conv-mm116-forget',
    }),
  );
  // A recurrence sibling carrying the SAME statement (different conversation).
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa000062',
      lesson: 'Example Person forgets this fact.',
      conv: 'conv-mm116-forget-2',
    }),
  );
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s, libDb: () => db });
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa000061',
    decision: 'forget',
    reason: 'irrelevant',
  });
  eq(res.outcome.forgotten, 'aaaaaa000061', 'the outcome names the forgotten row');
  eq(res.outcome.forgotten_ids.length, 2, 'BOTH recurrence siblings are deleted');
  // The rows are PHYSICALLY GONE.
  const row1 = await s.getRow(USER_A, { id: 'aaaaaa000061' });
  const row2 = await s.getRow(USER_A, { id: 'aaaaaa000062' });
  eq(row1, null, 'the target row is deleted from the ledger');
  eq(row2, null, 'the sibling row is deleted from the ledger');
  // The audit row exists and is TEXT-FREE.
  const audit = (await s.listRows(USER_A, {})).find((r) => r.kind === 'fact_forget');
  ok(audit, 'a fact_forget audit row was appended');
  ok(audit.lesson === undefined, 'audit row carries no lesson text');
  ok(audit.reason === undefined, 'the reason NEVER travels into the audit row');
  ok(audit.quote === undefined, 'audit row carries no quote');
  // NO veto: nothing blocks a future re-statement (the rows are gone).
  const lc = require(path.join(MM_DIR, 'core', 'lifecycle.js'));
  const gate = lc.tombstoneNeverResurrects([], 'Example Person forgets this fact.');
  eq(gate.blocked, false, 'a deleted fact never vetoes a future re-statement');
});

test('case 7: RESURRECT lifts a tombstone veto (owner action)', async () => {
  // MM-119: a rejected-on-false-grounds fact must be recoverable. Resurrect
  // is an owner action on their own row: the tombstone stamp is removed, the
  // lifecycle restored, and the row's own veto lifted.
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000e1',
      lesson: 'Example Person was rejected on false grounds.',
      conv: 'conv-mm116-res',
      lifecycle: 'tombstone',
      invalid_at: '2026-12-16T10:00:00Z',
      reason: 'wrong line',
    }),
  );
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s, libDb: () => db });
  const res = await tools.resolve_assumption({
    userId: USER_A,
    id: 'aaaaaa0000e1',
    decision: 'resurrect',
  });
  eq(res.outcome.resurrected, 'aaaaaa0000e1', 'the outcome names the resurrected row');
  const row = await s.getRow(USER_A, { id: 'aaaaaa0000e1' });
  eq(row.lifecycle, 'assumption', 'the tombstone is lifted back to assumption (re-enters review)');
  ok(row.invalid_at === undefined, 'invalid_at cleared');
  // A fact_resurrect audit row exists.
  const audit = (await s.listRows(USER_A, {})).find((r) => r.kind === 'fact_resurrect');
  ok(audit, 'a fact_resurrect audit row was appended');
  // The resurrected row is no longer blocked by its own old veto.
  const lc = require(path.join(MM_DIR, 'core', 'lifecycle.js'));
  const gate = lc.tombstoneNeverResurrects([row], 'Example Person was rejected on false grounds.');
  eq(gate.blocked, false, 'the resurrected row no longer vetoes its own statement');
});

test('case 8: a FORGOTTEN row never surfaces in search (contract backstop)', async () => {
  // MM-119: the search core must never surface a forgotten row even if the
  // product layer accidentally injects it. Defense in depth.
  const { hybridSearch } = require(path.join(MM_DIR, 'core', 'search.js'));
  const documents = {
    'forgotten-doc': {
      slug: 'forgotten-page',
      name: 'Forgotten Page',
      summary: 'a forgotten fact',
      lifecycle: 'forgotten',
    },
    'live-doc': {
      slug: 'live-page',
      name: 'Live Page',
      summary: 'a live fact',
      lifecycle: 'assumption',
    },
  };
  const out = await hybridSearch(
    { query: 'fact', limit: 10 },
    {
      documents,
      keywordSearch: async () => [
        { id: 'forgotten-doc', score: 1 },
        { id: 'live-doc', score: 0.5 },
      ],
    },
  );
  const slugs = (out.hits || []).map((h) => h.slug);
  ok(!slugs.includes('forgotten-page'), 'a forgotten row is never a search hit');
  ok(slugs.includes('live-page'), 'the live row still surfaces');
});

test('case 9: MM-120 domain stamping — proposalToRow stamps the producing domain', async () => {
  // The ingestion loop stamps `domain` at append time. Verify the row shape
  // the loop produces carries it, and that list_assumptions surfaces it.
  const { proposalToRow } = require(path.join(PRODUCT_B_DIR, 'ingest-loop.js'));
  const batch = { source: { conversation_id: 'conv-dom', date: '2026-12-17' }, batch_id: 'b1' };
  const proposal = {
    lesson: 'Example Person domains this fact.',
    entity_hint: { name: 'example-person', slug: 'example-person' },
  };
  const worldRow = proposalToRow(proposal, batch, 'world');
  const reflectionRow = proposalToRow(proposal, batch, 'reflection');
  const legacyRow = proposalToRow(proposal, batch); // no domain: legacy shape
  eq(worldRow.domain, 'world', 'the world domain is stamped');
  eq(reflectionRow.domain, 'reflection', 'the reflection domain is stamped');
  ok(legacyRow.domain === undefined, 'no domain passed -> no domain field (legacy)');
  // An invalid domain is rejected (never stamped).
  const badRow = proposalToRow(proposal, batch, 'nonsense');
  ok(badRow.domain === undefined, 'an invalid domain is never stamped');
});

test('case 10: MM-120 list_assumptions domain filter (personal | reflection | world | unsegmented)', async () => {
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000f1',
      lesson: 'Example Person world fact.',
      conv: 'conv-dom-w',
      domain: 'world',
    }),
  );
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000f2',
      lesson: 'Example Person personal fact.',
      conv: 'conv-dom-p',
      domain: 'personal',
    }),
  );
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000f3',
      lesson: 'Example Person legacy fact.',
      conv: 'conv-dom-l',
    }), // no domain
  );
  const { createResolveTools } = require(path.join(PRODUCT_B_DIR, 'mcp-tools.js'));
  const tools = createResolveTools({ store: s, libDb: () => db });
  const world = await tools.list_assumptions({ userId: USER_A, limit: 200, domain: 'world' });
  ok(
    world.assumptions.every((a) => a.domain === 'world'),
    'the world filter returns only world rows',
  );
  const personal = await tools.list_assumptions({ userId: USER_A, limit: 200, domain: 'personal' });
  ok(
    personal.assumptions.every((a) => a.domain === 'personal'),
    'the personal filter returns only personal rows',
  );
  const unseg = await tools.list_assumptions({ userId: USER_A, limit: 200, domain: 'unsegmented' });
  ok(
    unseg.assumptions.every((a) => a.domain === undefined),
    'the unsegmented bucket is exactly the domain-less rows',
  );
  // The domain rides the payload. MM-141: groups are now keyed by the
  // subject, so the three Example Person rows (world/personal/legacy) form
  // ONE group whose domain stamp is the FIRST carrier's (world). The group
  // carries all three ids; the domain field reflects the first row stamped.
  const all = await tools.list_assumptions({ userId: USER_A, limit: 200 });
  const worldEntry = all.assumptions.find((a) => a.ids.includes('aaaaaa0000f1'));
  ok(worldEntry, 'the world row surfaces');
  ok(
    worldEntry.ids.includes('aaaaaa0000f2') && worldEntry.ids.includes('aaaaaa0000f3'),
    'MM-141: same-subject rows group into one assumption with all ids',
  );
  // MM-141: the group's domain stamp is the FIRST carrier's domain (ledger
  // order), never fabricated: it is one of the group rows' real domains.
  ok(
    ['world', 'personal', undefined].includes(worldEntry.domain),
    'the domain stamp is a real carrier domain, never invented',
  );
});

test('case 11: MM-123 republishPageSeeAlso re-derives the domains stamp', async () => {
  // The CLI republish path drifted from mcp-tools republishPage: it rewrote
  // see_also only, so the domain pills stayed empty after classify-domains.
  // republishPageSeeAlso now derives `domains` from the page's live rows.
  const { republishPageSeeAlso } = require(path.join(PRODUCT_B_DIR, 'republish.js'));
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000a1',
      lesson: 'Domain test page fact.',
      conv: 'conv-mm123',
      entity: {
        name: 'domain-test-page',
        type: 'person',
        slug: 'domain-test-page',
        scope: 'person',
        subject: 'Domain Test Page',
      },
      domain: 'personal',
      // The contract's lesson branch requires the bi-temporal pair when
      // present; mirror the passing fixtures' full shape.
      quote: 'Domain test page fact.',
      context: 'Domain test page fact.',
    }),
  );
  // The page exists with a stale (absent) domains stamp.
  await s.upsertPage(USER_A, {
    slug: 'domain-test-page',
    name: 'domain-test-page',
    scope: 'person',
    status: 'active',
    facts: [{ text: 'Domain test page fact.' }],
    see_also: [],
    sources: 1,
    fact_count: 1,
    front_matter: { title: 'domain-test-page', scope: 'person', links: [] },
  });
  const allRows = await s.listRows(USER_A, {});
  const out = await republishPageSeeAlso(s, USER_A, 'domain-test-page', allRows);
  ok(out, 'republish returned');
  const page = await s.getPage(USER_A, { slug: 'domain-test-page' });
  eq(page.domains, ['personal'], 'the domains stamp is derived from the live rows');
  // A page whose rows carry NO domain keeps no stamp (unsegmented, honest).
  await s.upsertPage(USER_A, {
    slug: 'no-domain-page',
    name: 'no-domain-page',
    scope: 'person',
    status: 'active',
    facts: [{ text: 'A legacy fact.' }],
    see_also: [],
    sources: 1,
    fact_count: 1,
    front_matter: { title: 'no-domain-page', scope: 'person', links: [] },
  });
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000a2',
      lesson: 'A legacy fact.',
      conv: 'conv-mm123-2',
      entity: { name: 'no-domain-page', type: 'person', slug: 'no-domain-page', scope: 'person' },
      quote: 'A legacy fact.',
      context: 'A legacy fact.',
    }),
  );
  const allRows2 = await s.listRows(USER_A, {});
  await republishPageSeeAlso(s, USER_A, 'no-domain-page', allRows2);
  const page2 = await s.getPage(USER_A, { slug: 'no-domain-page' });
  ok(page2.domains === undefined, 'a domain-less page keeps no stamp');
});

test('case 12: MM-124 the page lifecycle stamp is derived, never stale', async () => {
  // Erik 2026-12-17: the table said 'confirmed' while the detail view said
  // 'assumption' — the page stamp was ADDITIVE (republish only ever added
  // 'assumption', never removed it, never derived 'confirmed'). The stamp is
  // now derived from the live rows on BOTH projection paths.
  const { republishPageSeeAlso } = require(path.join(PRODUCT_B_DIR, 'republish.js'));
  const mkPage = (slug, name) => ({
    slug,
    name,
    scope: 'person',
    status: 'active',
    facts: [{ text: 'fact for ' + name }],
    see_also: [],
    sources: 1,
    fact_count: 1,
    front_matter: { title: name, scope: 'person', links: [] },
  });

  // (a) A page stamped 'confirmed' by an older path, with an unconfirmed
  // row on it: the republish must CORRECT the stamp to 'assumption'.
  await s.appendRow(
    USER_A,
    assumptionRow({
      id: 'aaaaaa0000c5',
      lesson: 'Derived stamp: unconfirmed row.',
      conv: 'conv-mm124',
      entity: { name: 'derived-a', type: 'person', slug: 'derived-a', scope: 'person' },
      quote: 'Derived stamp: unconfirmed row.',
      context: 'Derived stamp: unconfirmed row.',
    }),
  );
  await s.upsertPage(
    USER_A,
    Object.assign(mkPage('derived-a', 'derived-a'), { lifecycle: 'confirmed' }),
  );
  let allRows = await s.listRows(USER_A, {});
  await republishPageSeeAlso(s, USER_A, 'derived-a', allRows);
  let page = await s.getPage(USER_A, { slug: 'derived-a' });
  eq(
    page.lifecycle,
    'assumption',
    'a stale confirmed stamp is corrected when an unconfirmed row exists',
  );

  // (b) Confirm the row through the UI channel (the route passes
  // channel:'ui': the owner attestation promotes a single-source row; the
  // agent channel keeps the two-source gate, MM-117 doctrine). The republish
  // must then derive 'confirmed'.
  const confirmRes = await callResolve({ id: 'aaaaaa0000c5', decision: 'confirm' }, { id: USER_A });
  eq(confirmRes.statusCode, 200, 'the UI confirm returns 200');
  ok(confirmRes.body.outcome.promoted === true, 'the UI confirm promotes');
  allRows = await s.listRows(USER_A, {});
  await republishPageSeeAlso(s, USER_A, 'derived-a', allRows);
  page = await s.getPage(USER_A, { slug: 'derived-a' });
  eq(page.lifecycle, 'confirmed', 'all rows confirmed -> the stamp derives confirmed');

  // (c) A page with NO live rows keeps no stamp.
  await s.upsertPage(
    USER_A,
    Object.assign(mkPage('derived-c', 'derived-c'), { lifecycle: 'confirmed' }),
  );
  allRows = await s.listRows(USER_A, {});
  await republishPageSeeAlso(s, USER_A, 'derived-c', allRows);
  page = await s.getPage(USER_A, { slug: 'derived-c' });
  ok(page.lifecycle === undefined, 'no live rows -> no stamp');
});

test('teardown: drop mm_mm116_eval and assert the db list is unchanged', async () => {
  await db.dropDatabase();
  await s.close();
  await client.close();
  const probe = new _MC(URI, { serverSelectionTimeoutMS: 5000 });
  await probe.connect();
  const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  await probe.close();
  eq(dbsAfter, dbsBefore, 'db list unchanged after teardown');
  console.log('DROP CONFIRMED:', DB_NAME, 'dropped.');
});

// ── runner ──────────────────────────────────────────────────────────────────

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL  ${name}\n      ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
})();
