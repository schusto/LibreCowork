'use strict';
// evidence-gate.js — MM-161e: the EVIDENCE GATES port (design doc
// 2026-12-25-mm-161-extraction-core-rewrite.md §2.5 / §4.5).
//
// The original memory MCP (mcp/memory/lib/work-graph.js) verifies every
// extracted lesson BEFORE it becomes a row:
//   verifyEvidence (:654) — keeps only items whose quote occurs verbatim in
//     the transcript the model was shown; drops log-shaped lessons; drops
//     lessons about the work graph itself; drops subject_free:false items.
//   makeQuoteCheck (:630) — normalized verbatim containment over the WHOLE
//     transcript. Method lessons may be proven by ANY turn: the port's
//     extraction prompt asks for "exact words from a U or A line".
//   makeUserQuoteCheck (:643) — the same containment over USER turns only.
//     Person statements must be proven by something the owner actually
//     said: an agent turn echoing web content must not launder that text
//     into the person store (2026-11 review item 8).
//   logShape (:617) — a lesson is a general rule, not a record of what
//     happened. Text carrying a date, file name, URL, issue number, bare
//     number or incident wording is a log; it is rejected.
//
// RELATIONSHIP TO THE PORT'S EXISTING GATES (do not duplicate):
//   - ingest-passes.js _userQuoteOk keeps gating the PERSONAL sections and
//     the agent-improvement pass (unchanged behavior, untouched here);
//   - transport.js mm149LooksTruncated keeps gating sentence completeness;
//   - the MM-143 user-turn quote gate in ingest-loop.js is REPLACED on the
//     EXTRACTION paths by quoteMode:'user' here: one quote gate per
//     extraction proposal, never double-gated. This gate is a superset of
//     the MM-143 gate (same normalized containment, plus the log-shape,
//     self-referential and subject_free rules). The MM-143 UNQUOTED-LESSON
//     ruling stands: a quoted proposal must verify; an unquoted one is kept
//     (provenance 'inferred', attested=false via proposalToRow).
//
// DEFERRAL (design §4.5): momentCandidates (work-graph.js:799), the
// focused pre-pass over code-detected moments, is OPTIONAL and DEFERRED.
// Not ported here; the main extraction is asked to find lessons directly.
//
// PURE: no db access, no model calls, no throws. A gate that is unsure
// drops with a visible reason; nothing passes silently.
//
// No personal content anywhere (C8 gate): synthetic fixtures only.

