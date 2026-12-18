'use strict';
// admin-defaults.js — the module's generic DEFAULT prompts for the three
// prompt slots (MM card BE-1 / MM-38; MM card BE-6 / MM-44 moved the texts
// out of this file into prompts/*.txt).
//
// The default texts live in product-b/prompts/:
//   memory-extraction.txt, agent-improvement.txt, personal-learning.txt,
//   link-judge.txt
// One file per slot, generic and product-neutral (C8 gate): no names, no
// deployment-specific strings. These are the texts a user's prompt store is
// seeded with on first read (product-b/prompt-store.js); an admin-editable
// deployment may append revisions that supersede them per user (revisions
// stay in Mongo and are untouched by this module).
//
// Slots:
//   memory-extraction   — extract durable user memories from a transcript.
//   agent-improvement   — extract lessons from an agent's own run.
//   personal-learning   — extract statements the user makes about themselves.
//   link-judge          — approve/reject borderline page pairs (MM-90, the
//                         link-growth LLM judge; prerequisite for MM-70).
//   skill-promotion     — draft SKILL.md candidates from mature task-type
//                         pages (MM-131; port of the old skill-promotion
//                         Phase 6 prompt).
//
// PRECEDENCE (BE-6): a non-empty override string passed as
// loadDefaults({ overrides }) — the memory.mm.prompts section of
// librechat.yaml, plumbed through by routes/mm-memory.js — WINS over the
// file default for that slot. An absent, empty or whitespace-only override
// falls through to the file. Missing or empty prompt FILES throw loudly at
// load, naming the file; a silent empty prompt is never acceptable.

const fs = require('fs');
const path = require('path');

const PROMPTS_DIR = path.join(__dirname, 'prompts');
const SLOTS = Object.freeze([
  'memory-extraction',
  'agent-improvement',
  'personal-learning',
  'link-judge',
  'skill-promotion', // MM-131: the skill-draft writer slot
]);

/**
 * loadDefaults({ promptsDir?, overrides? }) — read the three slot defaults
 * from <promptsDir>/<slot>.txt (default: product-b/prompts/), then apply
 * per-slot config overrides (non-empty strings win; see precedence note
 * above). Synchronous; throws naming the file when one is missing or empty.
 */
function loadDefaults(opts) {
  const o = opts || {};
  const dir = o.promptsDir || PROMPTS_DIR;
  const overrides = o.overrides || {};
  const out = {};
  for (const slot of SLOTS) {
    const file = path.join(dir, `${slot}.txt`);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      throw new Error(
        `admin-defaults: default prompt file missing: ${file} (${e.code || e.message})`,
      );
    }
    if (text.trim().length === 0) {
      throw new Error(
        `admin-defaults: default prompt file is empty: ${file} ` +
          '(a silent empty prompt is never acceptable)',
      );
    }
    const override = overrides[slot];
    out[slot] = typeof override === 'string' && override.trim().length > 0 ? override : text;
  }
  return Object.freeze(out);
}

// Module-level load of the shipped files, cached. ADMIN_DEFAULT_PROMPTS is
// the frozen file-defaults snapshot; consumers that need per-deployment
// overrides call loadDefaults({ overrides }) instead.
let _cache = null;
function cachedDefaults() {
  if (!_cache) _cache = loadDefaults();
  return _cache;
}
/** clearCache() — drop the cached load (tests that swap prompt files). */
function clearCache() {
  _cache = null;
}

const ADMIN_DEFAULT_PROMPTS = Object.freeze(Object.assign({}, cachedDefaults()));

/** defaultFor(slot) — the generic default text for a slot; throws on unknown slots. */
function defaultFor(slot) {
  const text = ADMIN_DEFAULT_PROMPTS[slot];
  if (typeof text !== 'string') {
    throw new Error(`admin-defaults: unknown prompt slot "${slot}" (known: ${SLOTS.join(', ')})`);
  }
  return text;
}

module.exports = { ADMIN_DEFAULT_PROMPTS, SLOTS, defaultFor, loadDefaults, clearCache };
