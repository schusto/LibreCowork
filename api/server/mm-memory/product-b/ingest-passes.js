'use strict';
// ingest-passes.js — MM card BE-2 / MM-39: the double-loop (agent-improvement)
// and personal-learning ingestion passes.
//
// Semantics ported (NOT copied) from the live sidecar pipeline:
//   mcp/memory/lib/work-graph.js  momentCandidates()  — per-moment lesson
//     extraction over code-detected moments; a lesson is "When attempting
//     <kind of task>, do <this>, because <why>" with a verbatim quote;
//   mcp/memory/lib/work-graph.js  distillPages()      — the fold pass: merge
//     true restatements among accumulated lessons, every untouched bullet
//     survives word for word, an all-or-nothing fold contract;
//   mcp/memory/lib/work-graph.js  tagLedger()         — the baseline
//     sub-pass: one-word concrete/general label per lesson;
//   mcp/memory/lib/person.js      extractPersonStatements() — statements the
//     USER makes about themselves (statement / quote / subject / scope).
//
// PROMPT SOURCES (design decision, MM-39):
//   - The double-loop's moment prompt comes from the MM-38 prompt store slot
//     'agent-improvement' (getEffectiveText + promptHash per user). The
//     distill and baseline prompt texts are SUB-PASS MECHANICS, not
//     user-tunable knobs, and live as module-level constants here
//     (SUB_PASS_PROMPTS). Same reasoning as the live system, which has one
//     owner-editable moment prompt and fixed fold/baseline prompts.
//   - The personal-learning pass takes its prompt from slot
//     'personal-learning'.
//   - Every call passes promptHash into modelLayer.call so verdicts memoise
//     per prompt text (MM-38 mechanism): unchanged prompt => cache hit;
//     an appended revision => new hash => miss.
//
// SIGNAL FILTER (design decision, MM-39): the extraction pass's deterministic
// filter (>=3 user turns, >=60 user chars, not tool-heavy) does NOT apply to
// either new pass. Rationale: agent-improvement reads the AGENT's behaviour,
// which a short user turn cannot carry but a tool-heavy transcript is exactly
// where dead ends show; personal-learning reads the USER's self-statements,
// which can legitimately arrive in a short conversation. Both passes keep a
// minimal deterministic floor instead (at least one substantive user turn),
// so a model call is never spent on a conversation the user barely spoke in.
//
// ZERO-LLM: with no transport (or no model id for a tier) every sub-pass
// returns a disabled verdict; the pass records a reason code and proposes
// nothing. Same discipline as ingest.js proposeLessons.
//
// PERSISTENCE: proposals are contract Proposal objects; the caller persists
// them through the SAME path as the extraction pass (ingest-loop's
// proposalToRow -> store.appendRow: lifecycle=assumption, attested=false,
// deterministic row ids per (conversationId, lesson)).
//
// No personal content anywhere (C8 gate): generic prompts, synthetic
// identifiers only.

// MM-101: shared per-turn content hygiene (same helper as ingest.js).
const hygiene = require('./hygiene.js');

const MAX_LESSONS_PER_PASS = 12; // live MAX_PROPOSALS cap
const MIN_USER_CHARS_PER_TURN = 8; // a user turn carrying a self-statement is never 3 chars
const MIN_USER_TURNS = 1; // the deterministic floor for both new passes

// ── sub-pass prompt constants (mechanics, not user-tunable; see header) ─────

const DISTILL_PROMPT = [
  'You get one page: its name, when it applies, and a numbered list of lessons that have accumulated from many conversations. Your ONLY permitted operation is folding: merging two or more bullets that state the SAME thing into one bullet that carries everything they said together.',
  '',
  'Rules:',
  '- A bullet you do not fold appears in the output UNCHANGED, word for word.',
  '- Fold only true restatements: same claim under same conditions. Different wording, different examples, or overlapping-but-distinct facts are NOT grounds to fold. When unsure, do not fold.',
  '- A folded bullet keeps every distinct element of its sources: conditions, thresholds, numbers, named tools, and negative warnings ("do not X"). Reword it at most once, for clarity; never compress away a fact.',
  '- Never summarize several bullets into a theme sentence. Never drop a fact because another bullet covers the topic area. Never add anything that is not in the lessons.',
  '- The output may be any length up to the number of inputs. Most pages contain few true restatements; returning nearly all bullets unchanged is a CORRECT result, not a failure.',
  '',
  'Output a JSON array of strings only, starting with `[`.',
].join('\n');

