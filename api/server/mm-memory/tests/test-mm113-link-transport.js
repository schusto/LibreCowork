#!/usr/bin/env node
'use strict';
// test-mm113-link-transport.js — MM-113: the link-tier LLM judge made 401
// calls per run and produced ZERO link rows, from two compounding defects:
//
//   DEFECT 1: transport.call wrapped EVERY tier's input in the extraction
//     envelope (SYSTEM_PROMPT + 'Transcript:\n\n...'), so the link judge
//     answered {"proposals":[]} instead of {"follow": ..., "why": ...}.
//   DEFECT 2: the link verdict carried normalized proposal OBJECTS, but
//     verdictText() in link-growth.js reads verdict.text (or string
//     proposals[0]); it returned null, pairCheck returned null, and the pair
//     was skipped WITHOUT counting against the budget, so the run never
//     stopped until the hard kill.
//
// The fix under test (product-b/transport.js):
//   - LINK tier messages: system = req.promptText (the prompt-store
//     'link-judge' text) or LINK_JUDGE_FALLBACK_SYSTEM_PROMPT; user =
//     req.input VERBATIM. Every other tier byte-identical to before.
//   - LINK tier success path returns { verdict: { verdict: 'ok', text },
//     usage } so verdictText() works with no change to link-growth.js.
//
// This test drives the REAL transport (createExtractionTransport) with a
// stubbed fetchImpl capturing the request body, and the REAL pairCheck from
// product-b/link-growth.js (already exported, no change needed).
//
// DATA SAFETY (binding): the DB is opened ONLY to assert isolation: the db
// list is recorded before, the isolated name mm_mm113_eval asserted absent
// (no writes, no drop), and the list asserted unchanged after. Synthetic
// data only (C8 gate).
//
// Usage: MM_MONGO_URI=mongodb://127.0.0.1:27017 \
//        MM_MONGO_DRIVER_PATH=<path-to-mongodb-driver-install> \
//        node api/server/mm-memory/tests/test-mm113-link-transport.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const storeMod = require(path.join(PRODUCT_B_DIR, 'store.js'));
const linkGrowth = require(path.join(PRODUCT_B_DIR, 'link-growth.js'));
const transportMod = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const { SYSTEM_PROMPT } = require(path.join(PRODUCT_B_DIR, 'extraction-prompt.js'));

const DB_NAME = 'mm_mm113_eval'; // isolated eval db name, never anything else
const DB_GUARD = /^mm_mm113_eval/;
assert(DB_GUARD.test(DB_NAME), 'test db name must match the isolation guard');

const URI = process.env.MM_MONGO_URI || 'mongodb://127.0.0.1:27017';

// ── tiny test harness (test-mm108-idf-filter.js pattern) ─────────────────────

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

// ── fixtures ─────────────────────────────────────────────────────────────────

const JUDGE_PROMPT =
  'You are a link judge. Answer JSON only, starting with { : {"follow": true|false, "why": "..."}. ' +
  'Judge whether the two pages below should be linked.';
const PAIR_INPUT =
  'PAGE A\nName: alpha-page\n- quokka review workflow\n\nPAGE B\nName: beta-page\n- quokka review workflow\n\nPROPOSED REASON: shared rare tokens: quokka review';
const JUDGE_CONTENT = '{"follow": true, "why": "shared review workflow between the two pages"}';
// MM-161: the fixture lessons must be COMPLETE sentences. The MM-149
// truncation gate (ends on a lowercase letter, no terminal punctuation)
// drops "x" and "y" shaped text; this test locks the envelope path, not the
// gate (the gate has its own suite, test-mm149).
const EXTRACTION_CONTENT =
  '{"proposals":[{"lesson":"The deploy freeze starts on Friday.","kind":"fact","quote":"the deploy freeze starts Friday."}]}';

// Stubbed fetch: captures the parsed request body, returns a canned
// OpenAI-shaped chat-completions response.
function stubFetch(content) {
  let captured = null;
  const fn = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }),
    };
  };
  fn.captured = () => captured;
  return fn;
}

function makeTransport(fetchImpl) {
  return transportMod.createExtractionTransport({
    baseUrl: 'http://mm113.invalid/v1',
    model: 'mm113-stub-model',
    fetchImpl,
  });
}

