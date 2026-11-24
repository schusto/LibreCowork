/**
 * [cowork] Harness completion-signal cosmetics (docs/design/stall-detection-
 * redesign-memo.md §7 variant V2a; spike report stall-v2b-spike-report.md for
 * why NOT a hidden part type). The agent run contract asks models to close
 * genuinely final replies with a literal tag line; detection reads it from the
 * SDK-side run messages long before anything rendered here matters, so the tag
 * can stay fully invisible to readers without touching storage or model
 * context. Storage keeps the raw text on purpose: prior tagged replies remain
 * few-shot reinforcement for the convention (compliance trend tracked via P-0
 * telemetry).
 *
 * Known, accepted leak surface per memo §8: raw copy buttons, conversation
 * export/search, and API consumers still see the stored text verbatim. Cover
 * each deliberately when it bites, not preemptively.
 */

/** Must stay byte-identical to the backend default
 *  (`CWK_SUPERVISOR_STALL_PROBE_DONE_TAG` in api/server/utils/harnessSupervisor.js). */
export const COMPLETION_TAG = '<---DONE--->';

/** Trailing tag line, with whatever whitespace binds it to the body. */
const TRAILING_TAG_PATTERN = new RegExp(`\\s*${COMPLETION_TAG}\\s*$`);

/** The longest suffix of `text` that is also a PROPER PREFIX of what a
 *  closing `${newline}${tag}` looks like while being typed out character by
 *  character ("\n", "\n<", … up to one short of the full string). */
function partialTailLength(text: string): number {
  const wanted = `\n${COMPLETION_TAG}`;
  const max = Math.min(text.length, wanted.length - 1);
  for (let len = max; len > 0; len -= 1) {
    if (wanted.startsWith(text.slice(-len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Display-time removal of the completion tag. Two regimes:
 * - settled reply (`streaming` false): drop a trailing tag line outright;
 *   a tag anywhere else in the body is quoted prose and stays.
 * - live stream (`streaming` true): additionally hide a partially typed tag
 *   at the very end (≤ length of `\n<---DONE--->`) so readers never watch it
 *   type out before vanishing; any divergence flushes naturally next chunk.
 * Returns the input unchanged when nothing matches, so ordinary answers are
 * provably untouched.
 */
export function stripCompletionTag(
  text: string,
  options?: { streaming?: boolean },
): string {
  if (!text.includes(COMPLETION_TAG)) {
    if (options?.streaming === true) {
      const partial = partialTailLength(text);
      if (partial > 0) {
        return text.slice(0, text.length - partial);
      }
    }
    return text;
  }
  const stripped = text.replace(TRAILING_TAG_PATTERN, '');
  if (stripped !== text) {
    return stripped;
  }
  if (options?.streaming === true) {
    const partial = partialTailLength(stripped);
    if (partial > 0) {
      return stripped.slice(0, stripped.length - partial);
    }
  }
  return stripped;
}
