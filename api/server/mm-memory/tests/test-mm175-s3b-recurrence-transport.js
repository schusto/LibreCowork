#!/usr/bin/env node
'use strict';
// test-mm175-s3b-recurrence-transport.js — MM-175 S3b: the recurrence judge's
// OWN prompt reaches the wire, and the judge answer survives the return trip.
//
// DEFECT CHAIN (measured across two live entitySlug dry-runs, 2026-12-26):
//   1) transport wrapped every non-personal/link/topic tier in the extraction
//      envelope and normalized answers through the proposals parser -> the
//      judge's {"confirm",...} answer was destroyed ('unparseable verdict
//      output'). The exact MM-113 failure mode recurring for a second tier.
//   2) core/model.js hashes req.promptText for the memo key but does NOT
//      forward it to the transport, so even a promptText-based branch would
//      silently run the fallback prompt (the model answered in link-judge
//      follow/why vocabulary on the second dry-run). The fix therefore rides
//      the established MM-104 PREBUILT-MESSAGES seam: recurrence-judge.js
//      constructs {system: judgePrompt instruction, user: statements verbatim}.
// Unit suites missed both because S3a tests stub the MODEL LAYER; only live
// end-to-end runs exposed them. Both halves are pinned here WITHOUT network.
//
// NAMED COUNTER-PROOF ASSERTIONS (disable the corresponding mechanism -> the
// named assertion fails red; restore -> green):
//   JUDGE-PREBUILDS-MESSAGES  (disable messages[] in recurrence-judge
//       judgeClusters -> fails: no messages reach the layer)
//   WIRE-PREBUILT-PASSTHROUGH (break the prebuilt branch in transport ->
//       fails: system message is not the judge instruction / envelope creeps in)
//   TEXT-RAW-PASSTHROUGH      (remove recurrence from the raw-text return ->
//       fails: verdict.text missing, proposals normalizer ate the answer)
//   EXTRACTION-TIER-UNTOUCHED (regression guard, must stay green either way)
//
// Usage: node api/server/mm-memory/tests/test-mm175-s3b-recurrence-transport.js

const path = require('path');
const { createExtractionTransport } = require(
  path.resolve(__dirname, '..', 'product-b', 'transport.js'),
);
const { createModelLayer } = require(path.resolve(__dirname, '..', 'core', 'model.js'));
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

const CLUSTER_ROWS = [
  {
    id: 'ab175a0000000001',
    conv: 'c1',
    lesson: 'Always run the full test suite before declaring a refactor finished.',
    userId: 'u175',
    entity: { slug: 's', name: 'n' },
  },
  {
    id: 'ab175a0000000002',
    conv: 'c2',
    lesson: 'Before declaring a refactor finished, run the complete test suite once more.',
    userId: 'u175',
    entity: { slug: 's', name: 'n' },
  },
];

test('JUDGE-PREBUILDS-MESSAGES: judgeClusters sends its own system+user pair through the MM-104 seam', async () => {
  let seen = null;
  const layer = {
    zeroLLM: false,
    async call(tier, req) {
      seen = { tier, req };
      return {
        verdict: { verdict: 'ok', text: '{"confirm": true, "reason": "same lesson"}' },
        cached: false,
      };
    },
  };
  const groups = rj.planClusters(CLUSTER_ROWS, { grouping: 'entitySlug' });
  await rj.judgeClusters({ modelLayer: layer, groups });
  ok(seen && seen.tier === 'recurrence', 'recurrence tier called');
  ok(
    Array.isArray(seen.req.messages) && seen.req.messages.length === 2,
    'prebuilt 2-message request present',
  );
  ok(
    String(seen.req.messages[0].content).includes('Recurrence judge'),
    'system message is the judge instruction',
  );
  ok(
    String(seen.req.messages[0].content).includes('"confirm"'),
    'system message states the judge output contract',
  );
  ok(
    String(seen.req.messages[1].content).startsWith('SUBJECT:'),
    'user message is the side-by-side statements VERBATIM',
  );
  ok(
    !String(seen.req.messages[1].content).includes('Transcript:'),
    'no extraction-envelope wrapper anywhere',
  );
});

