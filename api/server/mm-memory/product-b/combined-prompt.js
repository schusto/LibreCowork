'use strict';
// combined-prompt.js — MM-104 Step 2: assembly and memo identity for the
// combined extraction+personal call (ADR docs/design/mm-103-combined-call-adr.md).
//
// ONE call carries the transcript once and returns BOTH sections
// ({"extraction": [...], "personal": [...]}, D1). This module owns the
// mechanics of that call:
//   - COMBINED_ENVELOPE_SPEC: the two-section output shape, a module
//     constant (mechanics, not knobs — same reasoning as
//     PERSONAL_OUTPUT_SHAPE / SUB_PASS_PROMPTS in ingest-passes.js).
//   - buildCombinedMessages(): system message = the two EFFECTIVE prompt
//     texts under section headers; user message = envelope spec +
//     transcript (the extraction-prompt.js buildMessages pattern:
//     system instructions, user content).
//   - combinedPromptHash(): D6 memo identity — sha256 over
//     (extraction effective text + DELIMITER + personal effective text +
//     DELIMITER + COMBINED_ENVELOPE_SPEC). No new prompt-store slot: the
//     two existing slots stay the user-tunable knobs; assembly is mechanics.
//     The digest materializes exactly what was sent, so an envelope-spec
//     change invalidates the memo too (the rejected hash-of-hashes
//     alternative would not).
//
// ORDERING GUARDRAIL (handover Step 2.3, MM-101): the `transcript` passed
// into buildCombinedMessages MUST be the HYGIENE-CLEANED shaped text.
// product-b/hygiene.js runs FIRST at the call site: shape the turns, then
// clean each turn with hygiene.cleanTurn(text, opts) (paste -> omission
// marker, over-cap -> truncation marker), then assemble. This module takes
// the already-shaped/cleaned text as a plain parameter and does not call
// hygiene itself; the guardrail is the Step 3 call site's obligation.
// Without it the combined call would lose the paste-stripping benefit that
// MM-101 established for both single passes.

const crypto = require('crypto');

// D6 delimiter: a marker line unlikely to occur in prompt text (the MM104
// token makes an accidental collision effectively impossible), exported so
// the digest is reproducible without duplicating the literal.
const HASH_DELIMITER = '\n----- MM104 COMBINED PROMPT PART -----\n';

// The two-section envelope, model-facing instructions (same spirit as
// PERSONAL_OUTPUT_SHAPE): mechanics, not knobs. Field names match what
// transport.js normalizeItems accepts: extraction items carry
// lesson/kind/quote/scope/subject; personal items carry statement/quote/
// subject/scope (statement/subject pass through additively; the transport
// maps statement -> lesson). An empty section array is a correct result.
// MM-146: the extraction item shape carries an OPTIONAL subject (same spirit
// as the personal section): a subjectless extraction row lands on the
// hash-slug fragment bucket and the semantic search leg (keyed on page slug)
// cannot find it. The field is optional: proposalToRow degrades gracefully
// when the model omits it.
const COMBINED_ENVELOPE_SPEC = [
  'Output ONLY a JSON object with exactly two keys, no prose, no code fences:',
  '{"extraction": [...], "personal": [...]}',
  '',
  'The "extraction" array holds durable METHOD LESSONS grouped under named entities, governed by the EXTRACTION instructions above. Each item is an entity:',
  '{"name": "<broad method name>", "type": "task-type"|"tool"|"project"|"user", "slug": "<slugified name>", "applies_when": "<the situation this method applies to>", "keywords": ["<keyword>"], "retrospective": [{"lesson": "<complete pattern sentence an AI assistant can act on later>", "quote": "<verbatim transcript words, 15 to 200 characters>"}]}',
  'Each entity groups the lessons of one recurring method. Reuse an existing entity from the list when its name and "applies when" fit; use its exact slug. When an entity carries no retrospective lessons, it is malformed: emit nothing for it.',
  'A legacy flat item is still accepted. Each item:',
  '{"lesson": "<one sentence an AI assistant can act on later>", "kind": "fact"|"preference"|"correction"|"project", "quote": "<verbatim transcript words, 15 to 200 characters>", "subject": "<short durable noun phrase naming what the fact is about>", "scope": "collaboration"|"person"|"context"}',
  'scope and subject are optional on the legacy flat item.',
  '',
  'The "personal" array holds statements the USER makes about themselves, governed by the PERSONAL instructions above. Each item:',
  '{"statement": "<complete sentence, readable cold>", "quote": "<verbatim fragment of one user turn, 15 to 200 characters>", "subject": "<short durable noun phrase naming what the fact is about>", "scope": "person"|"context"}',
  '',
  'Rules:',
  '- Both keys are always present. When a section holds nothing that qualifies, emit an empty array for it. That is a correct result, not a failure.',
  '- Never move an item between the sections; routing is structural.',
  '- Quotes are copied verbatim from the transcript, never paraphrased.',
  '- Every lesson and statement is a COMPLETE sentence: never cut an item short, never end mid-thought.',
  '- Write in the language of the transcript; never transliterate, translate, or invent words. If a word is unclear in the transcript, omit the item rather than guess its wording.',
].join('\n');

/**
 * Build the chat messages for the combined call.
 * @param {object} parts
 * @param {string} parts.extractionText — effective text of slot 'memory-extraction'
 * @param {string} parts.personalText   — effective text of slot 'personal-learning'
 * @param {string} parts.transcript     — HYGIENE-CLEANED shaped transcript (see guardrail above)
 * @returns {Array<{role: string, content: string}>} deterministic messages
 */
function buildCombinedMessages({ extractionText, personalText, transcript }) {
  const system = [
    'You perform TWO extraction tasks over ONE conversation transcript in a single response.',
    '',
    '=== EXTRACTION INSTRUCTIONS (govern the "extraction" section) ===',
    String(extractionText == null ? '' : extractionText),
    '',
    '=== PERSONAL INSTRUCTIONS (govern the "personal" section) ===',
    String(personalText == null ? '' : personalText),
  ].join('\n');

  const user = [
    COMBINED_ENVELOPE_SPEC,
    '',
    `Transcript:\n\n${String(transcript == null ? '' : transcript)}`,
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * D6 memo identity: sha256 hex over the assembled prompt material.
 * @param {string} extractionText — effective text of slot 'memory-extraction'
 * @param {string} personalText   — effective text of slot 'personal-learning'
 * @param {object} [opts]         — { spec } test override of the envelope
 *   spec; Step 3 never passes it (the constant is the only spec).
 * @returns {string} sha256 hex digest
 */
function combinedPromptHash(extractionText, personalText, opts = {}) {
  const spec = typeof opts.spec === 'string' ? opts.spec : COMBINED_ENVELOPE_SPEC;
  const material = `${String(extractionText == null ? '' : extractionText)}${HASH_DELIMITER}${String(personalText == null ? '' : personalText)}${HASH_DELIMITER}${spec}`;
  return crypto.createHash('sha256').update(material).digest('hex');
}

module.exports = {
  COMBINED_ENVELOPE_SPEC,
  HASH_DELIMITER,
  buildCombinedMessages,
  combinedPromptHash,
};