const BASELINE_PROMPT = [
  'You get a lesson written for an AI agent, and the moment in a conversation it came from.',
  '',
  'Does the lesson add something beyond a general good-practice rule?',
  '',
  'Answer `concrete` if it names a situation an agent can recognise and a specific action to take there.',
  'Answer `general` if it only restates a rule that would apply almost anywhere (verify first, do not repeat a failing call, read before editing), so that an agent could not tell from the lesson when it applies.',
  '',
  'Reply with exactly one word: concrete or general.',
].join('\n');

// Output-shape gates for the personal-learning pass. The store slot
// 'personal-learning' text is the PRIMARY prompt (MM-38); these gates travel
// with the module as mechanics: the live person prompt's quote/subject/
// persistence rules, de-personalized.
// MM-100: ONE output contract. The transport (transport.js extractJson)
// parses only a {"proposals": [...]} object; the prompt-store seed text
// (prompts/personal-learning.txt) states the same envelope, so the pass and
// the store can never disagree. This constant keeps only the per-item rules
// and the persistence gates, and repeats the envelope once, explicitly.
const PERSONAL_OUTPUT_SHAPE = [
  'Output only a JSON object of the form {"proposals": [...]}, never a bare array.',
  'Each item: {"statement": "<complete sentence, readable cold>", "quote": "<verbatim fragment of one user turn, 15 to 200 characters>", "subject": "<short durable noun phrase naming what the fact is about>", "scope": "person"|"context", "context_note": "<what makes this true / when it could change, or empty>"}',
  '',
  'Rules:',
  '- Quote the USER verbatim; a fact the assistant inferred is not a statement.',
  '- Readable cold: the entry is read weeks later without the conversation; no dangling references.',
  '- The persistence test: could this still be true in two weeks? If not, it is not an entry.',
  '- Ongoing task status is not knowledge; never store it.',
  '- When nothing qualifies, output {"proposals": []}. That is a correct result, not a failure.',
].join('\n');

// MM-142: the topic-naming sub-pass. The agent-improvement pass previously
// hardcoded entity_hint.name='agent-improvement' and rode the concrete/general
// LABEL in entity_hint.subject, so every lesson from every conversation landed
// on ONE bucket slug (the 62-fact sink). This sub-pass asks the model for a
// short durable topic noun phrase per lesson; the pass then derives the slug
// from it (proposalToRow's MM-141 stable-slug rule takes effect automatically:
// a real subject slugifies without the batch/lesson hash). The baseline label
// keeps its own meaning and moves out of the subject slot (entity.baseline).
const TOPIC_PROMPT = [
  'You get one lesson written for an AI agent.',
  '',
  'Name its TOPIC: the specific situation or tool area the lesson is about, as a short durable noun phrase (2 to 5 words).',
  '',
  'Rules:',
  '- Name the topic, not the lesson. "edit_file exact-match failures", not "verify state before editing".',
  '- Reuse the same phrase for lessons about the same situation, so they group on one page.',
  '- Never name the conversation, the user, or a one-off incident. The phrase must stay true for the next lesson on this topic.',
  '- Lowercase, no trailing punctuation.',
  '',
  'Reply with exactly one line: the noun phrase.',
].join('\n');

const SUB_PASS_PROMPTS = Object.freeze({
  distill: DISTILL_PROMPT,
  baseline: BASELINE_PROMPT,
  topic: TOPIC_PROMPT,
});

// ── deterministic helpers (pure; exported for tests) ────────────────────────

// MM-107: NFC-normalize here, at the shared helper. Transcripts may store
// decomposed forms (NFD: 'a' + U+0308) while the model re-emits precomposed
// (NFC: U+00E4); every consumer of clean() (quote gate, excerpt shaping,
// lesson shaping, transcript shaping) is safe under NFC, the canonical
// display form. One normalization point beats patching each gate.
function clean(s) {
  return String(s == null ? '' : s)
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');
}

