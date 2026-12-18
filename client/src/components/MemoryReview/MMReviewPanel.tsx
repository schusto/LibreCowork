import { useMemo, useState, useEffect, useId, useCallback, useRef } from 'react';
import { Button, FilterInput, Switch, TooltipAnchor, useToastContext } from '@librechat/client';
import {
  Search,
  RefreshCw,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  CircleHelp,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import type { MMGroupInput } from './api';
import {
  mmState,
  mmPages,
  mmSearch,
  mmRelatedGraph,
  MMPage,
  MMSearchHit,
  MMState,
  MMRelatedEdge,
  MMFacets,
} from './api';
import {
  groupPages,
  defaultMaxMembersFor,
  MAX_MEMBERS_DEFAULT,
  MAX_MEMBERS_MAX,
  MAX_MEMBERS_MIN,
} from './grouping';
import { PanelHeader, PanelContent } from '~/components/ui';
import { readGroupMax, writeGroupMax } from './groupPrefs';
import { useLocalize, useAuthContext } from '~/hooks';
import AssumptionsQueue from './AssumptionsQueue';
import MMDetailDrawer from './MMDetailDrawer';
import { cn } from '~/utils';

/** Client-side staleness filter states: any / fresh / stale. */
type StalenessFilter = 'any' | 'fresh' | 'stale';

/** Explicit i18n key families (literals, not template strings): the
 *  unused-i18n gate scans for literal keys and reports template-built
 *  families as unused. Mirrors the dynamic-key spec in __tests__/I18n.spec. */
const LIFECYCLE_CHIP_KEYS: Record<string, TranslationKeys> = {
  assumption: 'com_ui_mm_review_lifecycle_assumption' as TranslationKeys,
  confirmed: 'com_ui_mm_review_lifecycle_confirmed' as TranslationKeys,
  tombstone: 'com_ui_mm_review_lifecycle_tombstone' as TranslationKeys,
  superseded: 'com_ui_mm_review_lifecycle_superseded' as TranslationKeys,
  personal: 'com_ui_mm_review_lifecycle_personal' as TranslationKeys,
  reflection: 'com_ui_mm_review_lifecycle_reflection' as TranslationKeys,
  world: 'com_ui_mm_review_lifecycle_world' as TranslationKeys,
  unsegmented: 'com_ui_mm_review_lifecycle_unsegmented' as TranslationKeys,
};
const STATUS_CHIP_KEYS: Record<string, TranslationKeys> = {
  active: 'com_ui_mm_review_status_active' as TranslationKeys,
  tombstone: 'com_ui_mm_review_status_tombstone' as TranslationKeys,
};
const STALENESS_CHIP_KEYS: Record<string, TranslationKeys> = {
  any: 'com_ui_mm_review_staleness_any' as TranslationKeys,
  fresh: 'com_ui_mm_review_staleness_fresh' as TranslationKeys,
  stale: 'com_ui_mm_review_staleness_stale' as TranslationKeys,
};
const STALENESS_CELL_KEYS: Record<string, TranslationKeys> = {
  fresh: 'com_ui_mm_review_staleness_fresh' as TranslationKeys,
  stale: 'com_ui_mm_review_staleness_stale' as TranslationKeys,
  unknown: 'com_ui_mm_review_staleness_unknown' as TranslationKeys,
};

/** MM-121: the pill vocabulary per facet. One pill row per facet; within a
 *  row the pills OR, across rows they AND (the facet pattern the dropdowns
 *  could never express). The cleared state of every row is "no value
 *  selected" ('' for the server-filtered facets, 'any' for staleness). */
const LIFECYCLE_VALUES = ['assumption', 'confirmed', 'tombstone', 'superseded'] as const;
// The contract's page status enum is active|tombstone (store.js facetCounts
// and the page-projection schema agree). The old client-only vocabulary
// (confirmed/draft/archived) could never match a stored page.
const STATUS_VALUES = ['active', 'tombstone'] as const;
const DOMAIN_VALUES = ['personal', 'reflection', 'world', 'unsegmented'] as const;
const STALENESS_VALUES = ['fresh', 'stale'] as const;

/** Staleness window in days (mirrors the WP-C server-side marker window). */
const STALE_AFTER_DAYS = 90;

/** MM-64 (UI-14): grouping modes for the learnings table. 'none' is the flat
 *  default (the table renders exactly as before); 'graph' ports wg-browser
 *  cluster.js component mode over the MM-65 projected see_also edges.
 *  MM-133: 'subject' removed per Erik's ruling 2026-12-18 - every non-graph
 *  grouping yields ~290 singletons on this corpus, so graph is the sole
 *  meaningful mode and the control is a toggle, not a drop-down. */
type GroupByMode = 'none' | 'graph';

/** Clamp a user-typed max group size into the wg-browser window (4..60). */
function clampGroupMax(value: string): number {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return MAX_MEMBERS_DEFAULT;
  return Math.min(MAX_MEMBERS_MAX, Math.max(MAX_MEMBERS_MIN, n));
}

/**
 * Staleness rule (client-side; /pages accepts only status+lifecycle filters,
 * so freshness cannot be pushed to the server).
 *
 * A page is FRESH when the newest date derivable from its payload is within
 * STALE_AFTER_DAYS of today. The newest date is the max of:
 *   - facts[].valid_from / facts[].invalid_at (contract v1 fact timestamps),
 *   - page.last_used (WP-C usage-mirror field, day stamp; optional),
 *   - page.valid_from / page.invalid_at (page-level front-matter mirror; optional).
 * A page is STALE when that newest date is strictly older than the window.
 * A page with no derivable date at all is stale-unknown and only shows under
 * 'any' or 'stale' (unobserved since import counts as stale, per the WP-C
 * contract in api/server/mm-memory/core/wiki-format.js).
 */
function newestDate(page: MMPage): Date | null {
  const candidates: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v) candidates.push(v);
  };
  push(page.last_used);
  push(page.valid_from);
  push(page.invalid_at);
  if (Array.isArray(page.facts)) {
    for (const f of page.facts) {
      if (f && typeof f === 'object') {
        push((f as Record<string, unknown>).valid_from);
        push((f as Record<string, unknown>).invalid_at);
      }
    }
  }
  let newest: Date | null = null;
  for (const c of candidates) {
    const d = new Date(c);
    if (!Number.isNaN(d.getTime()) && (!newest || d > newest)) newest = d;
  }
  return newest;
}

