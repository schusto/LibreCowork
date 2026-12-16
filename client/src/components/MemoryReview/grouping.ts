/**
 * MM-64 (UI-14): deterministic similarity-based grouping for the MM review
 * learnings table. Pure functions, no React, no fetch: every export is a
 * total function of its inputs, so the same input always yields a
 * byte-identical partition (JSON.stringify-stable: groups and members carry
 * a deterministic order, see groupPages).
 *
 * Ported from wg-browser (the card's mandated reference):
 *   - lib/cluster.js `partition` component mode: union-find connected
 *     components over the link kinds, component named by its
 *     lexicographically smallest member, zero-degree nodes collected into
 *     ONE explicit "unlinked" group pinned last, oversized components
 *     subdivided by deterministic label propagation with a HARD chunk-split
 *     guarantee (no group ever exceeds maxMembers).
 *   - public/app.js control pattern: maxMembers clamped 4..60, default 12.
 *   - server.js hSuggest scoring shape: token-overlap similarity with the
 *     page name/subject weighed double over the body (used here only for the
 *     group label's most-common significant token).
 *
 * Deliberate simplifications vs wg-browser (documented per card):
 *   - The cluster aggregates (density, internal/external entries, status
 *     dominance, md5 hash, adjacency matrix) are NOT ported: the review table
 *     renders label + member count only, and computing them would drag the
 *     whole link ledger through the client for numbers nobody displays.
 *   - Label propagation visits nodes in sorted-slug order exactly as the
 *     original (12 passes, weight-sum votes, ties to the lowest label); the
 *     chunk-split along sorted order remains the hard guarantee, so the
 *     propagation quality only affects grouping coherence, never the size cap.
 */
import type { MMGroupInput, _MMRelatedEdge } from './api';

// ── constants (wg-browser app.js: clamped 4..60, default 12) ────────────────

export const MAX_MEMBERS_MIN = 4;
export const MAX_MEMBERS_MAX = 60;
export const MAX_MEMBERS_DEFAULT = 12;

/** Clamp a user-supplied max group size to the wg-browser window. */
export function clampMaxMembers(value: number): number {
  const n = Math.trunc(value);
  if (!Number.isFinite(n)) return MAX_MEMBERS_DEFAULT;
  return Math.min(MAX_MEMBERS_MAX, Math.max(MAX_MEMBERS_MIN, n));
}

/** MM-111 defect 3: corpus-derived default group size. The fixed
 *  MAX_MEMBERS_DEFAULT (12, wg-browser's control default) yields ~10-15
 *  groups only for corpora around 100-200 pages; on a larger corpus (e.g.
 *  295 pages) it subdivides everything into dozens of chunks. Targeting
 *  ~12 groups instead: ceil(pageCount / 12) grows the cap with the corpus,
 *  clamped into the same 4..60 window user input gets. 295 pages -> 25.
 *  Pure function of its input; the grouping ALGORITHM is untouched. */
export function defaultMaxMembersFor(pageCount: number): number {
  const n = Math.trunc(pageCount);
  if (!Number.isFinite(n) || n <= 0) return MAX_MEMBERS_MIN;
  return clampMaxMembers(Math.ceil(n / MAX_MEMBERS_DEFAULT));
}

// ── tokenizer (mirrors api/server/mm-memory/core/search.js doctrine) ────────
// Lowercase, strip punctuation EXCEPT the hyphen (Swedish compounds like
// "malmö-blåa" and diacritic letters must survive), drop stopwords and
// tokens shorter than 3 chars. No stemming, no language branches. The stop
// word list is the same generic English default as core/search.js; the
// client cannot read the server's MEMORY_SEARCH_CONFIG, so it stays a
// constant here (deterministic either way).

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'as',
  'at',
  'by',
  'from',
  'into',
  'about',
  'how',
  'what',
  'when',
  'where',
  'why',
  'which',
  'who',
  'do',
  'does',
  'did',
  'can',
  'will',
  'would',
  'should',
  'could',
  'not',
  'no',
  'yes',
  'if',
  'then',
  'than',
  'so',
  'we',
  'you',
  'i',
  'he',
  'she',
  'they',
  'them',
  'his',
  'her',
  'our',
  'your',
  'their',
]);
const MIN_TOKEN_LENGTH = 3;