test('WIRE-PREBUILT-PASSTHROUGH + TEXT-RAW-PASSTHROUGH: transport sends prebuilt messages verbatim and returns RAW text for the recurrence tier', async () => {
  const f = fakeFetch('answer: {"confirm": false, "reason": "distinct lessons that merely rhyme"}');
  const t = createExtractionTransport({
    baseUrl: 'http://127.0.0.1:1/',
    apiKey: '',
    model: 'm',
    fetchImpl: f.impl,
  });
  const res = await t.call({
    tier: 'recurrence',
    input: 'irrelevant when prebuilt',
    messages: [
      { role: 'system', content: '# Recurrence judge — same lesson or distinct lessons?' },
      {
        role: 'user',
        content:
          'SUBJECT: s\nSTATEMENTS:\n1. A long enough statement one\n2. A long enough statement two',
      },
    ],
  });
  const msgs = f.captured.body.messages;
  ok(
    String(msgs[0].content).includes('Recurrence judge'),
    'WIRE-PREBUILT-PASSTHROUGH: judge instruction reached the wire',
  );
  ok(
    !String(JSON.stringify(f.captured.body)).match(/durable memories|retrospective/i),
    'WIRE-PREBUILT-PASSTHROUGH: extraction envelope absent',
  );
  ok(
    res.verdict.verdict === 'ok' && typeof res.verdict.text === 'string',
    'TEXT-RAW-PASSTHROUGH: raw text carried',
  );
  ok(!Array.isArray(res.verdict.proposals), 'TEXT-RAW-PASSTHROUGH: NOT normalized into proposals');
  const parsed = rj.parseVerdict(res.verdict.text);
  ok(
    parsed && parsed.confirm === false && /rhyme/.test(parsed.reason),
    'parseVerdict round-trips the judge answer',
  );
});

test('END-TO-END SHAPE: full model layer over an injected transport serves the judge verdict intact', async () => {
  // Exercises core/model.js forwarding too (defect #2 lived there: promptText
  // is memo-only, never forwarded; prebuilt messages must survive the hop).
  const f = fakeFetch('{"confirm": true, "reason": "one lesson confirmed"}');
  const transport = createExtractionTransport({
    baseUrl: 'http://127.0.0.1:1/',
    apiKey: '',
    model: 'm',
    fetchImpl: f.impl,
  });
  const layer = createModelLayer({ transport, tiers: { recurrenceModel: 'm' } });
  const groups = rj.planClusters(CLUSTER_ROWS, { grouping: 'entitySlug' });
  const report = await rj.judgeClusters({ modelLayer: layer, groups });
  ok(report.clustersJudged === 1, 'one cluster judged (got ' + report.clustersJudged + ')');
  ok(
    report.degraded === 0,
    'NOTHING degraded (degrade-not-throw counted: ' + report.degraded + ')',
  );
  ok(report.clustersConfirmed === 1, 'verdict parsed: cluster confirmed');
  const v = report.verdicts[0];
  ok(v.confirm === true && /one lesson/.test(v.reason), 'verdict content survived the whole chain');
  ok(
    String(f.captured.body.messages[0].content).includes('Recurrence judge'),
    'judge prompt on the real wire',
  );
});

test('EXTRACTION-TIER-UNTOUCHED: extraction still wraps in the envelope and normalizes proposals', async () => {
  const f = fakeFetch(
    '[{"retrospective":[{"lesson":"A method lesson worth keeping."}],"entity":{"name":"X","type":"fact"}}]',
  );
  const t = createExtractionTransport({
    baseUrl: 'http://127.0.0.1:1/',
    apiKey: '',
    model: 'm',
    fetchImpl: f.impl,
  });
  const res = await t.call({
    tier: 'extraction',
    input: 'some transcript text long enough to matter here',
  });
  ok(
    !String(f.captured.body.messages[0].content).includes('Recurrence judge'),
    'extraction keeps ITS system prompt',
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
