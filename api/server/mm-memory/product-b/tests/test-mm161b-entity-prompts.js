#!/usr/bin/env node
'use strict';
// test-mm161b-entity-prompts.js — MM-161b: extraction prompts rewritten to
// the entity/subject model (parity with the original memory MCP), transport
// extended to the entity-shaped output, /no_think + enable_thinking:false on
// the wire.
//
// Design doc: docs/design/2026-12-25-mm-161-extraction-core-rewrite.md §4.1,
// §4.2, §6.1 (extend transport, do not adapt output), §6.5 (/no_think).
//
// Locked here:
//   A. prompt files: memory-extraction.txt is the method-lesson ENTITY
//      extractor (entity grouping, reuse-existing with exact slug,
//      persistence test, applies_when, retrospective[{lesson,quote}]);
//      personal-learning.txt is the full person extractor (subject-naming
//      rules, reuse-verbatim, persistence test, asymmetric conservatism).
//      Both keep the MM-149 completeness + language rules (test-mm149
//      asserts those phrases; they are NOT weakened).
//   B. transport: an entity-shaped extraction item
//      {name,type,slug,applies_when,keywords,retrospective:[{lesson,quote}]}
//      flattens to one proposal per retrospective lesson, carrying
//      entity_hint {name,type,slug,applies_when,keywords,scope}. The old
//      flat {lesson,...} shape is unchanged (additive).
//   C. extraction-prompt.js SYSTEM_PROMPT + combined-prompt.js
//      COMBINED_ENVELOPE_SPEC carry the entity output shape.
//   D. /no_think: every extraction-family system message (extraction,
//      combined, personal, agent-improvement) ends with "\n/no_think" AND
//      the request body carries enable_thinking:false. The link/topic
//      prebuilt-message paths get the marker at the transport level (the
//      messages arrive prebuilt from ingest-passes/combined-prompt; the
//      transport owns the wire).
//
// DATA SAFETY (binding): NO database. Transport + prompt files are pure.
// Synthetic data only (C8 gate): no personal content.
//
// Usage: node api/server/mm-memory/product-b/tests/test-mm161b-entity-prompts.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const fs = require('fs');

const PRODUCT_B_DIR = path.resolve(__dirname, '..');
const { createExtractionTransport } = require(path.join(PRODUCT_B_DIR, 'transport.js'));
const { SYSTEM_PROMPT } = require(path.join(PRODUCT_B_DIR, 'extraction-prompt.js'));
const { COMBINED_ENVELOPE_SPEC } = require(path.join(PRODUCT_B_DIR, 'combined-prompt.js'));

const results = [];
let failures = 0;
function test(name, fn) {
  results.push([name, fn]);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── fake fetch recording the wire body ──────────────────────────────────────
function recordingTransport(content) {
  const calls = [];
  const t = createExtractionTransport({
    baseUrl: 'http://synthetic.invalid/v1',
    model: 'test-model',
    fetchImpl: async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url, body });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      };
    },
  });
  return { t, calls };
}

const ENTITY_OUTPUT = JSON.stringify([
  {
    name: 'Verify Runtime Structures Before Patching',
    type: 'task-type',
    slug: 'verify-runtime-structures-before-patching',
    applies_when: 'You are about to patch code you have not executed.',
    keywords: ['verification', 'runtime'],
    retrospective: [
      {
        lesson:
          'When attempting a fix, execute the change and read the output before claiming success.',
        quote: 'please always verify the build before you claim it is fixed',
      },
      {
        lesson: 'When attempting a diagnosis, inspect the live structure before proposing a patch.',
        quote: '',
      },
    ],
  },
]);

// ══ A. prompt files ═════════════════════════════════════════════════════════

test('A1: memory-extraction.txt is the entity extractor (grouping, reuse, persistence, applies_when, retrospective)', () => {
  const txt = fs.readFileSync(path.join(PRODUCT_B_DIR, 'prompts', 'memory-extraction.txt'), 'utf8');
  ok(/entity/i.test(txt), 'mentions entity grouping');
  ok(/reuse an existing entity/i.test(txt), 'reuse-existing-entity instruction');
  ok(/exact slug/i.test(txt), 'exact-slug reuse rule');
  ok(/persistence test/i.test(txt), 'persistence test');
  ok(/applies_when/i.test(txt), 'applies_when field');
  ok(/retrospective/i.test(txt), 'retrospective array');
  // MM-149 rules survive (do NOT weaken):
  ok(/complete/i.test(txt), 'MM-149 completeness rule kept');
  ok(/transliterate/i.test(txt), 'MM-149 language rule kept');
  ok(!/erik|johanna|schumann/i.test(txt), 'C8: no personal content');
});

