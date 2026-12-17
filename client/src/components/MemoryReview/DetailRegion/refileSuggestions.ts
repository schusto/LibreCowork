/**
 * MM-88 (M10-B): the refile/move suggestion ranking, extracted verbatim
 * from DetailRegion.tsx (MM-52 ranked suggestions, MM-119 prefix search).
 * The useCallback wrappers became plain exported functions with the same
 * parameters the closure read from component scope (distinctSubjects,
 * page.subject); the scoring logic itself is unchanged.
 */
import { tokenize } from '../grouping';

export function refileSearchFor(
  typed: string,
  distinctSubjects: string[],
  currentSubject: string,
): Array<{ subject: string; current: boolean; createNew: boolean }> {
  const trimmed = typed.trim();
  const result: Array<{ subject: string; current: boolean; createNew: boolean }> = [];
  // The bold create-new item is ALWAYS first, whenever something is typed.
  if (trimmed) {
    result.push({ subject: trimmed, current: false, createNew: true });
  }
  if (!trimmed) return result;
  const typedTokens = tokenize(trimmed);
  if (!typedTokens.length) return result;
  const scored = distinctSubjects
    .map((subject) => {
      let overlap = 0;
      for (const t of tokenize(subject)) {
        if (typedTokens.some((q) => t.startsWith(q) || q.startsWith(t))) overlap += 1;
      }
      return { subject, overlap, current: subject === currentSubject };
    })
    .filter((c) => c.overlap > 0)
    .sort((x, y) => y.overlap - x.overlap || x.subject.localeCompare(y.subject))
    .slice(0, 8)
    .map(({ subject, current }) => ({ subject, current, createNew: false }));
  return result.concat(scored);
}

export function refileSuggestionsFor(
  a: { text?: string; statement?: string; subject?: string },
  distinctSubjects: string[],
  currentSubject: string,
): Array<{ subject: string; current: boolean }> {
  // MM-119 batch-1 review fix: the private tokensOf is gone; the SHARED
  // tokenizer (grouping.ts, mirrors core/search.js) is used here too.
  // Exact token equality stays for the automatic suggestions; only the
  // typed search (refileSearchFor) does prefix matching.
  const seedTokens = tokenize(
    ((a.text as string) || (a.statement as string) || '') + ' ' + (a.subject ?? ''),
  );
  const seedSet = new Set(seedTokens);
  return distinctSubjects
    .map((subject) => {
      let overlap = 0;
      for (const t of tokenize(subject)) if (seedSet.has(t)) overlap += 1;
      return { subject, overlap, current: subject === currentSubject };
    })
    .filter((c) => c.overlap > 0 || c.current)
    .sort((x, y) => y.overlap - x.overlap || x.subject.localeCompare(y.subject))
    .slice(0, 8)
    .map(({ subject, current }) => ({ subject, current }));
}
