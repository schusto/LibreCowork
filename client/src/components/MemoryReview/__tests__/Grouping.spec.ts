/**
 * MM-64 (UI-14): determinism + hard max-size guarantee for the client-side
 * grouping module. Pure functions, no React, no fetch: the module must be a
 * total function of its inputs (wg-browser cluster.js contract: same input ->
 * byte-identical partition).
 */
import type { MMGroupInput, MMRelatedEdge } from '../api';
import {
  MAX_MEMBERS_DEFAULT,
  MAX_MEMBERS_MAX,
  MAX_MEMBERS_MIN,
  clampMaxMembers,
  defaultMaxMembersFor,
  clusterBySubject,
  componentKey,
  groupPages,
  overlapSimilarity,
  subjectKey,
  tokenize,
} from '../grouping';

const edge = (to: string, type = 'related'): MMRelatedEdge => ({ type, to });

function input(
  entries: Array<{ slug: string; seeAlso?: MMRelatedEdge[]; subject?: string }>,
): MMGroupInput[] {
  return entries.map((e) => ({ slug: e.slug, subject: e.subject, see_also: e.seeAlso }));
}

/** Flatten a partition to a JSON string for byte-identity comparison. */
const serialize = (groups: ReturnType<typeof groupPages>) => JSON.stringify(groups);

describe('tokenize (mirrors core/search.js doctrine)', () => {
  it('lowercases, splits on non-letter/digit runs, drops stopwords and <3-char tokens', () => {
    expect(tokenize('The Alpha Team, and beta!')).toEqual(['alpha', 'team', 'beta']);
  });

  it('keeps hyphens and diacritics (Swedish compounds survive)', () => {
    expect(tokenize('malmö-blåa örebro')).toEqual(['malmö-blåa', 'örebro']);
  });

  it('is deterministic and handles non-strings', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize(undefined as unknown as string)).toEqual([]);
    // Duplicates survive tokenize (a token SET is built downstream); the
    // function itself is a pure sequence transform.
    expect(tokenize('planning planning sessions')).toEqual(['planning', 'planning', 'sessions']);
  });
});

describe('clampMaxMembers (wg-browser 4..60 clamp)', () => {
  it('clamps to [4, 60] and falls back to the default 12', () => {
    expect(clampMaxMembers(1)).toBe(MAX_MEMBERS_MIN);
    expect(clampMaxMembers(3)).toBe(4);
    expect(clampMaxMembers(12)).toBe(12);
    expect(clampMaxMembers(60)).toBe(60);
    expect(clampMaxMembers(61)).toBe(MAX_MEMBERS_MAX);
    expect(clampMaxMembers(NaN)).toBe(MAX_MEMBERS_DEFAULT);
    expect(MAX_MEMBERS_DEFAULT).toBe(12);
  });
});

describe('overlapSimilarity (wg-browser hSuggest scoring shape)', () => {
  it('weights the slug double and the subject single', () => {
    // slug tokens {alpha, team}, subject tokens {alpha, planning}
    const sim = overlapSimilarity(['alpha', 'planning'], ['alpha', 'team'], 'Alpha planning');
    // slug hit alpha = 2, subject hits alpha+planning = 2 -> 4
    expect(sim).toBe(4);
  });

  it('is zero for disjoint token sets', () => {
    expect(overlapSimilarity(['beta'], ['alpha'], 'Something else')).toBe(0);
  });
});

describe('groupPages mode=none', () => {
  it('returns one flat group of every page in input order', () => {
    const pages = input([{ slug: 'b' }, { slug: 'a' }, { slug: 'c' }]);
    const groups = groupPages(pages, { mode: 'none' });
    expect(groups).toHaveLength(1);
    expect(groups[0].members.map((m) => m.slug)).toEqual(['b', 'a', 'c']);
    expect(groups[0].label).toBeNull();
  });
});