test('A2: personal-learning.txt is the full person extractor (subject rules, reuse verbatim, persistence, asymmetric conservatism)', () => {
  const txt = fs.readFileSync(path.join(PRODUCT_B_DIR, 'prompts', 'personal-learning.txt'), 'utf8');
  ok(/subject/i.test(txt), 'subject field');
  ok(
    /reuse an existing subject/i.test(txt) ||
      /copy it exactly/i.test(txt) ||
      /character for character/i.test(txt),
    'reuse-existing-subject rule',
  );
  ok(/persistence test/i.test(txt), 'persistence test');
  ok(/verbatim/i.test(txt), 'verbatim quote rule');
  ok(/asymmetric|conservatism/i.test(txt), 'asymmetric conservatism');
  ok(/context_note/i.test(txt), 'context_note field');
  ok(/complete/i.test(txt), 'MM-149 completeness rule kept');
  ok(!/erik|johanna|schumann/i.test(txt), 'C8: no personal content');
});

// ══ B. transport: entity shape flattening ═══════════════════════════════════

test('B1: entity-shaped item flattens to one proposal per retrospective lesson with entity_hint', async () => {
  const { t } = recordingTransport(ENTITY_OUTPUT);
  const { verdict } = await t.call({
    tier: 'extraction',
    model: 'test-model',
    input: 'x'.repeat(200),
  });
  ok(!verdict.disabled, `not disabled: ${verdict.reason}`);
  const props = verdict.proposals;
  ok(
    Array.isArray(props) && props.length === 2,
    `two lessons flattened, got ${props && props.length}`,
  );
  const [p1, p2] = props;
  ok(p1.lesson.startsWith('When attempting a fix'), `lesson text carried: ${p1.lesson}`);
  ok(p1.quote === 'please always verify the build before you claim it is fixed', 'quote carried');
  ok(p1.entity_hint, 'entity_hint present');
  ok(p1.entity_hint.name === 'Verify Runtime Structures Before Patching', 'entity name in hint');
  ok(p1.entity_hint.type === 'task-type', 'entity type in hint');
  ok(p1.entity_hint.slug === 'verify-runtime-structures-before-patching', 'entity slug in hint');
  ok(
    p1.entity_hint.applies_when === 'You are about to patch code you have not executed.',
    'applies_when in hint',
  );
  ok(
    Array.isArray(p1.entity_hint.keywords) && p1.entity_hint.keywords.length === 2,
    'keywords in hint',
  );
  // The unquoted second lesson survives (unquoted-lesson ruling).
  ok(p2.lesson.startsWith('When attempting a diagnosis'), 'second lesson carried');
  ok(!p2.quote, 'no quote fabricated');
});

test('B2: the old flat {lesson,...} shape is unchanged (additive)', async () => {
  const flat = JSON.stringify({
    proposals: [
      {
        lesson: 'User requires the build to be verified before a fix is claimed.',
        kind: 'preference',
        quote: 'q'.repeat(20),
        scope: 'collaboration',
      },
    ],
  });
  const { t } = recordingTransport(flat);
  const { verdict } = await t.call({
    tier: 'extraction',
    model: 'test-model',
    input: 'x'.repeat(200),
  });
  ok(!verdict.disabled, 'not disabled');
  ok(verdict.proposals.length === 1, 'one proposal');
  ok(
    verdict.proposals[0].lesson ===
      'User requires the build to be verified before a fix is claimed.',
    'lesson unchanged',
  );
  ok(verdict.proposals[0].kind === 'preference', 'kind unchanged');
  ok(!verdict.proposals[0].entity_hint, 'no entity_hint fabricated');
});

test('B3: combined envelope — entity-shaped extraction section flattens inside parseSection', async () => {
  const combined = JSON.stringify({
    extraction: JSON.parse(ENTITY_OUTPUT),
    personal: [
      {
        statement: 'The user has been a backend engineer for twelve years.',
        quote: 'q'.repeat(20),
        subject: 'engineering background',
        scope: 'person',
      },
    ],
  });
  const { t } = recordingTransport(combined);
  const { verdict } = await t.call({
    tier: 'combined',
    model: 'test-model',
    input: 'x'.repeat(200),
  });
  ok(!verdict.disabled, 'not disabled');
  ok(verdict.sections, 'sections present');
  const ex = verdict.sections.extraction;
  ok(ex.proposals.length === 2, `entity items flattened in section, got ${ex.proposals.length}`);
  ok(
    ex.proposals[0].entity_hint &&
      ex.proposals[0].entity_hint.slug === 'verify-runtime-structures-before-patching',
    'hint in section item',
  );
  ok(verdict.sections.personal.proposals.length === 1, 'personal section unchanged');
});

test('B4: entity item with a non-array or empty retrospective yields no proposals and an honest reason', async () => {
  const bad = JSON.stringify({
    proposals: [{ name: 'X', type: 'task-type', slug: 'x', retrospective: 'not-an-array' }],
  });
  const { t } = recordingTransport(bad);
  const { verdict } = await t.call({
    tier: 'extraction',
    model: 'test-model',
    input: 'x'.repeat(200),
  });
  ok(!verdict.disabled, 'not disabled (parsed)');
  ok(verdict.proposals.length === 0, 'no proposals from a malformed entity');
  ok(Array.isArray(verdict.reasons) && verdict.reasons.length > 0, 'reason surfaced');
});