function isToolOutput(text) {
  const t = String(text || '').trimStart();
  return t.startsWith('{') || t.startsWith('[{');
}

/** Deterministic floor for the new passes (see header: signal-filter decision). */
function passSignalFilter(turns, opts = {}) {
  // MM-101: the floor measures CLEANED text (paste/over-cap turns carry
  // their omission marker), never raw pasted logs.
  const userTurns = turns.filter((t) => t.role === 'user' && t.content && t.content.trim());
  const substantive = userTurns.filter(
    (t) => hygiene.cleanTurn(t.content, opts).trim().length >= MIN_USER_CHARS_PER_TURN,
  );
  if (substantive.length < MIN_USER_TURNS) {
    return {
      skip: true,
      reason: `too few substantive user turns (${substantive.length} < ${MIN_USER_TURNS})`,
    };
  }
  return { skip: false, reason: '' };
}

/**
 * Code-detected moments in a shaped transcript, generalized from the live
 * momentsFromBlock(): the live version parses a sidecar-specific H-line
 * format that does not exist here, so the deterministic stand-ins are
 * (a) a tool-output run by the agent (>= 2 consecutive tool-ish agent turns)
 * and (b) a repeated user correction (>= 2 user turns starting with a
 * correction marker). Each moment carries an excerpt of the turns around it.
 */
