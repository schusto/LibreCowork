#!/usr/bin/env node
'use strict';
// test-mm104-combined-transport.js — MM-104: the combined extraction+personal
// call (MM-103 design, ADR docs/design/mm-103-combined-call-adr.md).
//
// Covers, per the handover Step 1:
//   A. core tier: `combined` -> `combinedModel` in TIER_KEYS; an unconfigured
//      combinedModel degrades to a disabled verdict (never a guess).
//   B. route wiring: buildModelLayer wires combinedModel from memory.mm.tiers
//      with the same tierModel() default-to-extractionModel pattern as the
//      other tiers (MM-89 pattern, but unit-level via the exported builder —
//      no DB needed).
//   C. transport section parsing (D5): the new envelope
//      {"extraction": [...], "personal": [...]} parses with SECTION-LEVEL
//      TOLERANCE: one malformed section yields a per-section reason while the
//      other still parses. The OLD `proposals` envelope stays byte-identical
//      (MM-98 precedent: lesson OR statement, statement/subject additive).
//
// No network: fetch is injected. No database: the transport and the model
// layer are pure; buildModelLayer is unit-tested directly (MM-94 export).
// Synthetic data only (C8 gate): no personal content.
//
// Usage: node api/server/mm-memory/tests/test-mm104-combined-transport.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const modelMod = require(path.join(MM_DIR, 'core', 'model.js'));
const { createExtractionTransport } = require(path.join(PRODUCT_B_DIR, 'transport.js'));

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

// ── fake fetch (test-transport.js pattern) ──────────────────────────────────
function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}
function chatBody(content, usage) {
  return { choices: [{ message: { content } }], usage };
}
function transportReturning(content) {
  return createExtractionTransport({
    baseUrl: 'http://example.test/v1',
    model: 'test-model',
    fetchImpl: async () =>
      okResponse(chatBody(content, { prompt_tokens: 900, completion_tokens: 120 })),
  });
}

const LONG_INPUT = 'x'.repeat(200); // above the model layer's minShapedLength

// ══ A. core tier: combined -> combinedModel ═════════════════════════════════