// Same read as verdictText() in product-b/link-growth.js (line ~111):
// string proposals[0] wins, else verdict.text, else null.
function verdictTextLikeLinkGrowth(verdict) {
  if (!verdict) return null;
  if (
    Array.isArray(verdict.proposals) &&
    verdict.proposals.length &&
    typeof verdict.proposals[0] === 'string'
  ) {
    return verdict.proposals[0];
  }
  return typeof verdict.text === 'string' ? verdict.text : null;
}

let client;
let dbsBefore = [];

async function main() {
  test('isolation: record db list, assert the isolated db is untouched (no writes)', async () => {
    const { MongoClient } = require(storeMod.resolveDriverPath());
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    dbsBefore = (await client.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    console.log(`DBS BEFORE: ${JSON.stringify(dbsBefore)}`);
    ok(!dbsBefore.includes(DB_NAME), `${DB_NAME} must not pre-exist; this test never writes to it`);
  });

  test('case 1: LINK tier with promptText — judge system prompt, verbatim user input', async () => {
    const fetchImpl = stubFetch(JUDGE_CONTENT);
    const t = makeTransport(fetchImpl);
    const res = await t.call({
      tier: 'link',
      model: 'mm113-stub-model',
      input: PAIR_INPUT,
      promptText: JUDGE_PROMPT,
    });
    const body = fetchImpl.captured().body;
    const [sys, user] = body.messages;
    ok(sys.role === 'system' && user.role === 'user', 'system + user message shape');
    ok(
      sys.content !== SYSTEM_PROMPT && !sys.content.includes('conversation transcript'),
      `link-tier system must NOT be the extraction SYSTEM_PROMPT, got: ${sys.content.slice(0, 120)}`,
    );
    ok(
      sys.content.includes(JUDGE_PROMPT),
      'link-tier system must carry the judge prompt text (req.promptText)',
    );
    ok(
      !user.content.startsWith('Transcript:'),
      'link-tier user message must not carry the Transcript: prefix',
    );
    eq(user.content, PAIR_INPUT, 'link-tier user message must equal req.input verbatim');
    eq(res.verdict.verdict, 'ok', 'link-tier verdict is ok');
  });

  test('case 2: LINK tier without promptText — built-in judge fallback system prompt', async () => {
    const fetchImpl = stubFetch(JUDGE_CONTENT);
    const t = makeTransport(fetchImpl);
    await t.call({ tier: 'link', model: 'mm113-stub-model', input: PAIR_INPUT });
    const body = fetchImpl.captured().body;
    const [sys, user] = body.messages;
    // MM-161 §6.5: the transport appends the /no_think marker at the wire
    // level (idempotent). The judge instruction itself is unchanged.
    eq(
      sys.content,
      `${transportMod.LINK_JUDGE_FALLBACK_SYSTEM_PROMPT}\n/no_think`,
      'link-tier system must be the built-in judge fallback (+ MM-161 /no_think marker)',
    );
    ok(
      sys.content !== SYSTEM_PROMPT && !sys.content.includes('conversation transcript'),
      'the fallback must not be the extraction SYSTEM_PROMPT',
    );
    ok(/follow/.test(sys.content), 'the fallback must instruct the follow/why JSON shape');
    eq(user.content, PAIR_INPUT, 'link-tier user message must equal req.input verbatim');
  });

  test('case 3: LINK tier verdict shape — raw text, verdictText read, REAL pairCheck', async () => {
    const fetchImpl = stubFetch(JUDGE_CONTENT);
    const t = makeTransport(fetchImpl);
    const res = await t.call({
      tier: 'link',
      model: 'mm113-stub-model',
      input: PAIR_INPUT,
      promptText: JUDGE_PROMPT,
    });
    eq(res.verdict.text, JUDGE_CONTENT, 'link-tier verdict.text must be the raw model content');
    eq(
      verdictTextLikeLinkGrowth(res.verdict),
      JUDGE_CONTENT,
      'the link-growth verdictText read must yield the JSON string',
    );
    // The REAL pairCheck, with the model layer stubbed at the transport
    // boundary: modelLayer.call('link', ...) routes into the real transport
    // with the tier and prompt text the pairCheck passes through.
    const modelLayer = {
      async call(tier, req) {
        return t.call({
          tier,
          model: 'mm113-stub-model',
          input: req.input,
          promptText: req.promptText,
        });
      },
    };
    const result = await linkGrowth.pairCheck({
      pageA: {
        slug: 'alpha-page',
        name: 'Alpha Page',
        facts: [{ text: 'quokka review workflow' }],
      },
      pageB: {
        slug: 'beta-page',
        name: 'Beta Page',
        facts: [{ text: 'quokka review workflow' }],
      },
      proposedWhy: 'shared rare tokens: quokka review',
      promptText: JUDGE_PROMPT,
      promptHash: 'mm113-hash',
      modelLayer,
      userId: 'mm113-synthetic-user',
    });
    ok(result !== null, 'the REAL pairCheck must NOT return null (defect 2 fixed)');
    eq(result.follow, true, 'pairCheck must follow the judge verdict');
    eq(
      result.why,
      'shared review workflow between the two pages',
      'pairCheck must carry the judge why',
    );
  });

  test('case 4: NON-link regression — extraction tier keeps envelope + proposals path', async () => {
    const fetchImpl = stubFetch(EXTRACTION_CONTENT);
    const t = makeTransport(fetchImpl);
    const res = await t.call({
      tier: 'extraction',
      model: 'mm113-stub-model',
      input: 'User: the deploy freeze starts Friday. Assistant: noted.',
    });
    const body = fetchImpl.captured().body;
    const [sys, user] = body.messages;
    // MM-161 §6.5: the /no_think marker is appended at the wire level; the
    // prompt text itself must stay byte-identical.
    eq(
      sys.content,
      `${SYSTEM_PROMPT}\n/no_think`,
      'extraction-tier system must stay the SYSTEM_PROMPT (+ MM-161 /no_think marker)',
    );
    ok(
      user.content.startsWith('Transcript:'),
      'extraction-tier user message must keep the Transcript: prefix',
    );
    eq(res.verdict.verdict, 'ok', 'extraction-tier verdict is ok');
    ok(Array.isArray(res.verdict.proposals), 'extraction verdict carries proposals');
    eq(
      res.verdict.proposals,
      [
        {
          lesson: 'The deploy freeze starts on Friday.',
          verification_status: 'unverified',
          quote: 'the deploy freeze starts Friday.',
          kind: 'fact',
        },
      ],
      'proposals must be the normalized array (MM-98 shape)',
    );
    ok(res.verdict.text === undefined, 'the extraction path must NOT grow a text field');
  });

  test('case 5: combined tier untouched — prebuilt messages sent verbatim', async () => {
    const prebuilt = [
      { role: 'system', content: 'combined system spec' },
      { role: 'user', content: 'cleaned transcript here' },
    ];
    const fetchImpl = stubFetch(EXTRACTION_CONTENT);
    const t = makeTransport(fetchImpl);
    await t.call({
      tier: 'combined',
      model: 'mm113-stub-model',
      input: 'ignored because messages are prebuilt',
      messages: prebuilt,
    });
    const body = fetchImpl.captured().body;
    // MM-161 §6.5: prebuilt messages are sent verbatim EXCEPT the idempotent
    // /no_think marker the transport appends to the system message at the
    // wire level. No wrapping, no reordering, no content change beyond it.
    eq(
      body.messages,
      [
        { role: 'system', content: `${prebuilt[0].content}\n/no_think` },
        prebuilt[1],
      ],
      'prebuilt messages must be sent verbatim (+ MM-161 /no_think marker on the system message)',
    );
  });

  test('teardown: assert the db list is unchanged', async () => {
    await client.close();
    const probe = new (require(storeMod.resolveDriverPath()).MongoClient)(URI);
    await probe.connect();
    const dbsAfter = (await probe.db().admin().listDatabases()).databases.map((d) => d.name).sort();
    await probe.close();
    eq(dbsAfter, dbsBefore, 'db list unchanged after the run');
    console.log(`DBS AFTER: ${JSON.stringify(dbsAfter)}`);
  });

  // ── run ───────────────────────────────────────────────────────────────────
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
}

main().catch((e) => {
  console.error('SETUP ERROR:', e);
  process.exit(1);
});
