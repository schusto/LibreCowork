'use strict';
// hygiene.js — MM-101: deterministic per-turn content hygiene for shaped
// transcripts. The 2026-12-15 run sent 174,757 chars of user text to the
// model, 87% of it pasted terminal output (docker logs, run summaries,
// JSON) inside single turns; one message alone was 75,784 chars.
//
// ONE shared helper, used by BOTH shaping steps (ingest.js proposeLessons
// and the personal pass in ingest-passes.js) and by both signal filters
// (cleaned text, not raw). No LLM in the filter: every rule below is a
// deterministic pattern match.
//
// Two replacements, both marker-only:
//   - a pasted-output turn becomes "[user pasted terminal output: N chars,
//     omitted]" (N = original length);
//   - any turn over the cap becomes "[turn truncated: N chars -> cap C,
//     original M chars]" keeping the first C chars (same omission marker
//     family; one paste can never dominate a transcript).

const DEFAULT_MAX_TURN_CHARS = 8000; // hard per-turn cap; configurable per adapter/pass

// Terminal prompt markers at line start: "erik@host:~$", "$ ", "# ".
const PROMPT_LINE = /^[^\s@]{1,64}@[^\s@]{1,128}[:$#]|^\$ |^# /;
// docker/kubectl/npm log-line patterns.
const TOOL_LOG_LINE =
  /^\s*(docker|kubectl|npm|yarn|pnpm|git|systemctl|journalctl)\b|^\s*{"level":"|^\s*\{"kind":"Pod"|^\s*NAME\s+READY\s+STATUS|^\s*CONTAINER\s+ID\s+/;

function pasteMarker(n) {
  return `[user pasted terminal output: ${n} chars, omitted]`;
}

function truncMarker(cap, original) {
  return `[turn truncated: ${original} chars, omitted; first ${cap} chars kept]`;
}

/**
 * True when a turn looks like pasted terminal/tool output. Signals:
 *   - >= 3 lines starting with a shell prompt marker;
 *   - >= 30% of lines (>= 5) matching docker/kubectl/npm log shapes;
 *   - one long line that is a JSON blob (a pasted JSON document).
 */
function isPastedOutput(text) {
  const t = String(text == null ? '' : text);
  const trimmed = t.trim();
  if (!trimmed) return false;
  if (trimmed.length > 2000 && (trimmed.startsWith('{') || trimmed.startsWith('['))) return true;
  const lines = trimmed.split('\n');
  if (lines.length < 3) return false;
  let promptLines = 0;
  let logLines = 0;
  for (const line of lines) {
    if (PROMPT_LINE.test(line)) promptLines++;
    if (TOOL_LOG_LINE.test(line)) logLines++;
  }
  if (promptLines >= 3) return true;
  return logLines >= 5 && logLines / lines.length >= 0.3;
}

/**
 * Clean one turn: paste -> omission marker; over-cap -> truncated marker
 * with the same omission semantics. Returns the cleaned text.
 */
function cleanTurn(text, opts = {}) {
  const cap =
    Number.isFinite(opts.maxTurnChars) && opts.maxTurnChars > 0
      ? opts.maxTurnChars
      : DEFAULT_MAX_TURN_CHARS;
  const raw = String(text == null ? '' : text);
  if (isPastedOutput(raw)) return pasteMarker(raw.length);
  if (raw.length > cap) return `${truncMarker(cap, raw.length)} ${raw.slice(0, cap)}`;
  return raw;
}

/** Total chars of cleaned user-turn text (the signal filter counts CLEANED). */
function cleanedUserChars(turns, opts = {}) {
  return turns
    .filter((t) => t && t.role === 'user' && t.content && String(t.content).trim())
    .reduce((n, t) => n + cleanTurn(t.content, opts).trim().length, 0);
}

module.exports = {
  DEFAULT_MAX_TURN_CHARS,
  isPastedOutput,
  cleanTurn,
  cleanedUserChars,
  pasteMarker,
  truncMarker,
};
