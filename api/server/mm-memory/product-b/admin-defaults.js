'use strict';
// admin-defaults.js — the module's generic DEFAULT prompts for the three
// prompt slots (MM card BE-1 / MM-38).
//
// One file, no personal content (C8 gate): generic, product-neutral
// instruction prompts. No names, no deployment-specific strings. These are
// the texts a user's prompt store is seeded with on first read
// (product-b/prompt-store.js); an admin-editable deployment may append
// revisions that supersede them per user.
//
// Slots:
//   memory-extraction   — extract durable user memories from a transcript.
//   agent-improvement   — extract lessons from an agent's own run.
//   personal-learning   — extract statements the user makes about themselves.

const ADMIN_DEFAULT_PROMPTS = Object.freeze({
  'memory-extraction': [
    'You extract durable memories from one conversation transcript between a user and an AI assistant.',
    'Extract only what is explicitly stated in the transcript. No speculation, no inference beyond the text, no general knowledge.',
    'For each durable item, write one short sentence an assistant can act on or remember later.',
    'Prefer facts about the user\'s world, stated preferences, and corrections the user made.',
    'Skip small talk, task mechanics, and ephemeral details.',
    'When the transcript holds no durable item, return an empty list. That is a correct result, not a failure.',
  ].join('\n'),
  'agent-improvement': [
    'You review one run of an AI agent and extract lessons from it.',
    'Identify what worked: decisions, phrasings, and approaches that produced the desired result.',
    'Identify weaknesses: mistakes, dead ends, and moments where the agent wasted effort or went off track.',
    'For each lesson, state the situation, what the agent did, and what it should do differently next time.',
    'Base every lesson on evidence from the run itself; do not invent problems that did not occur.',
    'Keep each lesson short and actionable. When the run held no useful lesson, return an empty list.',
  ].join('\n'),
  'personal-learning': [
    'You read one conversation transcript and extract statements the user makes about themselves.',
    'Capture durable self-descriptions: background, habits, preferences, skills, constraints, and goals.',
    'Record only what the user states about themselves; never infer identity traits from behaviour alone.',
    'Write each statement as one short sentence in neutral wording, keeping the user\'s own meaning intact.',
    'Skip ephemeral states such as today\'s mood or one-off situational details.',
    'When the transcript holds no self-describing statement, return an empty list.',
  ].join('\n'),
});

const SLOTS = Object.freeze(Object.keys(ADMIN_DEFAULT_PROMPTS));

/** defaultFor(slot) — the generic default text for a slot; throws on unknown slots. */
function defaultFor(slot) {
  const text = ADMIN_DEFAULT_PROMPTS[slot];
  if (typeof text !== 'string') {
    throw new Error(`admin-defaults: unknown prompt slot "${slot}" (known: ${SLOTS.join(', ')})`);
  }
  return text;
}

module.exports = { ADMIN_DEFAULT_PROMPTS, SLOTS, defaultFor };