function stalenessOf(page: MMPage): 'fresh' | 'stale' | 'unknown' {
  const newest = newestDate(page);
  if (!newest) return 'unknown';
  const ageDays = (Date.now() - newest.getTime()) / 86400000;
  return ageDays > STALE_AFTER_DAYS ? 'stale' : 'fresh';
}

/** Coexistence state chip: shows whether the MM module is the source of truth. */
function StateChip({ state }: { state?: MMState }) {
  const localize = useLocalize();
  if (!state) return null;
  const active = state.mmEnabled;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
        active
          ? 'bg-status-success-subtle text-status-success'
          : 'bg-surface-hover text-text-secondary',
      )}
      title={
        active
          ? localize('com_ui_mm_review_state_active_tip', {
              frozenAt: state.frozenAt ? ` (frozen at ${state.frozenAt})` : '',
            })
          : localize('com_ui_mm_review_state_inactive_tip')
      }
    >
      <span
        className={cn('size-1.5 rounded-full', active ? 'bg-status-success' : 'bg-text-secondary')}
      />
      {active ? localize('com_ui_mm_review_state_active') : localize('com_ui_mm_review_state_off')}
    </span>
  );
}

/** One clickable legend chip: toggles the lifecycle filter for its value. */
function LifecycleChip({
  value,
  count,
  active,
  onToggle,
  labelKey,
  testidPrefix,
}: {
  value: string;
  count: number;
  active: boolean;
  onToggle: (value: string) => void;
  /** MM-121: the status/staleness rows reuse this chip with their own key
   *  family; the default stays the lifecycle family (MM-120 domain values
   *  live under the lifecycle prefix). */
  labelKey?: TranslationKeys;
  /** MM-121: the testid prefix. The rows share value vocabularies (lifecycle
   *  and status both carry 'tombstone'), so the testid must be row-scoped or
   *  queries collide. Default: the historical lifecycle prefix. */
  testidPrefix?: string;
}) {
  const localize = useLocalize();
  const label = localize(labelKey ?? LIFECYCLE_CHIP_KEYS[value]);
  return (
    <button
      type="button"
      aria-pressed={active}
      data-testid={`${testidPrefix ?? 'mm-legend-chip'}-${value}`}
      title={`${label} (${count})`}
      className={cn(
        'group rounded-full border px-2 py-0.5 text-xs',
        active
          ? 'border-border-medium bg-surface-hover text-text-primary'
          : 'border-border-medium text-text-secondary hover:bg-surface-hover',
      )}
      onClick={() => onToggle(value)}
    >
      {label}
      {/* MM-121: the count shows only when the pill is active or hovered.
          The always-on counts were the crowding complaint; the number stays
          one hover away (and in the title for assistive tech). */}
      <span className={cn('ms-1', active ? '' : 'hidden group-hover:inline')}>({count})</span>
    </button>
  );
}