// ── normalization (the original's normQuote, work-graph.js:628) ─────────────
// Markdown bold markers and quote characters are stripped, whitespace
// collapsed, lowercased. The model re-emits quotes with typographic quotes
// and bold markers; the transcript does not carry them.
function normQuote(s) {
  return String(s || '')
    .replace(/\*\*/g, '')
    .replace(/[\u201C\u201D"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// ── Lessons, not logs (the original's logShape, work-graph.js:603-624) ──────
// A lesson is a general rule, not a record of what happened. Text that
// carries dates, file names, URLs, issue numbers, bare numbers or incident
// wording is a log; it is rejected (Hermes Agent applies the same rule).
// The port has no personal.js overlay: the original's neutral default
// provenanceName ("the user") is inlined, per the original's own default.
const LOG_SHAPED = Object.freeze([
  [/\b\d{4}-\d{2}-\d{2}\b/, 'date'],
  [
    /(^|[\s`'"(])[\w./-]+\.(md|js|ts|py|json|yml|yaml|sh|txt|pptx|docx|xlsx|csv|pdf)\b/i,
    'file name',
  ],
  [/https?:\/\//i, 'URL'],
  [/#\d{2,}\b/, 'issue number'],
  [/\b\d{3,}\b/, 'number'],
  [
    /\b(in this (conversation|session|chat)|earlier today|yesterday|last (week|time)|the user said|the user said)\b/i,
    'incident wording',
  ],
]);

/** Name of the first log-shaped feature in `text`, or null. */
function logShape(text) {
  const t = String(text || '');
  for (const [re, name] of LOG_SHAPED) if (re.test(t)) return name;
  return null;
}

// ── lessons about the memory system itself (the original's aboutGraph) ──────
// A lesson about the work graph ("ignore it", "do not consult it") is
// feedback about the graph, not a working method; storing it would teach
// agents to skip the graph. The port's memory system IS the work graph.
function aboutMemorySystem(text) {
  return /\bwork[- ]?graph\b/i.test(String(text || ''));
}

// ── quote checks (the original's makeQuoteCheck / makeUserQuoteCheck) ───────
// The port's turns arrive in TWO shapes: the loop's { role, content }
// objects (cleanedTurns / convTurns) and the ingestion batch's contract
// turns { role, text } (ingest.js proposeLessons). Both are read here so
// the gate works on either without the caller reshaping. NFC normalization
// is NOT re-applied: the turns reaching the gate are already
// hygiene-cleaned, and the port's MM-107 discipline normalizes at the
// shared clean() helper upstream.
// The 15-char floor matches both the original (>= 15) and the port's
// _userQuoteOk; the original has no upper bound, the port's extraction
// prompt asks for 15-200 chars, so a > 200 char quote fails as malformed
// (conservative: a quote that long is a paste, not evidence).

function turnText(t) {
  if (!t || typeof t !== 'object') return '';
  if (typeof t.content === 'string') return t.content;
  if (typeof t.text === 'string') return t.text;
  return '';
}

function makeQuoteCheck(turns) {
  const hay = normQuote((Array.isArray(turns) ? turns : []).map(turnText).join('\n'));
  return (q) => {
    const n = normQuote(q);
    return n.length >= 15 && n.length <= 200 && hay.includes(n);
  };
}

function makeUserQuoteCheck(turns) {
  const hay = normQuote(
    (Array.isArray(turns) ? turns : [])
      .filter((t) => t && t.role === 'user')
      .map(turnText)
      .join('\n'),
  );
  return (q) => {
    const n = normQuote(q);
    return n.length >= 15 && n.length <= 200 && hay.includes(n);
  };
}

// ── the gate ─────────────────────────────────────────────────────────────────

/**
 * verifyExtractionEvidence({ proposals, turns, quoteMode? })
 *   -> { kept: [{ proposal, reason? }], dropped: [{ proposal, reason }], reasons: [{ reason }] }
 *
 * Runs over FLATTENED extraction proposals (transport output / mapProposal
 * output: { lesson, quote?, subject_free?, entity_hint?, ... }) BEFORE they
 * become rows. Pure: no db, no model, no throws.
 *
 * Rules (the original's verifyEvidence, adapted to the port's shapes):
 *   - a proposal without usable lesson text is dropped (malformed:no-lesson);
 *   - subject_free === false is dropped (malformed:subject-not-free): the
 *     lesson can only be stated with subject words, a preference not a
 *     method;
 *   - a log-shaped lesson is dropped (malformed:log-shaped:<shape>);
 *   - a lesson about the memory system itself is dropped
 *     (malformed:self-referential);
 *   - a proposal WITH a quote must have it verbatim in the transcript:
 *     quoteMode 'any' (default, the original's makeQuoteCheck: method
 *     lessons may be proven by any turn) or 'user' (makeUserQuoteCheck:
 *     USER turns only, no laundering). Reasons:
 *     malformed:quote-not-in-transcript / malformed:quote-not-in-user-turns;
 *   - a proposal WITHOUT a quote passes unchanged (the MM-143
 *     unquoted-lesson ruling: kept as provenance 'inferred', attested=false
 *     via proposalToRow; never attested at ingestion).
 *
 * The drop order is deterministic (subject_free, then shape, then
 * self-referential, then quote) so a replayed run produces the same
 * reasons in the same order.
 */
function verifyExtractionEvidence(opts = {}) {
  const proposals = Array.isArray(opts.proposals) ? opts.proposals : [];
  const turns = Array.isArray(opts.turns) ? opts.turns : [];
  const quoteMode = opts.quoteMode === 'user' ? 'user' : 'any';
  const ok = quoteMode === 'user' ? makeUserQuoteCheck(turns) : makeQuoteCheck(turns);
  const quoteReason =
    quoteMode === 'user'
      ? 'malformed:quote-not-in-user-turns'
      : 'malformed:quote-not-in-transcript';
  const kept = [];
  const dropped = [];
  for (const p of proposals) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      dropped.push({ proposal: p, reason: 'malformed:no-lesson' });
      continue;
    }
    const lesson = typeof p.lesson === 'string' ? p.lesson.trim() : '';
    if (!lesson) {
      dropped.push({ proposal: p, reason: 'malformed:no-lesson' });
      continue;
    }
    // subject_free === false: the lesson can only be stated with subject
    // words, a preference not a method (original's verifyEvidence).
    if (p.subject_free === false) {
      dropped.push({ proposal: p, reason: 'malformed:subject-not-free' });
      continue;
    }
    const shape = logShape(lesson);
    if (shape) {
      dropped.push({ proposal: p, reason: `malformed:log-shaped:${shape}` });
      continue;
    }
    if (aboutMemorySystem(lesson)) {
      dropped.push({ proposal: p, reason: 'malformed:self-referential' });
      continue;
    }
    const quote = typeof p.quote === 'string' ? p.quote.trim() : '';
    if (quote && !ok(quote)) {
      dropped.push({ proposal: p, reason: quoteReason });
      continue;
    }
    kept.push({ proposal: p });
  }
  const reasons = dropped.map((d) => ({ reason: d.reason }));
  return { kept, dropped, reasons };
}

module.exports = {
  verifyExtractionEvidence,
  // Primitives exported for tests and for the personal paths' future reuse
  // (the original exports makeQuoteCheck/makeUserQuoteCheck/logShape too).
  makeQuoteCheck,
  makeUserQuoteCheck,
  logShape,
  normQuote,
  aboutMemorySystem,
};