export function tokenize(text: string | undefined | null): string[] {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= MIN_TOKEN_LENGTH && !STOPWORDS.has(t));
}

// ── token-overlap similarity (wg-browser hSuggest shape) ────────────────────
// Score = slug hits (double weight) + subject hits (single). A page ABOUT the
// token beats a page that merely mentions it.

export function overlapSimilarity(
  queryTokens: string[],
  pageTokens: string[],
  subject: string | undefined,
): number {
  if (!queryTokens.length) return 0;
  const pageSet = new Set(pageTokens);
  const subjectTokens = new Set(tokenize(subject));
  let score = 0;
  for (const t of queryTokens) {
    if (pageSet.has(t)) score += 2;
    if (subjectTokens.has(t)) score += 1;
  }
  return score;
}

// ── output shape ─────────────────────────────────────────────────────────────

export interface MMGroup {
  /** Deterministic group identity: component anchor slug, "unlinked", the
   *  subject string, or "<parent>:p<n>" for subdivided components. */
  label: string | null;
  /** Set when the group came out of subdividing an oversized component. */
  parent?: string;
  /** True for the "unlinked" bucket (wg-browser pinnedLast). */
  pinnedLast?: boolean;
  members: MMGroupInput[];
}

// ── subject mode (trivial fallback grouping) ────────────────────────────────

/** Case-insensitive subject key; pages without a subject key on their slug. */
export function subjectKey(page: MMGroupInput): string {
  const subject = typeof page.subject === 'string' ? page.subject.trim().toLowerCase() : '';
  return subject || page.slug;
}

/** Group by subject key: groups ordered size-desc then label-asc, members
 *  sorted by slug. Deterministic. */
export function clusterBySubject(pages: MMGroupInput[]): MMGroup[] {
  const byKey = new Map<string, MMGroupInput[]>();
  for (const p of pages) {
    const key = subjectKey(p);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push(p);
  }
  const groups: MMGroup[] = [...byKey.entries()]
    .map(([key, members]) => {
      const sorted = [...members].sort((a, b) => (a.slug < b.slug ? -1 : 1));
      return {
        // Display label: the lexicographically smallest member's raw subject
        // (slug-sorted first member -> byte-identical for any input order),
        // falling back to the slug, then the key.
        label:
          (typeof sorted[0].subject === 'string' && sorted[0].subject.trim()) ||
          sorted[0].slug ||
          key,
        members: sorted,
      };
    })
    .sort((a, b) => b.members.length - a.members.length || (a.label! < b.label! ? -1 : 1));
  return groups;
}

// ── graph mode (cluster.js component port) ──────────────────────────────────

/** Edge kinds that carry the component relation. Reference rule (wg-browser
 *  lib/cluster.js, component mode): the union-find runs over related ∪
 *  supersedes/superseded_by ONLY. cooccur edges contribute to the degree-0
 *  "unlinked" detection (buildAdjacency keeps ALL edge kinds for adjacency)
 *  but NEVER to component membership: co-occurrence proves a pair met, not
 *  that the pages belong together. MM-115 re-pointed the MM projection to
 *  this reference rule (MM-65 had rendered cooccur as a first-class
 *  component relation). */
const COMPONENT_EDGE_TYPES = new Set(['related', 'supersedes', 'superseded_by']);

/** Undirected adjacency over the displayed set: slug -> Map(neighbour, weight).
 *  ALL edge kinds (including cooccur) contribute to degree, so the degree-0
 *  "unlinked" bucket sees cooccur-only pages as linked. Edges to slugs
 *  outside the displayed set are ignored (a component is only as real as
 *  the pages currently on screen). */
function buildAdjacency(pages: MMGroupInput[]): Map<string, Map<string, number>> {
  const live = new Set(pages.map((p) => p.slug));
  const adj = new Map<string, Map<string, number>>();
  const add = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, new Map());
    adj.get(a)!.set(b, (adj.get(a)!.get(b) ?? 0) + 1);
  };
  for (const p of pages) {
    for (const e of p.see_also ?? []) {
      // ALL edge kinds count for adjacency: a page with only cooccur edges
      // has non-zero degree and must NOT land in the "unlinked" bucket
      // (reference rule: cooccur feeds degree/unlinked detection only).
      if (!e || !live.has(e.to)) continue;
      add(p.slug, e.to);
      add(e.to, p.slug);
    }
  }
  return adj;
}

