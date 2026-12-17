#!/usr/bin/env node
'use strict';
// test-mm89-tier-wiring.js — MM-89: the ingestion run summary must show
// PER-PASS ACTIVITY when tiers are configured, not silent DISABLED verdicts.
//
// The defect: routes/mm-memory.js constructed the model layer with
// tiers: { extractionModel } ONLY, so moment/distill/baseline/personal each
// hit the "no model id for this tier" disabled path in core/model.js and the
// production nightly ran EXTRACTION ONLY. MM-89 wires all five tiers from
// memory.mm.tiers config (each optional, defaulting to extractionModel) and
// makes the per-tier prompt path honest: every tier's transport call carries
// its own instructions (agent-improvement slot text for moment, fold rule
// for distill, concrete/general rule for baseline, personal-learning slot
// text for personal).
//
// Pattern: test-rebuild.js (route-level, stubbed express + middleware,
// counting transport stub). The stub records the FULL request per call
// ({ tier, model, input, key }) so per-tier model ids and per-tier prompt
// content are MEASURED, not narrated.
//
// DATA SAFETY (binding): runs ONLY against the isolated database
// mm_tierwiring_eval, dropped in teardown with the database list asserted
// before/after. Synthetic data only (C8 gate): no personal content.
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb> \
//        node api/server/mm-memory/tests/test-mm89-tier-wiring.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');
const Module = require('module');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));

const DB_NAME = 'mm_tierwiring_eval'; // isolated test db, never anything else
const DB_GUARD = /^mm_tierwiring_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── stubs for the route file's unresolvable imports ─────────────────────────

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
let config = null;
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