// ══ C. system prompt + envelope spec carry the entity shape ═════════════════

test('C1: extraction-prompt.js SYSTEM_PROMPT describes the entity output', () => {
  ok(
    /name/i.test(SYSTEM_PROMPT) && /retrospective/i.test(SYSTEM_PROMPT),
    'entity shape in SYSTEM_PROMPT',
  );
  ok(/applies_when/i.test(SYSTEM_PROMPT), 'applies_when in SYSTEM_PROMPT');
  ok(/complete/i.test(SYSTEM_PROMPT), 'MM-149 completeness kept');
  ok(/transliterate/i.test(SYSTEM_PROMPT), 'MM-149 language kept');
});

test('C2: COMBINED_ENVELOPE_SPEC extraction section carries the entity item shape', () => {
  ok(/retrospective/i.test(COMBINED_ENVELOPE_SPEC), 'retrospective in envelope spec');
  ok(/entity/i.test(COMBINED_ENVELOPE_SPEC), 'entity wording in envelope spec');
  // MM-146: subject still present in the spec (test-mm146a locks it).
  ok(/subject/i.test(COMBINED_ENVELOPE_SPEC), 'subject kept (MM-146)');
  // MM-149:
  ok(/complete/i.test(COMBINED_ENVELOPE_SPEC), 'MM-149 completeness kept');
  ok(/transliterate/i.test(COMBINED_ENVELOPE_SPEC), 'MM-149 language kept');
});

// ══ D. /no_think + enable_thinking on the wire ══════════════════════════════

test('D1: extraction tier — system message ends with /no_think, body carries enable_thinking:false', async () => {
  const { t, calls } = recordingTransport(JSON.stringify({ proposals: [] }));
  await t.call({ tier: 'extraction', model: 'test-model', input: 'x'.repeat(200) });
  ok(calls.length === 1, 'one call');
  const body = calls[0].body;
  ok(body.enable_thinking === false, 'enable_thinking:false on the wire');
  const sys = body.messages.find((m) => m.role === 'system');
  ok(sys && /\/no_think\s*$/.test(sys.content), 'system message ends with /no_think');
});

test('D2: combined tier (prebuilt messages) — marker appended at the transport, enable_thinking on the wire', async () => {
  const { t, calls } = recordingTransport(JSON.stringify({ extraction: [], personal: [] }));
  await t.call({
    tier: 'combined',
    model: 'test-model',
    input: 'x'.repeat(200),
    messages: [
      { role: 'system', content: 'You perform TWO extraction tasks.' },
      { role: 'user', content: 'envelope...' },
    ],
  });
  const body = calls[0].body;
  ok(body.enable_thinking === false, 'enable_thinking:false on the wire');
  const sys = body.messages.find((m) => m.role === 'system');
  ok(/\/no_think\s*$/.test(sys.content), 'prebuilt system message got the marker');
  // Idempotence: a message that ALREADY ends with /no_think is not doubled.
  const { t: t2, calls: calls2 } = recordingTransport(
    JSON.stringify({ extraction: [], personal: [] }),
  );
  await t2.call({
    tier: 'combined',
    model: 'test-model',
    input: 'x'.repeat(200),
    messages: [
      { role: 'system', content: 'instructions\n/no_think' },
      { role: 'user', content: 'envelope...' },
    ],
  });
  const sys2 = calls2[0].body.messages.find((m) => m.role === 'system');
  ok((sys2.content.match(/\/no_think/g) || []).length === 1, 'marker not doubled');
});

test('D3: link and topic tiers also carry the marker (they are model calls too)', async () => {
  const { t, calls } = recordingTransport('{"follow": true, "why": "same subject"}');
  await t.call({ tier: 'link', model: 'test-model', input: 'pair text'.repeat(20) });
  const body = calls[0].body;
  ok(body.enable_thinking === false, 'link: enable_thinking:false');
  const sys = body.messages.find((m) => m.role === 'system');
  ok(sys && /\/no_think\s*$/.test(sys.content), 'link: marker present');

  const { t: t2, calls: calls2 } = recordingTransport('a topic name');
  await t2.call({ tier: 'topic', model: 'test-model', input: 'x'.repeat(200) });
  const body2 = calls2[0].body;
  ok(body2.enable_thinking === false, 'topic: enable_thinking:false');
  // topic has NO system message: the marker rides on the user message.
  const userMsg = body2.messages.find((m) => m.role === 'user');
  ok(/\/no_think\s*$/.test(userMsg.content), 'topic: marker on the user message');
});

(async () => {
  for (const [name, fn] of results) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${name}: ${e.message}`);
    }
  }
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
})();