test('A1: TIER_KEYS maps combined -> combinedModel; configured combined tier reaches the transport', async () => {
  ok(modelMod.TIER_KEYS, 'model.js must export TIER_KEYS (MM-104)');
  eq(modelMod.TIER_KEYS.combined, 'combinedModel', 'combined tier config key');

  const calls = [];
  const layer = modelMod.createModelLayer({
    tiers: { combinedModel: 'fake-combined' },
    transport: {
      calls,
      async call(req) {
        calls.push(req);
        return {
          verdict: { verdict: 'ok', sections: { extraction: { proposals: [] } } },
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    },
  });
  const r = await layer.call('combined', { input: LONG_INPUT });
  eq(calls.length, 1, 'transport called exactly once');
  eq(calls[0].tier, 'combined', 'request carries the tier');
  eq(calls[0].model, 'fake-combined', 'request carries the combined tier model id');
  eq(r.verdict.verdict, 'ok', 'transport verdict returned');
});

test('A2: unconfigured combinedModel degrades to a disabled verdict, never a guess', async () => {
  const calls = [];
  const layer = modelMod.createModelLayer({
    tiers: { extractionModel: 'fake-small' }, // combinedModel NOT configured
    transport: {
      async call(req) {
        calls.push(req);
        return { verdict: { verdict: 'ok', proposals: [] } };
      },
    },
  });
  const r = await layer.call('combined', { input: LONG_INPUT });
  eq(calls.length, 0, 'no transport call without a configured combined model id');
  eq(r.verdict.verdict, 'disabled', 'disabled verdict');
  eq(r.verdict.disabled, true, 'verdict marked disabled');
  ok(r.verdict.reason, 'reason present');
  eq(r.verdict.proposals, [], 'no proposals from a disabled verdict');
  eq(layer.meter.snapshot().disabledCalls, 1, 'meter counts the disabled call');
});

// ══ B. route wiring: buildModelLayer wires combinedModel ════════════════════

test('B1: buildModelLayer wires combinedModel from mm.tiers; unset defaults to extractionModel', async () => {
  // Recording transport stub: capture every { tier, model } the layer sends.
  // test-mm89 pattern: intercept _resolveFilename so bare ids like
  // '~/server/middleware' resolve to the stub instead of node_modules.
  const Module = require('module');
  const stubbedIds = new Map();
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (stubbedIds.has(request)) return request;
    return origResolve.call(this, request, ...rest);
  };
  function stubModule(id, exports) {
    stubbedIds.set(id, exports);
    const m = new Module();
    m.id = m.filename = id;
    m.loaded = true;
    m.exports = exports;
    require.cache[id] = m;
  }
  const transportCalls = [];
  stubModule(path.join(PRODUCT_B_DIR, 'transport.js'), {
    createExtractionTransport: () => ({
      async call(req) {
        transportCalls.push({ tier: req.tier, model: req.model });
        return { verdict: { verdict: 'ok', proposals: [] }, usage: {} };
      },
    }),
  });
  // The route requires express and the middleware module; stub both so the
  // route file loads without the app stack (test-mm89 pattern, unit scope).
  const fakeRouter = { get: () => {}, post: () => {} };
  stubModule('express', { Router: () => fakeRouter });
  stubModule('~/server/middleware', {
    requireJwtAuth: (q, s, n) => n(),
    configMiddleware: (q, s, n) => n(),
  });
  // MM-96: the route loads the capability system at require time; stub it so
  // the route file loads in this unit-scope test (the admin gate is not under
  // test here).
  stubModule('~/server/middleware/roles/capabilities', {
    hasCapability: async () => true,
  });
  stubModule('@librechat/data-schemas', {
    SystemCapabilities: { ACCESS_ADMIN: 'access:admin' },
  });
  // NOTE: the _resolveFilename override is intentionally NOT restored: the
  // route module is now cached and test-mm89 runs in its own process.
  // The canonical mirror has no routes file (it mirrors module + test files
  // only), so B1 skips there, exactly like test-mm89's SKIP. The route wiring
  // is still proven in the fork tree where routes/mm-memory.js exists.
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
    console.log('SKIP: routes/mm-memory.js not present in this tree (canonical mirror).');
    return;
  }
  const routeMod = require(ROUTE_FILE);
  ok(typeof routeMod.buildModelLayer === 'function', 'buildModelLayer is exported (MM-94)');

  const mm = {
    enabled: true,
    extractionBaseUrl: 'http://127.0.0.1:1', // never dialled: transport is stubbed
    extractionModel: 'synthetic-extraction-model',
    tiers: { combinedModel: 'synthetic-combined-model' },
  };
  const layer = routeMod.buildModelLayer(mm, { endpoints: {} });
  await layer.call('combined', { input: LONG_INPUT });
  await layer.call('extraction', { input: LONG_INPUT });
  const combined = transportCalls.find((c) => c.tier === 'combined');
  const extraction = transportCalls.find((c) => c.tier === 'extraction');
  ok(combined, `combined tier reached the transport: ${JSON.stringify(transportCalls)}`);
  eq(combined.model, 'synthetic-combined-model', 'configured combinedModel wins');
  ok(extraction, 'extraction tier reached the transport');
  eq(extraction.model, 'synthetic-extraction-model', 'extraction model unchanged');

  // tierModel() pattern: unset combinedModel defaults to extractionModel.
  transportCalls.length = 0;
  const layer2 = routeMod.buildModelLayer(
    {
      enabled: true,
      extractionBaseUrl: 'http://127.0.0.1:1',
      extractionModel: 'synthetic-extraction-model',
    },
    { endpoints: {} },
  );
  await layer2.call('combined', { input: LONG_INPUT });
  const combined2 = transportCalls.find((c) => c.tier === 'combined');
  ok(combined2, 'combined tier reached the transport with defaulted model');
  eq(
    combined2.model,
    'synthetic-extraction-model',
    'unset combinedModel defaults to extractionModel (tierModel pattern)',
  );
});

// ══ C. transport: new combined envelope with section-level tolerance ════════

