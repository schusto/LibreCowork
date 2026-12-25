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

// MM-161: the SYSTEM_PROMPT mirrors the original work-graph-prompt.md output
// shape: a bare JSON array of NAMED ENTITIES, each carrying a retrospective
// array of lessons. The transport flattens each entity to one proposal per
// retrospective lesson (entity_hint carries name/type/slug/applies_when/
// keywords). The MM-149 completeness + language rules are kept verbatim; the
// old flat {"proposals":[...]} shape is still accepted by the transport
// (additive), so a model answering in the old shape keeps working.
const SYSTEM_PROMPT = [
  'You extract durable METHOD LESSONS from ONE conversation transcript between a user and an AI assistant.',
  'You are a learning expert, focusing on double-loop learning: what can be learned about the task at hand and how to carry out similar tasks better.',
  '',
  'Extract ONLY what is explicitly stated in the transcript. No speculation, no inference beyond the text, no general knowledge.',
  '',
  'Look for moments where the way the assistant worked could be improved, or a path that worked after a dead end, or a workflow worth repeating. Write a lesson that would make a DIFFERENT assistant work better on a similar or related situation.',
  'Write every lesson as a pattern: "When attempting <kind of task>, do <this>, because <why>". Lessons, not logs: no dates, file names, numbers or what happened in this conversation.',
  'THE PERSISTENCE TEST: would this lesson change how an assistant behaves on a different task next month? A finding naming one file, one project\'s internal name, or one conversation\'s artifact fails. Most conversations have no such moment: an empty result is a correct result, not a failure.',
  '',
  'Group lessons under a recurring method (an entity) with a broad name. Reuse an existing entity from the list when its name and "applies when" fit; use its exact slug. Invent a new entity only when nothing on the list is a reasonable match.',
  '',
  'Every lesson is a COMPLETE sentence: never cut it short, never end mid-thought.',
  'Write in the language of the transcript; never transliterate, translate, or invent words. If a word is unclear in the transcript, omit the item rather than guess its wording.',
  'quote: the verbatim words from the transcript that support the lesson, 15 to 200 characters. Copy exactly; never paraphrase. A lesson without a quote is allowed (it stays unverified).',
  '',
  'Never extract sensitive identifiers: personal identity numbers (personnummer or equivalents), case or reference numbers, account numbers, passwords, tokens, API keys, or any identifier that could enable fraud or identity theft. If such a value appears inside a durable fact, omit the identifier and keep the rest of the fact.',
  '',
  'Output ONLY a JSON array, no prose, no code fences:',
  '[{"name":"<broad method name>","type":"task-type","slug":"<slugified-name>","applies_when":"<the situation this applies to>","keywords":["<keyword>"],"retrospective":[{"lesson":"<the pattern sentence>","quote":"<verbatim transcript words>"}]}]',
].join('\n');

function buildMessages(input) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `Transcript:\n\n${String(input == null ? '' : input)}` },
  ];
}

module.exports = { SYSTEM_PROMPT, buildMessages };
