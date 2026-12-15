#!/usr/bin/env node
'use strict';
// test-mm104-combined-prompt.js — MM-104 Step 2: combined prompt assembly
// and memo identity (ADR docs/design/mm-103-combined-call-adr.md, D6).
//
// Covers, per the handover Step 2:
//   A. Determinism: same inputs produce byte-identical messages and hash
//      across two calls.
//   B. Hash identity (D6): the hash changes when ANY of the three hashed
//      parts changes (extraction effective text, personal effective text,
//      the envelope spec). The spec-change case is exercised by building the
//      hash from a modified spec string (the public API keeps one spec).
//   C. Ordering guardrail wiring: a shaped transcript containing a pasted
//      terminal block is run through hygiene.js's cleanTurn FIRST (MM-101);
//      the assembled messages carry the cleaned marker and NOT the paste.
//   D. The two effective prompt texts appear in the assembled messages,
//      each under its own section marker.
//
// No database, no network: the assembly and hash functions are pure; the
// effective-text stubs are plain strings (the prompt store's DB-backed
// getEffectiveText is not needed here — the functions take text, not a
// store). Synthetic data only (C8 gate): no personal content.
//
// Usage: node api/server/mm-memory/tests/test-mm104-combined-prompt.js
// Exit: 0 = all pass, 1 = at least one failure.

const path = require('path');
const assert = require('assert');

const MM_DIR = path.resolve(__dirname, '..');
const PRODUCT_B_DIR = path.resolve(MM_DIR, 'product-b');
const combinedMod = require(path.join(PRODUCT_B_DIR, 'combined-prompt.js'));
const hygiene = require(path.join(PRODUCT_B_DIR, 'hygiene.js'));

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

// ── fixtures ────────────────────────────────────────────────────────────────

const EXTRACTION_TEXT = [
  'You extract durable lessons and facts from ONE conversation transcript.',
  'Emit proposals with lesson, kind, quote and optional scope.',
].join('\n');
const PERSONAL_TEXT = [
  'You extract statements the USER makes about themselves.',
  'Quote the user verbatim; readable cold.',
].join('\n');
const TRANSCRIPT = [
  '[User]: I prefer bullet-point summaries over prose.',
  '[Agent]: Noted, I will use bullets.',
].join('\n');

// A pasted-terminal block hygiene.js recognizes (>= 3 shell prompt lines,
// MM-101 fixture shape). The paste content must NEVER reach the messages.
const PASTE_LINE = 'ci@host:/srv/app$ docker logs --tail 20 cowork-api';
const PASTE_JSON =
  '{"level":"info","ts":"2026-12-15T19:40:00.000Z","msg":"request handled","route":"/api/7","status":200,"dur_ms":42}';
const PASTED_TURN = `${PASTE_LINE}\n${PASTE_JSON}\n${PASTE_LINE}\n${PASTE_JSON}\n${PASTE_LINE}\n${PASTE_JSON}\n${PASTE_LINE}`;
const PASTE_CONTENT = 'docker logs --tail 20';

// Effective-text stubs: plain strings, exactly what the store's
// getEffectiveText(userId, slot) resolves to for the two slots.
function stubTexts(extraction, personal) {
  return {
    extractionText: extraction || EXTRACTION_TEXT,
    personalText: personal || PERSONAL_TEXT,
  };
}

// ══ A. determinism ══════════════════════════════════════════════════════════

test('A1: assembly is deterministic — two calls produce byte-identical messages', () => {
  ok(typeof combinedMod.buildCombinedMessages === 'function', 'buildCombinedMessages exported');
  const t = stubTexts();
  const m1 = combinedMod.buildCombinedMessages({ ...t, transcript: TRANSCRIPT });
  const m2 = combinedMod.buildCombinedMessages({ ...t, transcript: TRANSCRIPT });
  eq(m1, m2, 'messages identical across calls');
  ok(Array.isArray(m1) && m1.length >= 2, 'messages is a non-empty array');
  for (const m of m1) {
    ok(m && (m.role === 'system' || m.role === 'user'), 'each message has role system|user');
    ok(typeof m.content === 'string' && m.content.length > 0, 'each message has string content');
  }
});

test('A2: the hash is deterministic — two calls produce the identical hash', () => {
  ok(typeof combinedMod.combinedPromptHash === 'function', 'combinedPromptHash exported');
  const t = stubTexts();
  const h1 = combinedMod.combinedPromptHash(t.extractionText, t.personalText);
  const h2 = combinedMod.combinedPromptHash(t.extractionText, t.personalText);
  eq(h1, h2, 'hash identical across calls');
  ok(/^[0-9a-f]{64}$/.test(h1), 'sha256 hex digest');
});

// ══ B. hash identity (D6): any part change flips the hash ═══════════════════

test('B1: hash changes when the extraction effective text changes', () => {
  const t = stubTexts();
  const base = combinedMod.combinedPromptHash(t.extractionText, t.personalText);
  const changed = combinedMod.combinedPromptHash(
    `${t.extractionText}\nExtra rule.`,
    t.personalText,
  );
  ok(base !== changed, 'hash must change with the extraction text');
});

test('B2: hash changes when the personal effective text changes', () => {
  const t = stubTexts();
  const base = combinedMod.combinedPromptHash(t.extractionText, t.personalText);
  const changed = combinedMod.combinedPromptHash(
    t.extractionText,
    `${t.personalText}\nExtra rule.`,
  );
  ok(base !== changed, 'hash must change with the personal text');
});