/** Small (?) help control (MM-49 / UI-5c): a real focusable button wrapped in
 *  the repo's TooltipAnchor, so hover AND keyboard focus both reveal the copy.
 *  Usage pattern mirrors the header icon tooltips below. */
function HelpButton({
  helpKey,
  targetKey,
}: {
  helpKey: TranslationKeys;
  targetKey: TranslationKeys;
}) {
  const localize = useLocalize();
  return (
    <TooltipAnchor
      description={localize(helpKey)}
      side="top"
      render={
        <button
          type="button"
          className="text-text-secondary hover:text-text-primary rounded p-0.5"
          aria-label={localize('com_ui_mm_review_help_aria', { target: localize(targetKey) })}
          data-testid={`mm-help-${helpKey}`}
        >
          <CircleHelp className="size-3.5" aria-hidden="true" />
        </button>
      }
    />
  );
}

/** One page row of the learnings table. Extracted verbatim from the flat
 *  rendering so grouped and flat modes render IDENTICAL rows (same testid,
 *  same click behavior, same cells). */
function PageRow({ page: p, onRowClick }: { page: MMPage; onRowClick: (page: MMPage) => void }) {
  const localize = useLocalize();
  return (
    <tr
      data-testid={`mm-page-row-${p.slug}`}
      className="border-border-medium hover:bg-surface-hover cursor-pointer border-t"
      onClick={() => onRowClick(p)}
    >
      <td className="py-1.5 pe-2">
        <span className="text-text-primary font-medium">{(p.subject as string) || p.slug}</span>
        <span className="text-text-secondary ms-1 text-xs">{p.slug}</span>
      </td>
      <td className="text-text-secondary py-1.5 pe-2 text-xs">{(p.status as string) || '—'}</td>
      <td className="text-text-secondary py-1.5 pe-2 text-xs">{(p.lifecycle as string) || '—'}</td>
      <td className="text-text-secondary py-1.5 pe-2 text-xs">
        {Array.isArray(p.facts) ? p.facts.length : 0}
      </td>
      <td className="text-text-secondary py-1.5 text-xs">
        {localize(STALENESS_CELL_KEYS[stalenessOf(p)])}
      </td>
    </tr>
  );
}

/** Error / empty / table body of the pages panel; flat early returns instead
 *  of a nested ternary (no-nested-ternary). */
function PagesBody({
  loadError,
  isEmpty,
  emptyKey,
  onRetry,
  children,
}: {
  loadError: string | null;
  isEmpty: boolean;
  emptyKey: TranslationKeys;
  onRetry: () => void;
  children: ReactNode;
}) {
  const localize = useLocalize();
  if (loadError) {
    return (
      <div
        data-testid="mm-pages-error"
        role="alert"
        className="border-border-medium bg-surface-secondary m-2 rounded-md border p-3 text-center"
      >
        <AlertCircle className="text-text-secondary mx-auto mb-2 size-5" aria-hidden="true" />
        <p className="text-text-primary text-sm">{localize('com_ui_mm_review_load_failed')}</p>
        <p className="text-text-secondary mt-1 text-xs">{loadError}</p>
        <Button size="sm" variant="outline" className="mt-2" onClick={onRetry}>
          {localize('com_ui_mm_review_retry')}
        </Button>
      </div>
    );
  }
  if (isEmpty) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center">
        <p className="text-text-secondary text-sm">{localize(emptyKey)}</p>
      </div>
    );
  }
  return <>{children}</>;
}