/** Pure union-find over an explicit edge list; returns the component name
 *  (lexicographically smallest member) of the component containing `slug`.
 *  Exported for tests; groupPages uses the internal path. */
export function componentKey(slugs: string[], edges: Array<{ from: string; to: string }>): string {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const s of slugs) find(s);
  for (const e of edges) {
    if (parent.has(e.from) && parent.has(e.to)) union(e.from, e.to);
  }
  const comps = new Map<string, string[]>();
  for (const s of slugs) {
    const r = find(s);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r)!.push(s);
  }
  // Identify the component containing the first slug deterministically.
  const target = find(slugs[0]);
  return [...(comps.get(target) ?? [])].sort()[0];
}

/** Deterministic label propagation (cluster.js subdivide): seeds 0..k-1
 *  round-robin onto the FIRST k members of the sorted list; sweeps visit
 *  members in sorted order; votes are weight sums; ties break to the lowest
 *  label; unlabelled leftovers keep their seed. 12 passes max. */
function propagateLabels(
  members: string[],
  adj: Map<string, Map<string, number>>,
  memberSet: Set<string>,
  maxMembers: number,
): Map<string, number> {
  const sorted = [...members].sort();
  const k = Math.max(2, Math.ceil(sorted.length / maxMembers));
  const label = new Map<string, number>();
  sorted.slice(0, k).forEach((s, i) => label.set(s, i));
  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    for (const s of sorted) {
      const votes = new Map<number, number>();
      for (const [nb, w] of adj.get(s) ?? new Map()) {
        if (!memberSet.has(nb)) continue;
        const lab = label.get(nb);
        if (lab === undefined) continue;
        votes.set(lab, (votes.get(lab) ?? 0) + w);
      }
      if (!votes.size) continue; // stay unlabelled or seeded
      const keys = [...votes.keys()].sort((a, b) => a - b);
      let best = keys[0];
      for (const lab of keys) {
        if ((votes.get(lab) ?? 0) > (votes.get(best) ?? 0)) best = lab;
      }
      if (best !== label.get(s)) {
        label.set(s, best);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return label;
}

/** Subdivide an oversized component: label propagation, then the HARD
 *  chunk-split guarantee — every label bucket is cut along sorted order into
 *  slices of at most maxMembers, so NO output group can exceed the cap no
 *  matter what the propagation produced. */
function subdivide(
  members: string[],
  adj: Map<string, Map<string, number>>,
  maxMembers: number,
): string[][] {
  const memberSet = new Set(members);
  const label = propagateLabels(members, adj, memberSet, maxMembers);
  const sorted = [...members].sort();
  const groups = new Map<number, string[]>();
  for (const s of sorted) {
    const l = label.has(s) ? label.get(s)! : -1; // -1: never reached -> own tail group
    if (!groups.has(l)) groups.set(l, []);
    groups.get(l)!.push(s);
  }
  const parts: string[][] = [];
  for (const [, ms] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    for (let i = 0; i < ms.length; i += maxMembers) parts.push(ms.slice(i, i + maxMembers));
  }
  return parts;
}

/** Most-common significant token across the given pages (hSuggest-style
 *  scoring shape, MM-115): token frequency over member names and subjects
 *  (name weighed double over subject), via the same tokenizer (stopwords and
 *  short tokens dropped). Deterministic: ties break to the lexicographically
 *  lowest token; returns null when no significant token exists. */
function commonToken(pages: MMGroupInput[]): string | null {
  const freq = new Map<string, number>();
  const bump = (t: string, w: number) => freq.set(t, (freq.get(t) ?? 0) + w);
  for (const p of pages) {
    for (const t of tokenize(p.name)) bump(t, 2);
    for (const t of tokenize(p.subject)) bump(t, 1);
  }
  let best: string | null = null;
  let bestN = 0;
  for (const t of [...freq.keys()].sort()) {
    const n = freq.get(t)!;
    if (n > bestN) {
      best = t;
      bestN = n;
    }
  }
  return best;
}

/** Group by connected components over the see_also projected graph.
 *  Zero-degree pages (no component edge to any displayed slug) form ONE
 *  explicit "unlinked" group pinned last. Oversized components are subdivided
 *  deterministically; the hard guarantee holds for every input. */
export function groupByGraph(pages: MMGroupInput[], maxMembersRaw: number): MMGroup[] {
  const maxMembers = clampMaxMembers(maxMembersRaw);
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const adj = buildAdjacency(pages);

  // Union-find over component edges (both endpoints displayed).
  const ufParent = new Map<string, string>();
  const find = (x: string): string => {
    if (!ufParent.has(x)) ufParent.set(x, x);
    let r = x;
    while (ufParent.get(r) !== r) r = ufParent.get(r)!;
    ufParent.set(x, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) ufParent.set(ra, rb);
  };
  for (const p of pages) find(p.slug);
  const seenEdges = new Set<string>();
  for (const p of pages) {
    for (const e of p.see_also ?? []) {
      if (!e || !COMPONENT_EDGE_TYPES.has(e.type)) continue;
      if (!bySlug.has(e.to)) continue;
      const key = p.slug < e.to ? `${p.slug}|${e.to}` : `${e.to}|${p.slug}`;
      if (seenEdges.has(key)) continue; // dedupe: the projection is bidirectional
      seenEdges.add(key);
      union(p.slug, e.to);
    }
  }

  // Degree-0 pages (any edge kind) -> the single "unlinked" bucket.
  const degree0 = pages.filter((p) => (adj.get(p.slug)?.size ?? 0) === 0);

  // Components among the rest, named by smallest member, sorted by name.
  const comps = new Map<string, string[]>();
  for (const p of pages) {
    if ((adj.get(p.slug)?.size ?? 0) === 0) continue;
    const r = find(p.slug);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r)!.push(p.slug);
  }
  const named = [...comps.values()]
    .map((ms) => ({ ms, min: [...ms].sort()[0] }))
    .sort((a, b) => (a.min < b.min ? -1 : a.min > b.min ? 1 : 0)); // eslint-disable-line no-nested-ternary

  const groups: MMGroup[] = [];
  for (const { ms, min } of named) {
    if (ms.length <= maxMembers) {
      groups.push({
        label: min,
        members: [...ms].sort().map((s) => bySlug.get(s)!),
      });
      continue;
    }
    // Oversized: deterministic subdivision + hard chunk-split.
    const parts = subdivide(ms, adj, maxMembers);
    parts.forEach((part, idx) => {
      // MM-115: semantic part label — the most-common significant token of
      // THAT part's members, not a bare chunk index. Falls back to the
      // anchor slug when no significant token exists. The parent field
      // stays the anchor slug; the label stays deterministic (ties break to
      // the lowest token).
      const partPages = [...part].sort().map((s) => bySlug.get(s)!);
      const token = commonToken(partPages);
      groups.push({
        label: token ? `${token}:p${idx + 1}` : `${min}:p${idx + 1}`,
        parent: min,
        members: partPages,
      });
    });
  }

  if (degree0.length) {
    groups.push({
      label: 'unlinked',
      pinnedLast: true,
      members: [...degree0].sort((a, b) => (a.slug < b.slug ? -1 : 1)),
    });
  }
  return groups;
}

// ── top-level entry ──────────────────────────────────────────────────────────

export type GroupMode = 'none' | 'graph' | 'subject';

/** Partition the displayed pages. `none` returns one flat group in input
 *  order (the table renders as today); `graph` and `subject` return
 *  deterministically ordered groups. The caller re-applies its own filter to
 *  each group's members (wg-browser U12/R3: fully filtered-out groups vanish
 *  at render time, the partition itself is computed over the displayed set). */
export function groupPages(
  pages: MMGroupInput[],
  opts: { mode: GroupMode; maxMembers?: number },
): MMGroup[] {
  if (opts.mode === 'none') {
    return [{ label: null, members: [...pages] }];
  }
  if (opts.mode === 'subject') {
    return clusterBySubject(pages);
  }
  return groupByGraph(pages, opts.maxMembers ?? MAX_MEMBERS_DEFAULT);
}