describe('groupPages mode=subject', () => {
  it('buckets by the deterministic subject key and sorts groups deterministically', () => {
    const pages = input([
      { slug: 'zeta', subject: 'Zeta Thing' },
      { slug: 'alpha', subject: 'Alpha Thing' },
      { slug: 'beta', subject: 'Alpha Thing' },
      { slug: 'lonely' },
    ]);
    const groups = groupPages(pages, { mode: 'subject' });
    // Group order: size desc, then label asc (code-unit order: uppercase
    // before lowercase). "Alpha Thing" (2) first, then "Zeta Thing", "lonely".
    expect(groups.map((g) => g.label)).toEqual(['Alpha Thing', 'Zeta Thing', 'lonely']);
    const alphaGroup = groups.find((g) => g.label === 'Alpha Thing')!;
    expect(alphaGroup.members.map((m) => m.slug)).toEqual(['alpha', 'beta']);
  });

  it('subjectKey is stable regardless of casing', () => {
    // subjectKey takes a page (MMGroupInput), not a bare string: casing
    // stability is about the subject field, with the slug as fallback key.
    expect(subjectKey({ slug: 'a1', subject: 'Alpha Thing' })).toBe(
      subjectKey({ slug: 'a1', subject: 'alpha thing' }),
    );
    expect(subjectKey({ slug: 'a1' })).toBe('a1');
  });
});

describe('groupPages mode=graph (cluster.js component port)', () => {
  it('unions see_also related/cooccur/supersedes/superseded_by edges into components', () => {
    const pages = input([
      { slug: 'alpha', seeAlso: [edge('beta'), edge('gamma', 'cooccur')] },
      { slug: 'beta', seeAlso: [edge('alpha')] },
      { slug: 'gamma', seeAlso: [edge('alpha', 'cooccur')] },
      { slug: 'delta', seeAlso: [edge('epsilon', 'supersedes')] },
      { slug: 'epsilon', seeAlso: [edge('delta', 'superseded_by')] },
      { slug: 'lonely' },
    ]);
    const groups = groupPages(pages, { mode: 'graph' });
    const byLabel = new Map(groups.map((g) => [g.label, g.members.map((m) => m.slug)]));
    // Component named by its lexicographically smallest member.
    expect(byLabel.get('alpha')).toEqual(['alpha', 'beta', 'gamma']);
    expect(byLabel.get('delta')).toEqual(['delta', 'epsilon']);
    // Zero-degree pages form ONE explicit "unlinked" group, pinned last.
    const unlinked = groups[groups.length - 1];
    expect(unlinked.label).toBe('unlinked');
    expect(unlinked.members.map((m) => m.slug)).toEqual(['lonely']);
  });

  it('ignores edges to slugs outside the displayed set', () => {
    const pages = input([{ slug: 'alpha', seeAlso: [edge('ghost-page')] }, { slug: 'beta' }]);
    const groups = groupPages(pages, { mode: 'graph' });
    const labels = groups.map((g) => g.label);
    expect(labels).toContain('unlinked');
    expect(labels).not.toContain('alpha');
    // Every displayed slug is owned by exactly one group.
    const all = groups.flatMap((g) => g.members.map((m) => m.slug)).sort();
    expect(all).toEqual(['alpha', 'beta']);
  });

  it('every slug appears in exactly one group (owner map)', () => {
    const pages = input([
      { slug: 'a', seeAlso: [edge('b')] },
      { slug: 'b', seeAlso: [edge('a'), edge('c')] },
      { slug: 'c', seeAlso: [edge('b')] },
      { slug: 'd' },
      { slug: 'e' },
    ]);
    const groups = groupPages(pages, { mode: 'graph' });
    const seen = new Set<string>();
    for (const g of groups) {
      for (const m of g.members) {
        expect(seen.has(m.slug)).toBe(false);
        seen.add(m.slug);
      }
    }
    expect(seen.size).toBe(5);
  });

  it('componentKey derives the deterministic component name', () => {
    // Pure helper: union-find over the edge list, name = smallest member.
    const key = componentKey(
      ['a', 'b', 'c'],
      [
        { from: 'b', to: 'a' },
        { from: 'c', to: 'b' },
      ],
    );
    expect(key).toBe('a');
  });
});