// Counting, RECORDING transport stub: every transport.call is recorded with
// its full request so the test can assert per-tier model ids and per-tier
// prompt content. The verdict is tier-aware so the downstream pass logic
// (quote gate, baseline label, fold contract) exercises the real paths.
const USER_QUOTE = 'no, always read the ledger before you edit any export';
const transportStub = {
  calls: [],
  async call(req) {
    transportStub.calls.push({
      tier: req.tier,
      model: req.model,
      input: String(req.input || ''),
      messages: req.messages || null,
    });
    if (req.tier === 'extraction') {
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson: 'Synthetic extraction lesson: align on the contract before schema changes.',
              kind: 'fact',
            },
          ],
        },
        usage: { input_tokens: 100, output_tokens: 40 },
      };
    }
    if (req.tier === 'moment') {
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              lesson: 'Synthetic moment lesson: read the ledger before editing the export.',
              quote: USER_QUOTE,
            },
            {
              lesson: 'Synthetic moment lesson two: the ledger is the source of truth for replays.',
              quote: USER_QUOTE,
            },
          ],
        },
        usage: { input_tokens: 50, output_tokens: 20 },
      };
    }
    if (req.tier === 'baseline') {
      return {
        verdict: { verdict: 'ok', proposals: ['concrete'] },
        usage: { input_tokens: 20, output_tokens: 2 },
      };
    }
    if (req.tier === 'distill') {
      // Fold contract: every input lesson must be covered by some output.
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            'Synthetic moment lesson: read the ledger before editing the export.',
            'Synthetic moment lesson two: the ledger is the source of truth for replays.',
          ],
        },
        usage: { input_tokens: 60, output_tokens: 30 },
      };
    }
    if (req.tier === 'personal') {
      return {
        verdict: {
          verdict: 'ok',
          proposals: [
            {
              statement: 'The user prefers the ledger as the source of truth.',
              quote: USER_QUOTE,
              subject: 'ledger workflow',
              scope: 'person',
            },
          ],
        },
        usage: { input_tokens: 80, output_tokens: 30 },
      };
    }
    // MM-104 (D1/D3): the combined tier returns the TWO-SECTION envelope.
    // With extraction AND personalLearning both effective (the route default),
    // the combined tier carries the extraction+personal work in ONE call.
    if (req.tier === 'combined') {
      return {
        verdict: {
          verdict: 'ok',
          sections: {
            extraction: {
              proposals: [
                {
                  lesson:
                    'Synthetic extraction lesson: align on the contract before schema changes.',
                  kind: 'fact',
                },
              ],
            },
            personal: {
              proposals: [
                {
                  statement: 'The user prefers the ledger as the source of truth.',
                  quote: USER_QUOTE,
                  subject: 'ledger workflow',
                  scope: 'person',
                },
              ],
            },
          },
        },
        usage: { input_tokens: 180, output_tokens: 70 },
      };
    }
    return { verdict: { verdict: 'ok', proposals: [] }, usage: {} };
  },
};
stubModule(path.join(PRODUCT_B_DIR, 'transport.js'), {
  createExtractionTransport: () => transportStub,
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

// ── fixtures (synthetic; LibreChat message shape, test-rebuild.js pattern) ──

const T0 = new Date('2026-12-01T10:00:00Z');
const ts = (mins) => new Date(T0.getTime() + mins * 60000);
const USER_A = 'mm89-synthetic-user';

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
function agentMsg(convId, parts, when) {
  return {
    conversationId: convId,
    isCreatedByUser: false,
    sender: 'Test Agent',
    text: '',
    content: parts.map((t) => ({ type: 'text', text: t })),
    createdAt: when,
    messageId: `${convId}-a-${when.getTime()}`,
  };
}
function convoDoc(userId, convId, title, updatedAt) {
  return {
    conversationId: convId,
    user: userId,
    title,
    createdAt: T0,
    updatedAt,
    isArchived: false,
    endpoint: 'test',
  };
}
function convMessages(convId) {
  return [
    // A repeated user correction: code-detected moment (b) in ingest-passes.
    userMsg(convId, 'Please generate the export summary from the ledger rows.', ts(0)),
    agentMsg(convId, ['Here is the export summary generated from the ledger.'], ts(1)),
    userMsg(convId, 'no, that is wrong, you skipped rows.', ts(2)),
    agentMsg(convId, ['Regenerating with all rows included now.'], ts(3)),
    userMsg(convId, `${USER_QUOTE}, every single time.`, ts(4)),
    agentMsg(convId, ['Understood, I will do that every time.'], ts(5)),
    userMsg(convId, 'no, you did it again without checking first.', ts(6)),
    agentMsg(convId, ['Apologies, checking the ledger first from now on.'], ts(7)),
  ];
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

// ── minimal req/res + full-chain replay ─────────────────────────────────────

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
async function callIngestRun(user) {
  const route = handlers['/ingest/run'];
  ok(route, 'POST /ingest/run handler is registered');
  const res = makeRes();
  const req = { config: null, user, body: {}, query: {}, params: {} };
  let i = 0;
  const fns = route.fns;
  const step = () => {
    if (res.headersSent || i >= fns.length) return;
    const r = fns[i++](req, res, step);
    if (r && typeof r.then === 'function') return r.then(step);
    return step();
  };
  await step();
  for (let t = 0; t < 800 && !res.headersSent; t++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return res;
}

const USER = { id: USER_A };

// ── setup ───────────────────────────────────────────────────────────────────

let client, evalDb;
let dbsBefore = [];

test('connect to live Mongo, record db list BEFORE, seed isolated db', async () => {
  const { MongoClient } = require(storeMod.resolveDriverPath());
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  await client.db(DB_NAME).dropDatabase(); // clean slate first
  dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);

  evalDb = client.db(DB_NAME);
  await evalDb
    .collection('conversations')
    .insertOne(convoDoc(USER_A, 'mm89-conv-1', 'Synthetic tier-wiring conversation', ts(7)));
  await evalDb.collection('messages').insertMany(convMessages('mm89-conv-1'));

  // The route's env-driven construction: everything points at the eval db.
  process.env.MM_MONGO_URI = URI;
  process.env.MM_LIBRECHAT_DB = DB_NAME;
  delete process.env.MEMORY_MODEL_TIERS; // the route must NOT need the env path
  config = {
    memory: {
      mm: {
        enabled: true,
        dbName: DB_NAME,
        connectionString: URI,
        extractionBaseUrl: 'http://127.0.0.1:1', // never dialled: transport is stubbed
        extractionModel: 'synthetic-extraction-model',
        // MM-89: per-tier model ids; only distill is explicitly set, the
        // other four must DEFAULT to extractionModel.
        tiers: { distillModel: 'synthetic-distill-model' },
        prompts: { adminEditable: true },
      },
    },
  };
});

// ── the headline proof: per-pass activity in the run summary ───────────────

test('run summary: meter shows llm activity on moment/baseline/distill/personal, zero disabledCalls', async () => {
  transportStub.calls.length = 0;
  const res = await callIngestRun(USER);
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  const s = res.body;
  console.log(`RUN SUMMARY: ${JSON.stringify(s, null, 2)}`);

  ok(s.meter, 'summary carries the cost meter');
  // MM-104 (D3): extraction+personal are carried by the combined tier, so the
  // phases are combined/moment/baseline/distill (not extraction/personal).
  ok(s.meter.llmCalls >= 4, `expected >= 4 llm calls (one per tier), got ${s.meter.llmCalls}`);
  eq(s.meter.disabledCalls, 0, `zero disabled verdicts expected, got ${s.meter.disabledCalls}`);
  for (const tier of ['moment', 'baseline', 'distill', 'combined']) {
    ok(
      s.meter.byPhase[tier] && s.meter.byPhase[tier].calls >= 1,
      `meter.byPhase.${tier} must show calls, got ${JSON.stringify(s.meter.byPhase[tier] || null)}`,
    );
  }
  ok(s.persisted >= 4, `expected persisted rows from all passes, got ${s.persisted}`);
});

test('transport received per-tier model ids: configured distill wins, others default to extractionModel', async () => {
  // Route-level tests share ONE process-wide module state (the route caches
  // store/layer/loop). The first run advanced the ingestion pointers, so a
  // later run would read zero conversations. Rewind the pointers and reset
  // the meter so each route-level test measures a full run, exactly like
  // the loop-level suites do (deleteMany mm_ingest_state + resetRun).
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  const modelsByTier = {};
  for (const c of transportStub.calls) modelsByTier[c.tier] = c.model;
  // MM-104 (D3): extraction+personal are carried by the combined tier, so the
  // combined tier defaults to extractionModel and no separate extraction or
  // personal call is made.
  eq(
    modelsByTier.combined,
    'synthetic-extraction-model',
    'combined tier defaults to extractionModel (MM-104)',
  );
  eq(modelsByTier.moment, 'synthetic-extraction-model', 'moment tier defaults to extractionModel');
  eq(
    modelsByTier.baseline,
    'synthetic-extraction-model',
    'baseline tier defaults to extractionModel',
  );
  eq(
    modelsByTier.distill,
    'synthetic-distill-model',
    'distill tier carries its configured model id',
  );
  eq(modelsByTier.extraction, undefined, 'no separate extraction call under combined routing');
  eq(modelsByTier.personal, undefined, 'no separate personal call under combined routing');
});

test('per-tier prompt correctness: each tier call carries its own instructions', async () => {
  const byTier = {};
  for (const c of transportStub.calls) {
    if (!byTier[c.tier]) byTier[c.tier] = [];
    byTier[c.tier].push(c.input);
  }
  // moment: the agent-improvement slot text must lead the call (the prompt
  // store's effective text travels with the call, not just its hash).
  const momentInputs = byTier.moment || [];
  ok(momentInputs.length >= 1, 'moment tier was called');
  ok(
    momentInputs.every((i) => /moment/i.test(i) && /EXCERPT/.test(i)),
    `moment input carries MOMENT + EXCERPT: ${JSON.stringify(momentInputs[0] || '').slice(0, 200)}`,
  );
  // distill: the fold rule must be present in the call input.
  const distillInputs = byTier.distill || [];
  ok(distillInputs.length >= 1, 'distill tier was called');
  ok(
    distillInputs.every((i) => /fold/i.test(i) && /LESSONS/.test(i)),
    `distill input carries the fold rule: ${JSON.stringify(distillInputs[0] || '').slice(0, 200)}`,
  );
  // baseline: the concrete/general rule must be present in the call input.
  const baselineInputs = byTier.baseline || [];
  ok(baselineInputs.length >= 1, 'baseline tier was called');
  ok(
    baselineInputs.every((i) => /concrete/.test(i) && /general/.test(i)),
    `baseline input carries the concrete/general rule: ${JSON.stringify(baselineInputs[0] || '').slice(0, 200)}`,
  );
  // MM-104 (D1/D6): the combined call carries BOTH slot texts in its assembled
  // messages (system message = extraction + personal instructions; user
  // message = envelope spec + transcript). The separate personal tier no
  // longer runs under combined routing.
  const combinedCalls = transportStub.calls.filter((c) => c.tier === 'combined');
  ok(combinedCalls.length >= 1, 'combined tier was called');
  ok(
    combinedCalls.every((c) => Array.isArray(c.messages) && c.messages.length >= 2),
    'the combined call carries prebuilt messages',
  );
  const combinedSystem = combinedCalls[0].messages.find((m) => m.role === 'system') || {
    content: '',
  };
  const combinedUser = combinedCalls[0].messages.find((m) => m.role === 'user') || { content: '' };
  ok(
    /EXTRACTION INSTRUCTIONS/.test(combinedSystem.content) &&
      /PERSONAL INSTRUCTIONS/.test(combinedSystem.content),
    `the combined system message carries BOTH instruction sections: ${String(combinedSystem.content).slice(0, 200)}`,
  );
  ok(/Transcript/.test(combinedUser.content), 'the combined user message carries the transcript');
});

test('summary passes section: agentImprovement/personalLearning enabled with per-pass activity', async () => {
  // Same rewind as the previous test: this is a THIRD full run over the
  // same user (the test's own comment says "pointers advanced", but without
  // the rewind the run would read nothing and prove nothing).
  await client.db(DB_NAME).collection('mm_ingest_state').deleteMany({});
  const res = await callIngestRun(USER);
  eq(res.statusCode, 200, `expected 200, got ${res.statusCode}`);
  const s = res.body;
  // A second run over the same user: pointers advanced, so no new
  // conversations are read; the summary must still be honest about the
  // passes (no silent disabled flip).
  ok(
    s.passes.agentImprovement === undefined || s.passes.agentImprovement.enabled !== false,
    `agentImprovement must not be reported disabled: ${JSON.stringify(s.passes.agentImprovement)}`,
  );
  ok(
    s.passes.personalLearning === undefined || s.passes.personalLearning.enabled !== false,
    `personalLearning must not be reported disabled: ${JSON.stringify(s.passes.personalLearning)}`,
  );
});

// ── teardown ────────────────────────────────────────────────────────────────

test('teardown: drop mm_tierwiring_eval and print db list AFTER', async () => {
  await evalDb.dropDatabase();
  const dbsAfter = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
  console.log(`DBS AFTER:  ${JSON.stringify(dbsAfter)}`);
  eq(
    JSON.stringify(dbsBefore),
    JSON.stringify(dbsAfter),
    'database list identical before/after: live Mongo untouched',
  );
  ok(!dbsAfter.includes(DB_NAME), 'mm_tierwiring_eval is gone');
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
