#!/usr/bin/env node
'use strict';
// test-transport.js — acceptance tests for product-b/transport.js
// (handover 2026-12, Part A: the extraction transport).
//
// Spec sources: core/model.js §143ff call contract
// ({ tier, model, input, key } -> { verdict, usage }), the handover's Part A
// requirements (request shape, verdict parsing, degrade-on-garbage, usage
// passthrough for the cost meter).
//
// No network: fetch is injected. Synthetic data only.
// Usage: node api/server/mm-memory/product-b/tests/test-transport.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const { createExtractionTransport } = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const { SYSTEM_PROMPT, _buildMessages } = require(path.join(PRODUCT_B_DIR, 'extraction-prompt.js'));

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

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}
function chatBody(content, usage) {
  return { choices: [{ message: { content } }], usage };
}

(async () => {
  await test('request shape: system prompt + user transcript + model id, POST to /chat/completions', async () => {
    let captured = null;
    const transport = createExtractionTransport({
      baseUrl: 'http://example.test/v1/',
      apiKey: 'test-key',
      model: 'test-model',
      fetchImpl: async (url, opts) => {
        captured = { url, opts };
        return okResponse(
          chatBody('{"proposals":[]}', { prompt_tokens: 10, completion_tokens: 2 }),
        );
      },
    });
    const res = await transport.call({
      tier: 'extraction',
      model: 'test-model',
      input: 'hello transcript',
    });
    assert.strictEqual(
      captured.url,
      'http://example.test/v1/chat/completions',
      'trailing slash normalized',
    );
    assert.strictEqual(captured.opts.method, 'POST');
    assert.strictEqual(captured.opts.headers.authorization, 'Bearer test-key');
    const body = JSON.parse(captured.opts.body);
    assert.strictEqual(body.model, 'test-model');
    assert.strictEqual(body.messages[0].role, 'system');
    assert.ok(body.messages[0].content === SYSTEM_PROMPT, 'system prompt sent verbatim');
    assert.strictEqual(body.messages[1].role, 'user');
    assert.ok(body.messages[1].content.includes('hello transcript'), 'transcript in user message');
    assert.strictEqual(res.verdict.verdict, 'ok');
    assert.deepStrictEqual(res.verdict.proposals, []);
  });

  await test('system prompt encodes the hard rules (verbatim quote, no speculation, empty ok)', () => {
    assert.ok(/verbatim/i.test(SYSTEM_PROMPT), 'verbatim quote rule present');
    assert.ok(/speculat/i.test(SYSTEM_PROMPT), 'no-speculation rule present');
    assert.ok(/empty list|empty/i.test(SYSTEM_PROMPT), 'empty-result-is-correct rule present');
    assert.ok(!/erik|johanna|bureå|schumann/i.test(SYSTEM_PROMPT), 'C8: no personal content');
  });

  await test('verdict parsing: proposals mapped, usage passed for the meter', async () => {
    const transport = createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      model: 'test-model',
      fetchImpl: async () =>
        okResponse(
          chatBody(
            '{"proposals":[{"lesson":"User prefers concise answers.","kind":"preference","quote":"please keep answers short","scope":"collaboration"},{"lesson":"","kind":"fact"}]}',
            { prompt_tokens: 120, completion_tokens: 30 },
          ),
        ),
    });
    const res = await transport.call({
      tier: 'extraction',
      model: 'test-model',
      input: 'x'.repeat(100),
    });
    assert.strictEqual(res.verdict.verdict, 'ok');
    assert.strictEqual(res.verdict.proposals.length, 1, 'empty lesson filtered');
    assert.strictEqual(res.verdict.proposals[0].lesson, 'User prefers concise answers.');
    assert.strictEqual(res.verdict.proposals[0].verification_status, 'unverified');
    assert.strictEqual(res.verdict.proposals[0].kind, 'preference');
    assert.deepStrictEqual(
      res.usage,
      { input_tokens: 120, output_tokens: 30 },
      'meter-shaped usage',
    );
  });

  await test('degrade on garbage: unparseable output -> disabled verdict with reason', async () => {
    const transport = createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      model: 'test-model',
      fetchImpl: async () =>
        okResponse(chatBody('I think the user seems nice! Not JSON at all.', undefined)),
    });
    const res = await transport.call({
      tier: 'extraction',
      model: 'test-model',
      input: 'x'.repeat(100),
    });
    assert.strictEqual(res.verdict.verdict, 'disabled');
    assert.strictEqual(res.verdict.disabled, true);
    assert.ok(res.verdict.reason, 'reason code present');
    assert.deepStrictEqual(res.verdict.proposals, []);
  });

  await test('degrade on HTTP error and on fetch rejection', async () => {
    const t1 = createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      model: 'm',
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    const r1 = await t1.call({ tier: 'extraction', model: 'm', input: 'x'.repeat(50) });
    assert.strictEqual(r1.verdict.verdict, 'disabled');
    assert.ok(r1.verdict.reason.includes('503'));

    const t2 = createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      model: 'm',
      fetchImpl: async () => {
        throw new Error('socket hang up');
      },
    });
    const r2 = await t2.call({ tier: 'extraction', model: 'm', input: 'x'.repeat(50) });
    assert.strictEqual(r2.verdict.verdict, 'disabled');
    assert.ok(r2.verdict.reason.includes('socket hang up'));
  });

  await test('no model id for the tier: disabled, no fetch attempted', async () => {
    let fetched = false;
    const _transport = createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      model: 'default-model',
      fetchImpl: async () => {
        fetched = true;
        return okResponse(chatBody('{}'));
      },
    });
    // per-call model absent AND no default model on the transport
    const t2 = createExtractionTransport({
      baseUrl: 'http://example.test/v1',
      fetchImpl: async () => {
        fetched = true;
        return okResponse(chatBody('{}'));
      },
    });
    const res = await t2.call({ tier: 'extraction', input: 'x'.repeat(50) });
    assert.strictEqual(res.verdict.verdict, 'disabled');
    assert.strictEqual(fetched, false);
  });

  console.log(`\n${passed + failed} tests: ${passed} ok, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})();