test('C1: new envelope, both sections valid -> both parsed and normalized', async () => {
  const content = JSON.stringify({
    extraction: [
      {
        lesson: 'User prefers concise answers.',
        kind: 'preference',
        quote: 'please keep answers short',
        scope: 'collaboration',
      },
      { lesson: '', kind: 'fact' }, // malformed item: dropped, good ones kept
    ],
    personal: [
      {
        statement: 'The user wants the ledger verified before any export.',
        quote: 'i always want the ledger checked',
        subject: 'ledger workflow',
        scope: 'person',
      },
    ],
  });
  const res = await transportReturning(content).call({
    tier: 'combined',
    model: 'test-model',
    input: LONG_INPUT,
  });
  eq(res.verdict.verdict, 'ok', 'ok verdict');
  ok(res.verdict.sections, 'sections field present');
  eq(
    res.verdict.sections.extraction.proposals.length,
    1,
    'extraction: one good item, malformed dropped',
  );
  eq(res.verdict.sections.extraction.proposals[0].lesson, 'User prefers concise answers.');
  eq(res.verdict.sections.extraction.proposals[0].verification_status, 'unverified');
  eq(res.verdict.sections.extraction.proposals[0].kind, 'preference');
  ok(!res.verdict.sections.extraction.reason, 'extraction section has no reason');
  eq(res.verdict.sections.personal.proposals.length, 1, 'personal parsed');
  eq(
    res.verdict.sections.personal.proposals[0].lesson,
    'The user wants the ledger verified before any export.',
    'statement normalized into lesson',
  );
  eq(
    res.verdict.sections.personal.proposals[0].statement,
    'The user wants the ledger verified before any export.',
    'statement passed through additively',
  );
  eq(
    res.verdict.sections.personal.proposals[0].subject,
    'ledger workflow',
    'subject passed through additively',
  );
  ok(!res.verdict.sections.personal.reason, 'personal section has no reason');
  eq(res.usage, { input_tokens: 900, output_tokens: 120 }, 'usage passed for the meter');
});

test('C2: section-level tolerance — personal malformed, extraction survives; and the mirror', async () => {
  // personal not an array -> personal reason, extraction still parses
  const r1 = await transportReturning(
    JSON.stringify({
      extraction: [{ lesson: 'A synthetic extraction lesson that survives.' }],
      personal: 'not-an-array',
    }),
  ).call({ tier: 'combined', model: 'test-model', input: LONG_INPUT });
  eq(r1.verdict.verdict, 'ok', 'call is not wholly lost');
  eq(r1.verdict.sections.extraction.proposals.length, 1, 'extraction survives');
  eq(
    r1.verdict.sections.extraction.proposals[0].lesson,
    'A synthetic extraction lesson that survives.',
  );
  ok(!r1.verdict.sections.extraction.reason, 'good section carries no reason');
  eq(r1.verdict.sections.personal.proposals, [], 'bad section yields no proposals');
  ok(r1.verdict.sections.personal.reason, 'bad section carries a reason');

  // mirror: extraction malformed, personal survives
  const r2 = await transportReturning(
    JSON.stringify({
      extraction: 42,
      personal: [{ statement: 'A synthetic personal statement that survives.', subject: 'test' }],
    }),
  ).call({ tier: 'combined', model: 'test-model', input: LONG_INPUT });
  eq(r2.verdict.verdict, 'ok', 'call is not wholly lost (mirror)');
  eq(r2.verdict.sections.personal.proposals.length, 1, 'personal survives');
  eq(
    r2.verdict.sections.personal.proposals[0].lesson,
    'A synthetic personal statement that survives.',
  );
  ok(!r2.verdict.sections.personal.reason, 'good section carries no reason');
  eq(r2.verdict.sections.extraction.proposals, [], 'bad section yields no proposals');
  ok(r2.verdict.sections.extraction.reason, 'bad section carries a reason');

  // missing section -> that section carries a reason
  const r3 = await transportReturning(
    JSON.stringify({
      extraction: [{ lesson: 'Only the extraction section is present here.' }],
    }),
  ).call({ tier: 'combined', model: 'test-model', input: LONG_INPUT });
  eq(r3.verdict.sections.extraction.proposals.length, 1, 'present section parses');
  eq(r3.verdict.sections.personal.proposals, [], 'missing section yields no proposals');
  ok(r3.verdict.sections.personal.reason, 'missing section carries a reason');

  // ALL items in a section malformed -> that section gets a reason
  const r4 = await transportReturning(
    JSON.stringify({
      extraction: [{ lesson: '' }, { kind: 'fact' }, null],
      personal: [{ statement: 'Still a good personal item.' }],
    }),
  ).call({ tier: 'combined', model: 'test-model', input: LONG_INPUT });
  eq(r4.verdict.sections.extraction.proposals, [], 'all-malformed section yields no proposals');
  ok(r4.verdict.sections.extraction.reason, 'all-malformed section carries a reason');
  eq(r4.verdict.sections.personal.proposals.length, 1, 'other section unaffected');
});