const CORRECTION_MARKERS =
  /^(no,|nope|that is wrong|that's wrong|wrong[,:]|incorrect|you missed|you forgot|again[,:]|i already (said|told)|stop|not what i)/i;

function momentsFromTurns(turns) {
  const out = [];
  // (a) tool-output runs
  let runStart = -1;
  for (let i = 0; i <= turns.length; i++) {
    const t = turns[i];
    const toolish = !!t && t.role === 'agent' && isToolOutput(t.content);
    if (toolish && runStart === -1) runStart = i;
    if (!toolish && runStart !== -1) {
      if (i - runStart >= 2) {
        const lo = Math.max(0, runStart - 1),
          hi = Math.min(turns.length - 1, i);
        out.push({
          note: `tool_loop agent turns ${runStart + 1}-${i} are raw tool output`,
          excerpt: excerptOf(turns, lo, hi),
        });
      }
      runStart = -1;
    }
  }
  // (b) repeated user corrections
  const correctionIdx = [];
  turns.forEach((t, i) => {
    if (t.role === 'user' && t.content && CORRECTION_MARKERS.test(t.content.trim()))
      correctionIdx.push(i);
  });
  if (correctionIdx.length >= 2) {
    const lo = Math.max(0, correctionIdx[0] - 1);
    const hi = Math.min(turns.length - 1, correctionIdx[correctionIdx.length - 1] + 1);
    out.push({
      note: `repeated_correction user corrected the agent ${correctionIdx.length} times`,
      excerpt: excerptOf(turns, lo, hi),
    });
  }
  return out.slice(0, 5); // live MAX_MOMENTS cap
}

function excerptOf(turns, lo, hi) {
  return turns
    .slice(lo, hi + 1)
    .map((t) => `[${t.role === 'user' ? 'User' : 'Agent'}]: ${clean(t.content)}`)
    .join('\n')
    .slice(0, 2200); // live excerpt cap
}

/** True when `quote` appears verbatim in any user turn of the conversation. */
function userQuoteOk(quote, turns) {
  const q = clean(quote);
  if (!q || q.length < 15 || q.length > 200) return false;
  return turns.some((t) => t.role === 'user' && clean(t.content).includes(q));
}

function parseJsonArray(raw) {
  const txt = String(raw == null ? '' : raw)
    .replace(/```[a-z]*\n?/gi, '')
    .trim();
  const start = txt.indexOf('[');
  if (start === -1) return null;
  // Cut back to the last complete object, then close the array (live
  // parseJsonArray behaviour: recover complete entries from a truncated tail).
  let depth = 0,
    inStr = false,
    esc = false,
    end = -1;
  for (let i = start; i < txt.length; i++) {
    const c = txt[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') {
      depth++;
      if (depth === 1) end = i;
    } else if (c === '}') {
      depth--;
      if (depth === 0) end = i;
    } else if (c === ']' && depth === 0) {
      end = -2;
      break;
    }
  }
  let slice;
  if (end === -2) {
    slice = txt.slice(start);
  } else if (end >= 0) {
    slice = txt.slice(start, end + 1) + ']';
  } else {
    slice = null;
  }
  if (!slice) return null;
  try {
    const v = JSON.parse(slice);
    return Array.isArray(v) ? v : null;
  } catch (_) {
    return null;
  }
}

// ── verdict parsing ─────────────────────────────────────────────────────────

/** A transport verdict's proposals -> array of objects (lessons/statements). */
function verdictLessons(verdict) {
  if (!verdict || !Array.isArray(verdict.proposals)) return [];
  return verdict.proposals
    .filter((p) => p && typeof p === 'object' && clean(p.lesson || p.statement))
    .slice(0, MAX_LESSONS_PER_PASS)
    .map((p) => ({ ...p, lesson: clean(p.lesson || p.statement), quote: clean(p.quote) }));
}

/** Distill answer: array of strings, fold contract applied all-or-nothing. */
function parseFoldAnswer(raw, inputLessons) {
  const parsed = parseJsonArray(raw);
  if (!parsed) return null;
  const out = parsed.map(clean).filter((t) => t.length > 20);
  // Fold contract (live work-graph.js foldContract, token-overlap coverage
  // generalized to word overlap): no more outputs than inputs, every input
  // covered by some output, every output grounded in some input.
  if (out.length > inputLessons.length) return null;
  const overlap = (a, b) => {
    const sa = new Set(
      a
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 3),
    );
    const sb = new Set(
      b
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 3),
    );
    let n = 0;
    for (const w of sa) if (sb.has(w)) n++;
    return sa.size ? n / sa.size : 0;
  };
  const COVER = 0.4;
  const uncovered = inputLessons.filter(
    (l) => !out.some((o) => overlap(l, o) >= COVER || overlap(o, l) >= COVER),
  );
  if (uncovered.length) return null;
  const ungrounded = out.filter(
    (o) => !inputLessons.some((l) => overlap(l, o) >= COVER || overlap(o, l) >= COVER),
  );
  if (ungrounded.length) return null;
  return out;
}

/** Baseline answer: exactly one word, concrete or general, else null. */
function parseBaselineAnswer(raw) {
  const t = String(raw == null ? '' : raw)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .toLowerCase();
  if (t.startsWith('concrete')) return 'concrete';
  if (t.startsWith('general')) return 'general';
  return null;
}

/** MM-142: topic answer -> clean noun phrase, or null when unusable. */
function parseTopicAnswer(raw) {
  const t = String(raw == null ? '' : raw)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 60);
  return t.length >= 3 ? t.toLowerCase() : null;
}

/** Extract the raw answer text from a verdict (string proposal or text field). */
function verdictText(verdict) {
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

// ── pass factories ──────────────────────────────────────────────────────────

/**
 * createAgentImprovementPass({ promptStore }) -> pass
 *
 * pass.run({ userId, conversationId, turns, modelLayer }) ->
 *   { proposals: [contract Proposal], reasons: [{ phase, reason }], moments: n }
 *
 * Sequencing (live system): moment extraction per code-detected moment
 * (candidates with a verbatim quote gate), then the baseline label per
 * candidate. The distill sub-pass is NOT per conversation: the live distill
 * runs over accumulated PAGES nightly (distillPages), so it is exposed as
 * runDistillSubPass() for the caller over a lesson set, not folded into the
 * per-conversation run. The label rides in entity_hint.subject (the
 * contract's free-text slot); proposals stay lifecycle=assumption downstream.
 */
function createAgentImprovementPass({ promptStore } = {}) {
  if (
    !promptStore ||
    typeof promptStore.getEffectiveText !== 'function' ||
    typeof promptStore.promptHash !== 'function'
  ) {
    throw new Error(
      'ingest-passes: agent-improvement pass requires a promptStore with getEffectiveText + promptHash',
    );
  }

  async function run({ userId, _conversationId, turns, modelLayer }) {
    if (!modelLayer || typeof modelLayer.call !== 'function') {
      throw new Error('agent-improvement: modelLayer with a call() method is required');
    }
    const result = { proposals: [], reasons: [], moments: 0 };

    const filter = passSignalFilter(turns);
    if (filter.skip) {
      result.reasons.push({ phase: 'moment', reason: filter.reason });
      return result;
    }

    // MM-89: the moment tier's call carries the agent-improvement slot text
    // itself (not only its hash): the prompt-store's effective text travels
    // with every moment call, so the transport input is the real prompt.
    const momentPromptText = await promptStore.getEffectiveText(userId, 'agent-improvement');
    const promptHash = await promptStore.promptHash(userId, 'agent-improvement');

    const moments = momentsFromTurns(turns);
    result.moments = moments.length;
    if (!moments.length) {
      result.reasons.push({ phase: 'moment', reason: 'no-code-detected-moments' });
      return result;
    }

    // Phase 1: moment extraction (one call per moment).
    const candidates = [];
    for (const m of moments) {
      const input = `${momentPromptText}\n\nMOMENT: ${m.note}\n\nEXCERPT\n${m.excerpt}`;
      const { verdict } = await modelLayer.call('moment', { input, userId, promptHash });
      if (verdict && verdict.disabled) {
        result.reasons.push({ phase: 'moment', reason: verdict.reason || 'zero-llm-no-transport' });
        continue;
      }
      if (verdict && verdict.skipped) {
        result.reasons.push({ phase: 'moment', reason: verdict.reason });
        continue;
      }
      for (const l of verdictLessons(verdict)) {
        if (!userQuoteOk(l.quote, turns)) continue; // quote gate: the user must have said it
        candidates.push({ lesson: l.lesson, quote: l.quote });
      }
    }
    if (!candidates.length) {
      if (!result.reasons.some((r) => r.phase === 'moment')) {
        result.reasons.push({ phase: 'moment', reason: 'no-verified-lesson-candidates' });
      }
      return result;
    }

    // Phase 2: baseline labelling (concrete/general per candidate).
    // MM-142: PLUS topic naming (one extra call per candidate). The topic
    // rides entity_hint.subject so proposalToRow's stable-slug rule files the
    // lesson under its topic; the baseline label moves to entity.baseline
    // (the subject slot was carrying it, which made every lesson look like a
    // 'concrete'/'general' subject and piled them all on one bucket slug).
    // A missing/unusable topic falls back to the old bucket name (no worse
    // than pre-MM-142; the row still lands somewhere deterministic).
    for (const c of candidates) {
      // MM-89: the baseline tier's call carries the concrete/general rule
      // (SUB_PASS_PROMPTS.baseline) with the call, not only in the module.
      const input = `${SUB_PASS_PROMPTS.baseline}\n\nLESSON: ${c.lesson}\n\nMOMENT:\n${c.quote}`;
      const { verdict } = await modelLayer.call('baseline', { input, userId, promptHash });
      let label = parseBaselineAnswer(verdictText(verdict));
      if (!label) {
        result.reasons.push({ phase: 'baseline', reason: 'baseline-unlabelled' });
        label = 'disputed';
      }
      let topic = null;
      try {
        const tInput = `${SUB_PASS_PROMPTS.topic}\n\nLESSON: ${c.lesson}`;
        // modelLayer.call returns { verdict, cached, key }; destructure the
        // inner verdict exactly like the baseline call above does.
        const { verdict: tVerdict } = await modelLayer.call('topic', {
          input: tInput,
          userId,
          promptHash,
        });
        if (tVerdict && !tVerdict.disabled && !tVerdict.skipped)
          topic = parseTopicAnswer(verdictText(tVerdict));
      } catch (_) {
        /* topic naming is best-effort: a failure keeps the bucket fallback */
      }
      if (!topic) result.reasons.push({ phase: 'topic', reason: 'topic-unlabelled' });
      const hint = {
        name: topic || 'agent-improvement',
        type: 'task-type',
        scope: 'collaboration',
      };
      if (topic) hint.subject = topic;
      const proposal = {
        lesson: c.lesson,
        quote: c.quote,
        verification_status: 'unverified',
        provenance: { type: 'inferred' },
        entity_hint: hint,
      };
      // The baseline label rides additively (contract Proposal entity_hint is
      // free-form beyond the named fields); proposalToRow copies subject only,
      // so the label is carried on the proposal for consumers that want it.
      proposal.baseline_label = label;
      result.proposals.push(proposal);
    }
    return result;
  }

  return { run, _prompts: SUB_PASS_PROMPTS };
}

/**
 * createPersonalLearningPass({ promptStore, store? }) -> pass
 *
 * store (MM-161f, OPTIONAL): the ledger store for the existing-subject
 * catalogue (entity-context.js subjectCatalogue), appended to the prompt at
 * call time. Absent => no catalogue (the prompt instruction stands alone).
 *
 * pass.run({ userId, conversationId, turns, modelLayer }) ->
 *   { proposals: [contract Proposal], reasons: [{ phase, reason }] }
 *
 * One call on the 'personal' tier over the shaped transcript. The prompt is
 * the store's 'personal-learning' text plus the output-shape gates; the
 * verdict's proposals are statement objects { statement, quote, subject,
 * scope }; each becomes a contract Proposal whose lesson is the statement,
 * quote verbatim, entity_hint { name: subject, type: 'fact', scope }.
 */
function createPersonalLearningPass({ promptStore, maxTurnChars, store } = {}) {
  if (
    !promptStore ||
    typeof promptStore.getEffectiveText !== 'function' ||
    typeof promptStore.promptHash !== 'function'
  ) {
    throw new Error(
      'ingest-passes: personal-learning pass requires a promptStore with getEffectiveText + promptHash',
    );
  }
  // MM-101: hard per-turn cap for the transcript (default 8,000 chars).
  const hygieneOpts = {
    maxTurnChars:
      Number.isFinite(maxTurnChars) && maxTurnChars > 0
        ? maxTurnChars
        : hygiene.DEFAULT_MAX_TURN_CHARS,
  };

  async function run({ userId, _conversationId, turns, modelLayer }) {
    if (!modelLayer || typeof modelLayer.call !== 'function') {
      throw new Error('personal-learning: modelLayer with a call() method is required');
    }
    const result = { proposals: [], reasons: [] };

    // MM-101: per-turn hygiene BEFORE the filter and the transcript: the
    // model sees markers, not pasted logs; the quote gate checks cleaned
    // turns, so a quote can never come from a paste.
    const cleanedTurns = turns.map((t) => ({
      ...t,
      content: hygiene.cleanTurn(t.content, hygieneOpts),
    }));

    const filter = passSignalFilter(cleanedTurns, hygieneOpts);
    if (filter.skip) {
      result.reasons.push({ phase: 'personal', reason: filter.reason });
      return result;
    }

    const promptText = await promptStore.getEffectiveText(userId, 'personal-learning');
    const promptHash = await promptStore.promptHash(userId, 'personal-learning');
    const shaped = cleanedTurns
      .map((t) => `[${t.role === 'user' ? 'User' : 'Agent'}]: ${clean(t.content)}`)
      .join('\n');
    // MM-161f: the existing-subject catalogue (design §4.6) appended after
    // the instructions — the prompt's "A section ## EXISTING SUBJECTS is
    // appended after these instructions" made true. Per-conversation data:
    // it rides in the shaped input (the memo key), never in the promptHash.
    // Read-only over the injected store; no store => no catalogue (the
    // prompt instruction stands alone; nothing is fabricated).
    let subjectCatalogueText = '';
    if (store && typeof store.listRows === 'function') {
      try {
        const { subjectCatalogue } = require('./entity-context.js');
        subjectCatalogueText = await subjectCatalogue(store, userId);
      } catch (_) {
        subjectCatalogueText = ''; // conservative: a failed read feeds nothing
      }
    }
    const input = `${promptText}\n\n${PERSONAL_OUTPUT_SHAPE}${subjectCatalogueText}\n\nTranscript:\n\n${shaped}`;

    const { verdict } = await modelLayer.call('personal', { input, userId, promptHash });
    if (verdict && verdict.disabled) {
      result.reasons.push({ phase: 'personal', reason: verdict.reason || 'zero-llm-no-transport' });
      return result;
    }
    if (verdict && verdict.skipped) {
      result.reasons.push({ phase: 'personal', reason: verdict.reason });
      return result;
    }
    if (!Array.isArray(verdict.proposals) || !verdict.proposals.length) {
      result.reasons.push({ phase: 'personal', reason: 'no-self-statements-returned' });
      return result;
    }
    for (const p of verdict.proposals.slice(0, MAX_LESSONS_PER_PASS)) {
      if (!p || typeof p !== 'object') continue;
      const statement = clean(p.statement != null ? p.statement : p.lesson);
      const quote = clean(p.quote);
      const subject = clean(p.subject);
      if (!statement || statement.length < 8) {
        result.reasons.push({ phase: 'personal', reason: 'malformed:no-statement' });
        continue;
      }
      if (!subject) {
        result.reasons.push({ phase: 'personal', reason: 'malformed:no-subject' });
        continue;
      }
      if (!userQuoteOk(quote, cleanedTurns)) {
        result.reasons.push({ phase: 'personal', reason: 'malformed:quote-not-in-user-turns' });
        continue;
      }
      const scope = p.scope === 'context' ? 'context' : 'person';
      result.proposals.push({
        lesson: statement,
        quote,
        verification_status: 'unverified',
        provenance: { type: 'inferred' },
        entity_hint: { name: subject, type: 'fact', scope },
      });
    }
    return result;
  }

  return { run, _prompts: SUB_PASS_PROMPTS, _outputShape: PERSONAL_OUTPUT_SHAPE };
}

/**
 * runDistillSubPass({ userId, lessons, modelLayer, promptHash }) — the fold
 * pass over a lesson set (live distillPages semantics). Returns
 * { lessons, reason }. A contract violation or parse failure keeps the input
 * lessons unchanged (all-or-nothing, live discipline).
 */
async function runDistillSubPass({ userId, lessons, modelLayer, promptHash }) {
  const inputLessons = Array.isArray(lessons) ? lessons.slice() : [];
  const out = { lessons: inputLessons.slice(), reason: null };
  if (!modelLayer || typeof modelLayer.call !== 'function') {
    out.reason = 'no model layer';
    return out;
  }
  if (inputLessons.length < 2) {
    out.reason = 'fewer than two lessons: nothing to fold';
    return out;
  }
  // MM-89: the distill tier's call carries the fold rule
  // (SUB_PASS_PROMPTS.distill) with the call, not only in the module.
  const input = `${SUB_PASS_PROMPTS.distill}\n\nLESSONS\n${inputLessons.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
  const { verdict } = await modelLayer.call('distill', { input, userId, promptHash });
  if (verdict && verdict.disabled) {
    out.reason = verdict.reason || 'zero-llm-no-transport';
    return out;
  }
  if (verdict && verdict.skipped) {
    out.reason = verdict.reason;
    return out;
  }
  const raw = verdictText(verdict);
  const folded = parseFoldAnswer(raw, inputLessons);
  if (!folded) {
    out.reason = 'fold-contract-refused (input lessons kept)';
    return out;
  }
  const before = inputLessons.length;
  out.lessons = folded;
  out.reason = folded.length === before ? 'nothing-folded' : `folded ${before} -> ${folded.length}`;
  return out;
}

module.exports = {
  createAgentImprovementPass,
  createPersonalLearningPass,
  runDistillSubPass,
  SUB_PASS_PROMPTS,
  PERSONAL_OUTPUT_SHAPE,
  // Pure helpers, exported for tests:
  _passSignalFilter: passSignalFilter,
  _hygiene: hygiene,
  _momentsFromTurns: momentsFromTurns,
  _userQuoteOk: userQuoteOk,
  _parseJsonArray: parseJsonArray,
  _parseFoldAnswer: parseFoldAnswer,
  _parseBaselineAnswer: parseBaselineAnswer,
  _parseTopicAnswer: parseTopicAnswer,
};