export default function MMReviewPanel({
  onSelectRow,
  refreshKey,
  onPagesLoaded,
}: {
  onSelectRow?: (page: MMPage) => void;
  /** Bumped by the host (e.g. after a resolve in DetailRegion) to reload the
   *  page table; any change triggers the loadPages effect. */
  refreshKey?: number;
  /** MM-65 (scope D): the host receives the loaded pages so it can resolve
   *  a related-page slug to a real MMPage when the detail region navigates.
   *  Purely additive; the panel's own behavior is unchanged. */
  onPagesLoaded?: (pages: MMPage[]) => void;
} = {}) {
  const localize = useLocalize();
  const headingId = useId();
  const { showToast } = useToastContext();
  /** MM-111 defect 4: the group size persists per user id (localStorage). */
  const { user } = useAuthContext();

  const [state, setState] = useState<MMState | undefined>(undefined);
  const [pages, setPages] = useState<MMPage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  /** Explicit pages-fetch failure: rendered as an error box, never as empty. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lifecycleFilter, setLifecycleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  /** MM-120: the domain filter (personal | reflection | world | unsegmented).
   *  Empty = no filter. The pills count pages whose projection carries the
   *  domain (the `domains` set stamped at republish). */
  const [domainFilter, setDomainFilter] = useState('');
  const [stalenessFilter, setStalenessFilter] = useState<StalenessFilter>('any');
  /** MM-121: server-computed facet counts over the FULL corpus. The client's
   *  200-page load used to undercount every pill once the corpus grew past
   *  the cap (the screenshot defect: 25+170 pills vs a 295-page corpus). */
  const [facets, setFacets] = useState<MMFacets | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<MMSearchHit[] | null>(null);
  /** Fallback drawer slug; only used when the routed page gives no onSelectRow. */
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  /** Assumptions queue collapsed state (component state only, per card). */
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  /** Guards the "default expanded when there are items" one-time init. */
  const queueInitRef = useRef(false);
  const [queueCount, setQueueCount] = useState(0);
  /** MM-116: the server's FULL statement-group total (the queue caps at 100
   *  on screen; the header must show how many remain unreviewed). */
  const [queueTotal, setQueueTotal] = useState(0);
  /** MM-64 (UI-14): grouping controls + the bulk related-graph cache.
   *  groupByMode 'none' is the default (flat table, as before). */
  const [groupByMode, setGroupByMode] = useState<GroupByMode>('none');
  const [maxMembersInput, setMaxMembersInput] = useState(String(MAX_MEMBERS_DEFAULT));
  const [groupMax, setGroupMax] = useState(MAX_MEMBERS_DEFAULT);
  /** MM-111 defect 3: the corpus-derived default (defaultMaxMembersFor) is
   *  applied ONCE, when pages first arrive and only while the user has not
   *  touched the input — a user-set value is never clobbered by a reload.
   *  The initial state stays MAX_MEMBERS_DEFAULT-derived until first load. */
  const groupMaxInitRef = useRef(false);
  /** slug -> see_also edges from GET /related-graph; null = not loaded. */
  const [graphEdges, setGraphEdges] = useState<Map<string, MMRelatedEdge[]> | null>(null);
  /** True when the bulk endpoint failed or is absent (404): graph mode then
   *  falls back to the flat table with a notice, never crashes. */
  const [graphFailed, setGraphFailed] = useState(false);
  /** Expanded group labels. MM-111 defect 2: Erik's ruling 2026-12-16
   *  OVERRIDES the card's default-expanded mandate — groups default
   *  COLLAPSED and the overview shows group labels and counts, not member
   *  lists. Inverting the state model (an "expanded" set instead of a
   *  "collapsed" one) makes dynamically arriving groups default collapsed
   *  for free; a group is expanded only when explicitly toggled. */
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());

  const loadState = () => {
    mmState()
      .then(setState)
      .catch(() => setState(undefined));
  };

  const loadPages = useCallback(() => {
    setLoading(true);
    mmPages({
      lifecycle: lifecycleFilter || undefined,
      status: statusFilter || undefined,
      domain: domainFilter || undefined, // MM-120
      limit: 200,
    })
      .then((res) => {
        const loaded = res.pages ?? [];
        setPages(loaded);
        setTotal(res.total ?? 0);
        setFacets(res.facets ?? null);
        setLoadError(null);
        if (!groupMaxInitRef.current && loaded.length) {
          groupMaxInitRef.current = true;
          // MM-111 defect 4: a persisted per-user value wins over the
          // corpus-derived default; no user id -> skip persistence, keep
          // the derived default.
          const persisted = readGroupMax(user?.id);
          const derived = persisted ?? defaultMaxMembersFor(loaded.length);
          setMaxMembersInput(String(derived));
          setGroupMax(derived);
        }
      })
      .catch((e) => {
        setPages([]);
        setTotal(0);
        setLoadError((e?.message as string) || String(e));
      })
      .finally(() => setLoading(false));
  }, [lifecycleFilter, statusFilter, domainFilter, user?.id]);

  useEffect(() => {
    loadState();
  }, []);

  useEffect(() => {
    // refreshKey is an external reload trigger; its value is not read here.
    loadPages();
  }, [loadPages, refreshKey]);

  /** MM-65 (scope D): hand the loaded pages to the host so related-page
   *  navigation can resolve a slug to a real MMPage. */
  useEffect(() => {
    onPagesLoaded?.(pages);
  }, [pages, onPagesLoaded]);

  const handleSearch = () => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    mmSearch({ query: q, limit: 20 })
      .then((res) => setSearchHits(res.hits ?? []))
      .catch(() => {
        setSearchHits([]);
        showToast({ message: localize('com_ui_mm_review_search_failed'), status: 'error' });
      });
  };

  /** Unfiltered fetch used only for the legend count chips and search-hit
   *  slug resolution (search hits are page-level slugs). */
  const [allPages, setAllPages] = useState<MMPage[]>([]);
  useEffect(() => {
    mmPages({ limit: 200 })
      .then((res) => setAllPages(res.pages ?? []))
      .catch(() => setAllPages([]));
  }, [loadPages]);

  /** MM-64 (UI-14): the bulk related-graph, fetched ONCE (lazy: only when the
   *  user first picks graph mode) and cached. One round trip instead of one
   *  per page; failure or a missing endpoint (404) degrades graph mode to the
   *  flat table with a notice. */
  useEffect(() => {
    if (groupByMode !== 'graph' || graphEdges || graphFailed) return;
    let cancelled = false;
    mmRelatedGraph()
      .then((res) => {
        if (cancelled) return;
        const map = new Map<string, MMRelatedEdge[]>();
        for (const node of res.nodes ?? []) map.set(node.slug, node.see_also ?? []);
        setGraphEdges(map);
      })
      .catch(() => {
        if (!cancelled) setGraphFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [groupByMode, graphEdges, graphFailed]);

  const displayed = useMemo(() => {
    let base: MMPage[];
    if (searchHits) {
      const bySlug = new Map(allPages.map((p) => [p.slug, p]));
      base = searchHits
        .map(
          (h) => bySlug.get(h.slug ?? '') ?? ({ slug: h.slug ?? h.id, subject: h.name } as MMPage),
        )
        .filter((p) => p.slug);
    } else {
      base = pages;
    }
    if (stalenessFilter === 'any') return base;
    return base.filter((p) => {
      const s = stalenessOf(p);
      if (stalenessFilter === 'fresh') return s === 'fresh';
      // 'stale' includes stale-unknown (no derivable date).
      return s !== 'fresh';
    });
  }, [searchHits, pages, allPages, stalenessFilter]);

  /** MM-64 (UI-14): the displayed set partitioned into groups. The partition
   *  is recomputed deterministically over the POST-FILTER displayed set;
   *  graph mode merges the bulk endpoint's edges onto the pages (the
   *  projection's own see_also wins when present). When the endpoint failed
   *  or is absent, graph mode falls back to the flat table. */
  const groups = useMemo(() => {
    if (groupByMode === 'none') return null;
    if (groupByMode === 'graph') {
      if (!graphEdges || graphFailed) return null;
      const withEdges: MMGroupInput[] = displayed.map((p) => {
        const projected = Array.isArray(p.see_also) ? (p.see_also as MMRelatedEdge[]) : undefined;
        const merged = projected && projected.length ? projected : graphEdges.get(p.slug);
        return merged ? { ...p, see_also: merged } : p;
      });
      return groupPages(withEdges, { mode: 'graph', maxMembers: groupMax });
    }
    return null;
  }, [groupByMode, displayed, graphEdges, graphFailed, groupMax]);

  const legendCounts = useMemo(() => {
    const counts: Record<string, number> = {
      assumption: 0,
      confirmed: 0,
      tombstone: 0,
      superseded: 0,
    };
    if (facets) {
      for (const k of Object.keys(counts)) counts[k] = facets.lifecycle[k] ?? 0;
      return counts;
    }
    for (const p of allPages) {
      const lc = (p.lifecycle as string) || '';
      if (lc in counts) counts[lc] += 1;
    }
    return counts;
  }, [allPages, facets]);

  /** MM-121: status pill counts (server facets when present). */
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = { active: 0, tombstone: 0 };
    if (facets) {
      for (const k of Object.keys(counts)) counts[k] = facets.status[k] ?? 0;
      return counts;
    }
    for (const p of allPages) {
      const st = (p.status as string) || '';
      if (st in counts) counts[st] += 1;
    }
    return counts;
  }, [allPages, facets]);

  /** MM-121: freshness pill counts. 'stale' includes stale-unknown, the same
   *  rule the displayed-set filter uses. */
  const stalenessCounts = useMemo(() => {
    const counts: Record<string, number> = { fresh: 0, stale: 0 };
    if (facets) {
      counts.fresh = facets.staleness.fresh ?? 0;
      counts.stale = facets.staleness.stale ?? 0;
      return counts;
    }
    for (const p of allPages) {
      const st = stalenessOf(p);
      counts[st === 'fresh' ? 'fresh' : 'stale'] += 1;
    }
    return counts;
  }, [allPages, facets]);

  /** MM-120: per-domain page counts for the domain pills. A page counts
   *  toward EVERY domain in its `domains` set (a page can hold facts from
   *  several domains). 'unsegmented' counts pages with no domains stamp. */
  const domainCounts = useMemo(() => {
    const counts: Record<string, number> = {
      personal: 0,
      reflection: 0,
      world: 0,
      unsegmented: 0,
    };
    if (facets) {
      for (const k of Object.keys(counts)) counts[k] = facets.domain[k] ?? 0;
      return counts;
    }
    for (const p of allPages) {
      const domains = (p as { domains?: string[] }).domains;
      if (!domains || domains.length === 0) {
        counts.unsegmented += 1;
      } else {
        for (const d of domains) if (d in counts) counts[d] += 1;
      }
    }
    return counts;
  }, [allPages, facets]);

  const handleRowClick = (page: MMPage) => {
    if (onSelectRow) {
      onSelectRow(page);
    } else {
      setSelectedSlug(page.slug);
    }
  };

  const handleQueueCount = (count: number, total: number) => {
    setQueueCount(count);
    setQueueTotal(total);
    if (!queueInitRef.current) {
      queueInitRef.current = true;
      setQueueCollapsed(count === 0);
    }
  };

  return (
    <div
      role="region"
      aria-labelledby={headingId}
      className="flex h-full w-full flex-col overflow-hidden pt-2"
    >
      <PanelHeader
        title={localize('com_ui_mm_review')}
        titleId={headingId}
        action={
          <div className="flex items-center gap-1">
            <StateChip state={state} />
            <TooltipAnchor
              description={localize('com_ui_mm_review_reload')}
              side="bottom"
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={localize('com_ui_mm_review_reload')}
                  onClick={() => {
                    loadState();
                    loadPages();
                  }}
                >
                  <RefreshCw className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          </div>
        }
        search={
          <FilterInput
            inputId="mm-review-search"
            label={localize('com_ui_mm_review_search')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSearch();
            }}
          />
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={handleSearch}
            aria-label={localize('com_ui_mm_review_search_action')}
          >
            <Search className="size-3.5" aria-hidden="true" />
          </Button>
          {searchHits && (
            <Button size="sm" variant="ghost" onClick={() => setSearchHits(null)}>
              {localize('com_ui_mm_review_clear')}
            </Button>
          )}
          {/* MM-121: the dropdowns are gone (Erik 2026-12-17: pills only,
              they compose as AND across rows). The clear chip is the
              affordance the dropdowns got for free. */}
          {(lifecycleFilter || statusFilter || domainFilter || stalenessFilter !== 'any') && (
            <Button
              size="sm"
              variant="ghost"
              data-testid="mm-clear-filters"
              onClick={() => {
                setLifecycleFilter('');
                setStatusFilter('');
                setDomainFilter('');
                setStalenessFilter('any');
              }}
            >
              {localize('com_ui_mm_review_clear_filters')}
            </Button>
          )}
          <span className="text-text-secondary ms-auto text-xs">
            {searchHits
              ? localize('com_ui_mm_review_hits', { count: displayed.length })
              : localize('com_ui_mm_review_pages_count', { count: total })}
          </span>
        </div>
        {/* MM-121: one pill row per facet (status, lifecycle, freshness,
            domain). Within a row the pills OR; across rows they AND. Counts
            come from the server's full-corpus facets when present. The unit
            hints keep the rows from being read as one vocabulary (MM-116). */}
        <div className="mt-2 flex flex-col gap-1.5">
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={localize('com_ui_mm_review_filter_group_lifecycle')}
          >
            <span className="text-text-secondary text-xs" data-testid="mm-lifecycle-unit">
              {localize('com_ui_mm_review_lifecycle_unit')}
            </span>
            {LIFECYCLE_VALUES.map((lc) => (
              <LifecycleChip
                key={lc}
                value={lc}
                count={legendCounts[lc]}
                active={lifecycleFilter === lc}
                labelKey={LIFECYCLE_CHIP_KEYS[lc]}
                onToggle={(value) => setLifecycleFilter((cur) => (cur === value ? '' : value))}
              />
            ))}
            <HelpButton
              helpKey="com_ui_mm_review_help_legend"
              targetKey="com_ui_mm_review_filter_group_lifecycle"
            />
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={localize('com_ui_mm_review_filter_group_status')}
          >
            <span className="text-text-secondary text-xs" data-testid="mm-status-unit">
              {localize('com_ui_mm_review_status_unit')}
            </span>
            {STATUS_VALUES.map((st) => (
              <LifecycleChip
                key={st}
                value={st}
                count={statusCounts[st]}
                active={statusFilter === st}
                labelKey={STATUS_CHIP_KEYS[st]}
                testidPrefix="mm-status-chip"
                onToggle={(value) => setStatusFilter((cur) => (cur === value ? '' : value))}
              />
            ))}
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={localize('com_ui_mm_review_filter_group_staleness')}
          >
            <span className="text-text-secondary text-xs" data-testid="mm-staleness-unit">
              {localize('com_ui_mm_review_staleness_unit')}
            </span>
            {STALENESS_VALUES.map((st) => (
              <LifecycleChip
                key={st}
                value={st}
                count={stalenessCounts[st]}
                active={stalenessFilter === st}
                labelKey={STALENESS_CHIP_KEYS[st]}
                testidPrefix="mm-staleness-chip"
                onToggle={(value) =>
                  setStalenessFilter((cur) => (cur === value ? 'any' : (value as StalenessFilter)))
                }
              />
            ))}
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={localize('com_ui_mm_review_filter_group_domain')}
          >
            <span className="text-text-secondary text-xs" data-testid="mm-domain-unit">
              {localize('com_ui_mm_review_domain_unit')}
            </span>
            {DOMAIN_VALUES.map((d) => (
              <LifecycleChip
                key={d}
                value={d}
                count={domainCounts[d]}
                active={domainFilter === d}
                labelKey={LIFECYCLE_CHIP_KEYS[d]}
                testidPrefix="mm-domain-chip"
                onToggle={(value) => setDomainFilter((cur) => (cur === value ? '' : value))}
              />
            ))}
          </div>
        </div>
        {/* MM-64 (UI-14) / MM-133: grouping control. Erik's ruling 2026-12-18:
            graph is the sole meaningful grouping mode, so the drop-down became
            a toggle: "Group according to graph" (app-standard Switch,
            PassToggleCard pattern). maxMembers input clamped 4..60. */}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {/* MM-115 follow-up: the control carries a VISIBLE text label (not
              just aria-label), kept from the drop-down era. */}
          <label className="text-text-secondary flex items-center gap-1.5 text-xs">
            {localize('com_ui_mm_review_group_toggle_label')}
            <Switch
              checked={groupByMode === 'graph'}
              onCheckedChange={(checked) => setGroupByMode(checked ? 'graph' : 'none')}
              aria-label={localize('com_ui_mm_review_group_toggle_label')}
              data-testid="mm-group-mode"
            />
          </label>
          {groupByMode === 'graph' && (
            <label className="text-text-secondary flex items-center gap-1 text-xs">
              {localize('com_ui_mm_review_group_max_label')}
              <input
                type="number"
                className="border-border-medium bg-surface-secondary text-text-primary h-8 w-16 rounded-md border px-2 text-xs"
                data-testid="mm-group-max"
                min={MAX_MEMBERS_MIN}
                max={MAX_MEMBERS_MAX}
                value={maxMembersInput}
                onChange={(e) => {
                  setMaxMembersInput(e.target.value);
                  const clamped = clampGroupMax(e.target.value);
                  setGroupMax(clamped);
                  // MM-111 defect 4: persist the clamped value per user.
                  writeGroupMax(user?.id, clamped);
                }}
              />
            </label>
          )}
          {groupByMode === 'graph' && graphFailed && (
            <span className="text-text-secondary text-xs" data-testid="mm-group-graph-fallback">
              {localize('com_ui_mm_review_group_graph_unavailable')}
            </span>
          )}
        </div>
      </PanelHeader>

      {/* Assumptions queue (m4): above the table, collapsible. */}
      <div className="border-border-medium border-b">
        <button
          type="button"
          className="text-text-secondary hover:text-text-primary flex w-full items-center gap-1 px-3 py-1.5 text-xs font-medium"
          aria-expanded={!queueCollapsed}
          onClick={() => setQueueCollapsed((v) => !v)}
        >
          {queueCollapsed ? (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="size-3.5" aria-hidden="true" />
          )}
          {queueCount < queueTotal
            ? localize('com_ui_mm_review_assumptions_title_partial', {
                count: queueCount,
                total: queueTotal,
              })
            : localize('com_ui_mm_review_assumptions_title', {
                count: queueCount,
                total: queueTotal,
              })}
        </button>
        {!queueCollapsed && (
          <div className="max-h-48 overflow-y-auto">
            <AssumptionsQueue onCount={handleQueueCount} onSelectPage={handleRowClick} />
          </div>
        )}
      </div>

      <PanelContent
        isLoading={loading}
        skeleton={
          <div className="space-y-2 p-3" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="bg-surface-tertiary h-10 animate-pulse rounded-md" />
            ))}
          </div>
        }
        className="px-3 pb-3"
      >
        <PagesBody
          loadError={loadError}
          isEmpty={displayed.length === 0}
          emptyKey={searchHits ? 'com_ui_mm_review_no_matches' : 'com_ui_mm_review_no_pages'}
          onRetry={() => {
            loadState();
            loadPages();
          }}
        >
          <table className="w-full text-left text-sm">
            <thead className="text-text-secondary text-xs">
              <tr>
                <th className="py-1.5 pe-2 font-medium">
                  {localize('com_ui_mm_review_col_subject')}
                </th>
                <th className="py-1.5 pe-2 font-medium">
                  {localize('com_ui_mm_review_col_status')}
                </th>
                <th className="py-1.5 pe-2 font-medium">
                  {localize('com_ui_mm_review_col_lifecycle')}
                </th>
                <th className="py-1.5 pe-2 font-medium">
                  {localize('com_ui_mm_review_col_facts')}
                </th>
                <th className="py-1.5 font-medium">{localize('com_ui_mm_review_col_staleness')}</th>
              </tr>
            </thead>
            <tbody>
              {groups
                ? groups.flatMap((g) => {
                    // U12/R3 (wg-browser): a group renders only when >=1 of
                    // its members survives the active filter; fully
                    // filtered-out groups vanish. The partition itself was
                    // computed over the displayed (post-filter) set, so this
                    // guard also covers groups whose members were filtered
                    // out between renders.
                    if (!g.members.length) return [];
                    const label = g.label ?? '';
                    const collapsed = !expandedGroups.has(label);
                    const header = (
                      <tr
                        key={`group-${label}`}
                        data-testid={`mm-group-${label}`}
                        className="border-border-medium bg-surface-secondary border-t"
                      >
                        <td colSpan={5} className="px-1 py-1">
                          <button
                            type="button"
                            className="text-text-primary flex items-center gap-1 text-xs font-medium"
                            aria-expanded={!collapsed}
                            data-testid={`mm-group-toggle-${label}`}
                            onClick={() =>
                              setExpandedGroups((cur) => {
                                const next = new Set(cur);
                                if (next.has(label)) next.delete(label);
                                else next.add(label);
                                return next;
                              })
                            }
                          >
                            {collapsed ? (
                              <ChevronRight className="size-3.5" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="size-3.5" aria-hidden="true" />
                            )}
                            {label || localize('com_ui_mm_review_group_ungrouped')}
                            <span className="text-text-secondary font-normal">
                              {localize('com_ui_mm_review_group_count', {
                                count: g.members.length,
                              })}
                            </span>
                          </button>
                        </td>
                      </tr>
                    );
                    const rows = collapsed
                      ? []
                      : g.members.map((m) => (
                          <PageRow key={m.slug} page={m as MMPage} onRowClick={handleRowClick} />
                        ));
                    return [header, ...rows];
                  })
                : displayed.map((p) => (
                    <PageRow key={p.slug} page={p} onRowClick={handleRowClick} />
                  ))}
            </tbody>
          </table>
        </PagesBody>
      </PanelContent>

      {/* Fallback drawer: only when the routed page provides no onSelectRow. */}
      {!onSelectRow && selectedSlug && (
        <MMDetailDrawer slug={selectedSlug} onClose={() => setSelectedSlug(null)} />
      )}
    </div>
  );
}
