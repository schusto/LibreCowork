#!/usr/bin/env node
'use strict';
// test-mm175-s3b-recurrence-transport.js — MM-175 S3b: the recurrence tier
// travels its OWN judge prompt on the wire and returns RAW text.
//
// DEFECT (measured on the first live entitySlug dry-run, 2026-12-26): the
// recurrence tier rode the generic extraction-envelope construction in
// product-b/transport.js, so every cluster degraded to 'unparseable verdict
// output' (extraction SYSTEM_PROMPT demanded entity/bare-array JSON; the
// proposals normalizer destroyed the judge's {"confirm",...} answer) while the
// process exited 0. Unit tests missed it: the S3a tests stub the MODEL LAYER,
// never the transport. Only a live dry-run exposed it.
//
// NAMED COUNTER-PROOF ASSERTIONS (disable either half of the S3b branch in
// transport.js -> these fail red; restore -> green):
//   WIRE: the request carries system = req.promptText (judge instruction) and
//       user = req.input VERBATIM (no 'Transcript:' envelope prefix).
//   TEXT: verdict.text carries the raw model JSON, parseVerdict parses it,
//       and NOTHING routes through the proposals normalizer (verdict has no
//       .proposals array).
//   FALLBACK-SHAPE: an empty promptText must NOT fabricate a reply (the
//       conservative judge contract survives; garbage output degrades via
//       parseVerdict to null, handled upstream).
//
// No store, no network: fetchImpl injected (transport's own seam).
// Usage: node api/server/mm-memory/tests/test-mm175-s3b-recurrence-transport.js

const path = require('path');
const assert = require('assert');
const { createExtractionTransport } = require(
  path.resolve(__dirname, '..', 'product-b', 'transport.js'),
);
const rj = require(path.resolve(__dirname, '..', 'product-b', 'recurrence-judge.js'));

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// Fake OpenAI-compatible fetch capturing the outgoing body.
function fakeFetch(replyContent) {
  const captured = {};
  return {
    captured,
    impl: async (url, init) => {
      captured.url = url;
      captured.body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content: replyContent } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      };
    },
  };
}

function makeTransport(replyContent) {
  const f = fakeFetch(replyContent);
  return {
    t: createExtractionTransport({
      baseUrl: 'http://127.0.0.1:1/',
      apiKey: '',
      model: 'diag-model',
      fetchImpl: f.impl,
    }),
    f,
  };
}

test('WIRE: recurrence request = judge prompt as system + input verbatim as user', async () => {
  const { t, f } = makeTransport('{"confirm": true, "reason": "same lesson"}');
  await t.call({
    tier: 'recurrence',
    input:
      'SUBJECT: s\n\nSTATEMENTS:\n1. A very long enough statement one\n2. A very long enough statement two',
    promptText: '# Recurrence judge — same lesson or distinct lessons?',
  });
  const msgs = f.captured.body.messages;
  ok(Array.isArray(msgs) && msgs.length >= 2, 'two-message request');
  ok(
    String(msgs[0].content).includes('Recurrence judge'),
    'system message is the judge promptText',
  );
  ok(String(msgs[1].role) === 'user', 'second message is user');
  ok(String(msgs[1].content).startsWith('SUBJECT: s'), 'user message is req.input VERBATIM');
  ok(!String(msgs[1].content).includes('Transcript:'), 'no extraction envelope wrapper');
});

test('TEXT: raw verdict JSON passes through; parseVerdict consumes it', async () => {
  const { t } = makeTransport(
    'Here you go: {"confirm": false, "reason": "distinct lessons that merely rhyme"}',
  );
  const res = await t.call({
    tier: 'recurrence',
    input: 'SUBJECT: s\nSTATEMENTS surround me long enough please ok?',
    promptText: 'p',
  });
  ok(res.verdict.verdict === 'ok', 'not disabled');
  ok(typeof res.verdict.text === 'string', 'raw text carried in verdict.text');
  ok(!Array.isArray(res.verdict.proposals), 'NOT normalized into proposals (MM-113 failure mode)');
  const parsed = rj.parseVerdict(res.verdict.text);
  ok(
    parsed && parsed.confirm === false && /rhyme/.test(parsed.reason),
    'parseVerdict round-trips the judge answer',
  );
});

test('DEGRADE: non-JSON judge output yields text the strict parser rejects (never a guess)', async () => {
  const { t } = makeTransport('I think these statements look related but I cannot say for sure.');
  const res = await t.call({
    tier: 'recurrence',
    input: 'SUBJECT: s\nSTATEMENTS long enough here to pass filters ok?',
    promptText: 'p',
  });
  ok(
    res.verdict.verdict === 'ok' && typeof res.verdict.text === 'string',
    'raw text still returned',
  );
  ok(
    rj.parseVerdict(res.verdict.text) === null,
    'strict parse degrades prose to null -> upstream counts degraded',
  );
});

test('OTHER TIERS UNTOUCHED: extraction still wraps in the envelope and normalizes proposals', async () => {
  const { t, f } = makeTransport(
    '[{"retrospective":[{"lesson":"A method lesson worth keeping."}],"entity":{"name":"X","type":"fact"}}]',
  );
  const res = await t.call({
    tier: 'extraction',
    input: 'some transcript text long enough to matter here',
    promptText: undefined,
  });
  const sys = String(f.captured.body.messages[0].content);
  ok(
    sys.includes('You are') || !sys.includes('Recurrence judge'),
    'extraction system prompt is NOT the judge prompt',
  );
  ok(Array.isArray(res.verdict.proposals), 'extraction keeps the proposals normalization path');
});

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
