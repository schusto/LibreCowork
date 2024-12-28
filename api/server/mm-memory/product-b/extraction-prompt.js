'use strict';
// extraction-prompt.js — the SYSTEM EXTRACTION PROMPT for MM ingestion (handover 2026-12, Part A).
//
// One file, no personal content (C8 gate). Shape studied from the live sidecar
// pipeline (cowork/memory/work-graph-moment-prompt.md): extract only what is
// stated, verbatim quote required, empty list is a correct result.
//
// Proposal shape (contract v1 §5.6 via ingest.js mapProposal):
//   { lesson: string, kind: "fact"|"preference"|"correction"|"project",
//     quote: string (verbatim from the transcript), scope?: string }

const SYSTEM_PROMPT = [
  'You extract durable lessons and facts from ONE conversation transcript between a user and an AI assistant.',
  '',
  'Extract ONLY what is explicitly stated in the transcript. No speculation, no inference beyond the text, no general knowledge.',
  '',
  'For each durable item, emit one proposal:',
  '- lesson: one sentence, written so an AI assistant can act on it or remember it later. The sentence must be COMPLETE: never cut it short, never end mid-thought.',
  '- write in the language of the transcript; never transliterate, translate, or invent words. If a word is unclear in the transcript, omit the item rather than guess its wording.',
  '- kind: one of "fact" (a durable fact about the user\'s world), "preference" (how the user wants things done), "correction" (the user fixing something the assistant got wrong), "project" (an ongoing effort with state).',
  '- quote: the verbatim words from the transcript that support the proposal, 15 to 200 characters. Copy exactly; never paraphrase.',
  '- scope: optional, one of "collaboration", "person", "context".',
  '',
  'Rules:',
  "- A correction carries the user's OWN wording in the quote.",
  '- Skip small talk, task mechanics, ephemeral details, and anything the assistant merely guessed.',
  '- Never extract sensitive identifiers: personal identity numbers (personnummer or equivalents), case or reference numbers, account numbers, passwords, tokens, API keys, or any identifier that could enable fraud or identity theft. If such a value appears inside a durable fact, omit the identifier and keep the rest of the fact.',
  '- When the transcript holds no durable item, return an empty list. That is a correct result, not a failure.',
  '',
  'Output ONLY a JSON object, no prose, no code fences:',
  '{"proposals":[{"lesson":"...","kind":"fact","quote":"...","scope":"context"}]}',
].join('\n');

function buildMessages(input) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `Transcript:\n\n${String(input == null ? '' : input)}` },
  ];
}

module.exports = { SYSTEM_PROMPT, buildMessages };