test('B3: hash changes when the envelope spec changes (modified spec via optional override)', () => {
  ok(
    typeof combinedMod.COMBINED_ENVELOPE_SPEC === 'string',
    'COMBINED_ENVELOPE_SPEC exported as a string',
  );
  const t = stubTexts();
  const base = combinedMod.combinedPromptHash(t.extractionText, t.personalText);
  const modifiedSpec = `${combinedMod.COMBINED_ENVELOPE_SPEC}\n(An additional envelope rule.)`;
  ok(modifiedSpec !== combinedMod.COMBINED_ENVELOPE_SPEC, 'modified spec differs');
  // Optional opts.spec lets the test build the hash from a modified spec
  // without widening the public API (Step 3 never passes it).
  const changed = combinedMod.combinedPromptHash(t.extractionText, t.personalText, {
    spec: modifiedSpec,
  });
  ok(base !== changed, 'hash must change with the envelope spec');
});

test('B4: the hash materializes the two texts plus the spec (delimiter-separated, no ambiguity)', () => {
  const crypto = require('crypto');
  const t = stubTexts();
  const h = combinedMod.combinedPromptHash(t.extractionText, t.personalText);
  // Recompute independently: sha256 over the three parts joined by the
  // module's documented delimiter marker. The marker is exported so the
  // digest is reproducible without duplicating the literal.
  ok(
    typeof combinedMod.HASH_DELIMITER === 'string' && combinedMod.HASH_DELIMITER.includes('MM104'),
    'HASH_DELIMITER exported and carries the MM104 marker',
  );
  const expected = crypto
    .createHash('sha256')
    .update(
      `${t.extractionText}${combinedMod.HASH_DELIMITER}${t.personalText}${combinedMod.HASH_DELIMITER}${combinedMod.COMBINED_ENVELOPE_SPEC}`,
    )
    .digest('hex');
  eq(h, expected, 'hash equals sha256(extraction + DELIM + personal + DELIM + spec)');
});

// ══ C. ordering guardrail: cleaned transcript in, raw paste out ═════════════

test('C1: the hygiene-cleaned transcript appears in the messages; the raw paste does not', () => {
  const t = stubTexts();
  // Step 3 call-site pattern (guardrail): hygiene runs FIRST, per turn
  // (ingest.js / ingest-passes.js: cleanTurn each turn, then shape).
  const turns = [
    { role: 'user', content: 'I prefer bullet-point summaries over prose.' },
    { role: 'agent', content: 'Noted, I will use bullets.' },
    { role: 'user', content: PASTED_TURN },
  ];
  const cleanedTurns = turns.map((x) => ({ ...x, content: hygiene.cleanTurn(x.content) }));
  ok(
    cleanedTurns[2].content.includes(hygiene.pasteMarker(PASTED_TURN.length)),
    'cleanTurn produced the paste marker',
  );
  ok(!cleanedTurns[2].content.includes(PASTE_CONTENT), 'cleanTurn removed the paste content');
  const cleaned = cleanedTurns
    .map(
      (x) => `[${x.role === 'user' ? 'User' : 'Agent'}]: ${x.content.replace(/\s+/g, ' ').trim()}`,
    )
    .join('\n');
  const messages = combinedMod.buildCombinedMessages({ ...t, transcript: cleaned });
  const joined = messages.map((m) => m.content).join('\n');
  ok(
    joined.includes(hygiene.pasteMarker(PASTED_TURN.length)),
    'marker present in assembled messages',
  );
  ok(!joined.includes(PASTE_CONTENT), 'raw paste content absent from assembled messages');
  ok(joined.includes('bullet-point summaries'), 'real user content present in assembled messages');
});

// ══ D. both effective texts present, each under its own section marker ══════

test('D1: both effective prompt texts appear, each under its own section marker', () => {
  const t = stubTexts();
  const messages = combinedMod.buildCombinedMessages({ ...t, transcript: TRANSCRIPT });
  const joined = messages.map((m) => m.content).join('\n');
  ok(joined.includes(EXTRACTION_TEXT), 'extraction effective text present');
  ok(joined.includes(PERSONAL_TEXT), 'personal effective text present');
  // Section markers: the model must be able to tell which instructions
  // govern which section.
  ok(/EXTRACTION/i.test(joined), 'an EXTRACTION section marker present');
  ok(/PERSONAL/i.test(joined), 'a PERSONAL section marker present');
  // The envelope spec travels with the call.
  ok(joined.includes(combinedMod.COMBINED_ENVELOPE_SPEC), 'envelope spec present in messages');
  // The transcript travels too.
  ok(joined.includes(TRANSCRIPT), 'transcript present in messages');
});

test('D2: the envelope spec describes both sections and both item shapes', () => {
  const spec = combinedMod.COMBINED_ENVELOPE_SPEC;
  ok(spec.includes('extraction') && spec.includes('personal'), 'spec names both sections');
  // Extraction item fields consistent with the transport's accepted shape.
  for (const field of ['lesson', 'kind', 'quote', 'scope']) {
    ok(spec.includes(field), `spec describes extraction field ${field}`);
  }
  // Personal item fields (additive normalization: statement/subject pass through).
  for (const field of ['statement', 'subject']) {
    ok(spec.includes(field), `spec describes personal field ${field}`);
  }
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