test('C3: old proposals envelope -> byte-identical to pre-change behavior', async () => {
  // Same fixture as test-transport.js 'verdict parsing': identical expected
  // values prove the old path is untouched by the new code path.
  const res = await transportReturning(
    '{"proposals":[{"lesson":"User prefers concise answers.","kind":"preference","quote":"please keep answers short","scope":"collaboration"},{"lesson":"","kind":"fact"}]}',
  ).call({ tier: 'extraction', model: 'test-model', input: LONG_INPUT });
  eq(res.verdict.verdict, 'ok');
  eq(res.verdict.proposals.length, 1, 'empty lesson filtered');
  eq(res.verdict.proposals[0].lesson, 'User prefers concise answers.');
  eq(res.verdict.proposals[0].verification_status, 'unverified');
  eq(res.verdict.proposals[0].kind, 'preference');
  eq(res.verdict.proposals[0].quote, 'please keep answers short');
  eq(res.verdict.proposals[0].scope, 'collaboration');
  ok(!('sections' in res.verdict), 'old path carries no sections field (byte-identical contract)');
  eq(res.usage, { input_tokens: 900, output_tokens: 120 }, 'meter-shaped usage');
});

test('C4: additive normalization — statement/subject pass through, lesson normalizes', async () => {
  const content = JSON.stringify({
    extraction: [{ lesson: 'Extraction item with a lesson field.' }],
    personal: [
      { statement: 'Personal item stated as statement.', subject: 'subject-x', scope: 'person' },
      { lesson: 'Personal item that also carries a lesson.' },
    ],
  });
  const res = await transportReturning(content).call({
    tier: 'combined',
    model: 'test-model',
    input: LONG_INPUT,
  });
  const ex = res.verdict.sections.extraction.proposals;
  eq(ex[0].lesson, 'Extraction item with a lesson field.');
  ok(!('statement' in ex[0]) && !('subject' in ex[0]), 'no additive fields invented');
  const pe = res.verdict.sections.personal.proposals;
  eq(pe[0].lesson, 'Personal item stated as statement.', 'statement -> lesson');
  eq(pe[0].statement, 'Personal item stated as statement.');
  eq(pe[0].subject, 'subject-x');
  eq(pe[0].scope, 'person');
  eq(pe[1].lesson, 'Personal item that also carries a lesson.');
  ok(!('statement' in pe[1]), 'statement not invented when absent');
});

test('C5: neither proposals nor extraction/personal -> unchanged disabled path', async () => {
  const r1 = await transportReturning('I think the user seems nice! Not JSON at all.').call({
    tier: 'combined',
    model: 'test-model',
    input: LONG_INPUT,
  });
  eq(r1.verdict.verdict, 'disabled');
  eq(r1.verdict.disabled, true);
  ok(r1.verdict.reason, 'reason present');
  eq(r1.verdict.proposals, []);

  const r2 = await transportReturning('{"something":"else"}').call({
    tier: 'combined',
    model: 'test-model',
    input: LONG_INPUT,
  });
  eq(r2.verdict.verdict, 'disabled', 'parsed JSON with no known keys -> disabled, unchanged');
  ok(r2.verdict.reason);
});

// ── runner ───────────────────────────────────────────────────────────────────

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