describe('groupPages determinism (byte-identical partition)', () => {
  const pages = input([
    { slug: 'zeta', subject: 'Zeta planning', seeAlso: [edge('alpha'), edge('mid')] },
    { slug: 'alpha', subject: 'Alpha planning', seeAlso: [edge('zeta')] },
    { slug: 'mid', subject: 'Mid notes', seeAlso: [edge('zeta')] },
    { slug: 'beta', subject: 'Beta planning' },
    { slug: 'lonely' },
  ]);

  it('same input -> byte-identical JSON across runs and input permutations', () => {
    const first = serialize(groupPages(pages, { mode: 'graph', maxMembers: 12 }));
    const second = serialize(groupPages(pages, { mode: 'graph', maxMembers: 12 }));
    expect(second).toBe(first);
    const shuffled = [...pages].reverse();
    expect(serialize(groupPages(shuffled, { mode: 'graph', maxMembers: 12 }))).toBe(first);
    const noneA = serialize(groupPages(pages, { mode: 'none' }));
    const noneB = serialize(groupPages(pages, { mode: 'none' }));
    expect(noneB).toBe(noneA);
  });

  it('members are sorted by slug and groups ordered deterministically', () => {
    const groups = groupPages(pages, { mode: 'graph', maxMembers: 12 });
    for (const g of groups) {
      const slugs = g.members.map((m) => m.slug);
      expect(slugs).toEqual([...slugs].sort());
    }
  });
});

describe('groupPages hard max-size guarantee (adversarial)', () => {
  /** A 40-node chain: every node linked to the next. One component, no
   *  natural fragmentation — the ONLY way to satisfy maxMembers is the
   *  label-propagation + chunk-split path. */
  function chain(n: number): MMGroupInput[] {
    const slugs = Array.from({ length: n }, (_, i) => `node-${String(i).padStart(3, '0')}`);
    return slugs.map((slug, i) => {
      const seeAlso: MMRelatedEdge[] = [];
      if (i > 0) seeAlso.push(edge(slugs[i - 1]));
      if (i < n - 1) seeAlso.push(edge(slugs[i + 1]));
      return { slug, see_also: seeAlso };
    });
  }

  it('no group exceeds maxMembers for a 40-node chain at max 4, 7, 12, 60', () => {
    for (const max of [4, 7, 12, 60]) {
      const groups = groupPages(chain(40), { mode: 'graph', maxMembers: max });
      for (const g of groups) {
        expect(g.members.length).toBeLessThanOrEqual(Math.max(max, MAX_MEMBERS_MAX));
        expect(g.members.length).toBeLessThanOrEqual(max);
      }
      // And every node is still owned exactly once.
      const total = groups.reduce((acc, g) => acc + g.members.length, 0);
      expect(total).toBe(40);
    }
  });

  it('clamps an out-of-range maxMembers instead of violating the guarantee', () => {
    const groups = groupPages(chain(80), { mode: 'graph', maxMembers: 1000 });
    for (const g of groups) expect(g.members.length).toBeLessThanOrEqual(MAX_MEMBERS_MAX);
    const groups2 = groupPages(chain(10), { mode: 'graph', maxMembers: 0 });
    for (const g of groups2) expect(g.members.length).toBeLessThanOrEqual(MAX_MEMBERS_MIN);
  });

  it('a star graph (one hub, 30 leaves) is subdivided too', () => {
    const hub = 'hub';
    const leaves = Array.from({ length: 30 }, (_, i) => `leaf-${String(i).padStart(2, '0')}`);
    const pages: MMGroupInput[] = [
      { slug: hub, see_also: leaves.map((l) => edge(l)) },
      ...leaves.map((l) => ({ slug: l, see_also: [edge(hub)] })),
    ];
    const groups = groupPages(pages, { mode: 'graph', maxMembers: 4 });
    for (const g of groups) expect(g.members.length).toBeLessThanOrEqual(4);
    expect(groups.reduce((acc, g) => acc + g.members.length, 0)).toBe(31);
  });

  it('subdivided groups carry a deterministic parent-prefixed label', () => {
    const groups = groupPages(chain(40), { mode: 'graph', maxMembers: 4 });
    expect(groups.length).toBeGreaterThanOrEqual(10);
    for (const g of groups) {
      expect(g.parent).toBe('node-000');
      expect(g.label).toMatch(/^node-000:p\d+$/);
    }
  });
});

describe('clusterBySubject / componentKey are exported pure helpers', () => {
  it('clusterBySubject groups by subject key with size-desc ordering', () => {
    const pages = input([
      { slug: 'b1', subject: 'Shared' },
      { slug: 'b2', subject: 'shared' },
      { slug: 'c1', subject: 'Other' },
    ]);
    const groups = clusterBySubject(pages);
    expect(groups[0].label).toBe('Shared'); // size 2 beats "Other" (size 1)
    expect(groups[0].members.map((m) => m.slug)).toEqual(['b1', 'b2']);
  });
});

describe('defaultMaxMembersFor (MM-111 defect 3: ~12 groups by default)', () => {
  it('clamps ceil(pageCount / 12) into the 4..60 window', () => {
    // 295 pages -> ceil(295/12) = 25 (the ticket's worked example).
    expect(defaultMaxMembersFor(295)).toBe(25);
    // Small corpora clamp to the floor; huge ones to the ceiling.
    expect(defaultMaxMembersFor(1)).toBe(MAX_MEMBERS_MIN);
    expect(defaultMaxMembersFor(48)).toBe(4); // ceil(48/12)=4, at the floor
    expect(defaultMaxMembersFor(600)).toBe(50); // ceil(600/12)=50, under the cap
    expect(defaultMaxMembersFor(1000)).toBe(MAX_MEMBERS_MAX); // ceil > 60 -> clamped
    expect(defaultMaxMembersFor(0)).toBe(MAX_MEMBERS_MIN);
  });

  it('a ~295-page sparse corpus partitions into 10-15 groups', () => {
    // Synthetic corpus: 295 pages, clustered ring topology with realistic
    // edge density (average degree ~2.2, within the ticket's 1.5-3 window).
    // Deterministic: seeded LCG, no Math.random, so the assertion is stable.
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const N = 295;
    const slugs = Array.from({ length: N }, (_, i) => `page-${String(i).padStart(4, '0')}`);
    const pages: MMGroupInput[] = slugs.map((slug) => ({ slug, subject: slug }));
    // Ring backbone: every page links to its neighbours (degree 2 baseline).
    const link = (a: number, b: number) => {
      if (a === b) return;
      pages[a].see_also = [...(pages[a].see_also ?? []), edge(slugs[b])];
      pages[b].see_also = [...(pages[b].see_also ?? []), edge(slugs[a])];
    };
    for (let i = 0; i < N; i++) link(i, (i + 1) % N);
    // Sparse random chords: ~30 extra edges on top of the 295 ring edges.
    // Total undirected edges ~325 over 295 nodes -> average degree ~2.2.
    for (let k = 0; k < 30; k++) {
      link(Math.floor(rand() * N), Math.floor(rand() * N));
    }
    const maxMembers = defaultMaxMembersFor(N);
    const groups = groupPages(pages, { mode: 'graph', maxMembers });
    // The ticket expects components + subdivision to land near 12 groups;
    // assert the 10-15 window and surface the measured count on failure.
    expect(groups.length).toBeGreaterThanOrEqual(10);
    expect(groups.length).toBeLessThanOrEqual(15);
    // Hard guarantee still holds: no group exceeds the cap.
    for (const g of groups) expect(g.members.length).toBeLessThanOrEqual(maxMembers);
  });
});
