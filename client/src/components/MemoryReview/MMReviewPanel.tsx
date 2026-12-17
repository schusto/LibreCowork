import { useMemo, useState, useEffect, useId, useCallback, useRef } from 'react';
import { Button, FilterInput, TooltipAnchor, useToastContext } from '@librechat/client';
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
import type { _GroupMode } from './grouping';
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
} from './api';
import {
  groupPages,
  defaultMaxMembersFor,
  MAX_MEMBERS_DEFAULT,
  MAX_MEMBERS_MAX,
  MAX_MEMBERS_MIN,
} from './grouping';
import { PanelHeader, PanelContent } from '~/components/ui';
import AssumptionsQueue from './AssumptionsQueue';
import MMDetailDrawer from './MMDetailDrawer';
import { useLocalize, useAuthContext } from '~/hooks';
import { readGroupMax, writeGroupMax } from './groupPrefs';
import { cn } from '~/utils';

const LIFECYCLES = ['', 'assumption', 'confirmed', 'tombstone', 'superseded'];
const STATUSES = ['', 'active', 'confirmed', 'draft', 'archived'];
/** Client-side staleness filter states: any / fresh / stale. */
const STALENESS = ['any', 'fresh', 'stale'] as const;
type StalenessFilter = (typeof STALENESS)[number];

/** Staleness window in days (mirrors the WP-C server-side marker window). */
const STALE_AFTER_DAYS = 90;

/** MM-64 (UI-14): grouping modes for the learnings table. 'none' is the flat
 *  default (the table renders exactly as before); 'graph' ports wg-browser
 *  cluster.js component mode over the MM-65 projected see_also edges;
 *  'subject' is the trivial slug/subject fallback. */
const GROUP_MODES = ['none', 'graph', 'subject'] as const;
type GroupByMode = (typeof GROUP_MODES)[number];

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
}: {
  value: string;
  count: number;
  active: boolean;
  onToggle: (value: string) => void;
}) {
  const localize = useLocalize();
  return (
    <button
      type="button"
      aria-pressed={active}
      data-testid={`mm-legend-chip-${value}`}
      className={cn(
        'rounded-full border px-2 py-0.5 text-xs',
        active
          ? 'border-border-medium bg-surface-hover text-text-primary'
          : 'border-border-medium text-text-secondary hover:bg-surface-hover',
      )}
      onClick={() => onToggle(value)}
    >
      {localize(`com_ui_mm_review_lifecycle_${value}` as TranslationKeys)} ({count})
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
        {localize(`com_ui_mm_review_staleness_${stalenessOf(p)}`)}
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
  }, [lifecycleFilter, statusFilter, domainFilter]);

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
    return groupPages(displayed, { mode: 'subject' });
  }, [groupByMode, displayed, graphEdges, graphFailed, groupMax]);

  const legendCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const lc of ['assumption', 'confirmed', 'tombstone', 'superseded']) counts[lc] = 0;
    for (const p of allPages) {
      const lc = (p.lifecycle as string) || '';
      if (lc in counts) counts[lc] += 1;
    }
    return counts;
  }, [allPages]);

  /** MM-120: per-domain page counts for the domain pills. A page counts
   *  toward EVERY domain in its `domains` set (a page can hold facts from
   *  several domains). 'unsegmented' counts pages with no domains stamp. */
  const domainCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const d of ['personal', 'reflection', 'world', 'unsegmented']) counts[d] = 0;
    for (const p of allPages) {
      const domains = (p as { domains?: string[] }).domains;
      if (!domains || domains.length === 0) {
        counts.unsegmented += 1;
      } else {
        for (const d of domains) if (d in counts) counts[d] += 1;
      }
    }
    return counts;
  }, [allPages]);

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
          <div className="relative inline-flex items-center">
            <select
              className="border-border-medium bg-surface-secondary text-text-primary h-8 w-auto max-w-full min-w-0 rounded-md border [background-image:none] ps-2 pe-7 text-xs"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label={localize('com_ui_mm_review_status_filter')}
            >
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s
                    ? localize(`com_ui_mm_review_status_${s}` as TranslationKeys)
                    : localize('com_ui_mm_review_status_any')}
                </option>
              ))}
            </select>
            <ChevronDown
              className="text-text-secondary pointer-events-none absolute end-2 size-3.5"
              aria-hidden="true"
            />
          </div>
          <div className="relative inline-flex items-center">
            <select
              className="border-border-medium bg-surface-secondary text-text-primary h-8 w-auto max-w-full min-w-0 rounded-md border [background-image:none] ps-2 pe-7 text-xs"
              value={lifecycleFilter}
              onChange={(e) => setLifecycleFilter(e.target.value)}
              aria-label={localize('com_ui_mm_review_lifecycle_filter')}
            >
              {LIFECYCLES.map((l) => (
                <option key={l} value={l}>
                  {l
                    ? localize(`com_ui_mm_review_lifecycle_${l}` as TranslationKeys)
                    : localize('com_ui_mm_review_lifecycle_any')}
                </option>
              ))}
            </select>
            <ChevronDown
              className="text-text-secondary pointer-events-none absolute end-2 size-3.5"
              aria-hidden="true"
            />
          </div>
          <div className="relative inline-flex items-center">
            <select
              className="border-border-medium bg-surface-secondary text-text-primary h-8 w-auto max-w-full min-w-0 rounded-md border [background-image:none] ps-2 pe-7 text-xs"
              value={stalenessFilter}
              onChange={(e) => setStalenessFilter(e.target.value as StalenessFilter)}
              aria-label={localize('com_ui_mm_review_staleness_filter')}
            >
              {STALENESS.map((s) => (
                <option key={s} value={s}>
                  {localize(`com_ui_mm_review_staleness_${s}`)}
                </option>
              ))}
            </select>
            <ChevronDown
              className="text-text-secondary pointer-events-none absolute end-2 size-3.5"
              aria-hidden="true"
            />
          </div>
          <HelpButton
            helpKey="com_ui_mm_review_help_filters"
            targetKey="com_ui_mm_review_status_filter"
          />
          <span className="text-text-secondary ms-auto text-xs">
            {searchHits
              ? localize('com_ui_mm_review_hits', { count: displayed.length })
              : localize('com_ui_mm_review_pages_count', { count: total })}
          </span>
        </div>
        {/* Legend chips: toggle the lifecycle filter, with per-lifecycle counts. */}
        <div
          className="mt-2 flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={localize('com_ui_mm_review_legend_group')}
        >
          {/* MM-116: the pills count PAGES; the queue counts STATEMENTS.
              A visible unit hint keeps the two numbers from being read as
              a contradiction (Erik 2026-12-16: 27 vs 100). */}
          <span
            className="text-text-secondary text-xs"
            data-testid="mm-legend-unit"
          >
            {localize('com_ui_mm_review_legend_pages_unit')}
          </span>
          {(['assumption', 'confirmed', 'tombstone', 'superseded'] as const).map((lc) => (
            <LifecycleChip
              key={lc}
              value={lc}
              count={legendCounts[lc]}
              active={lifecycleFilter === lc}
              onToggle={(value) => setLifecycleFilter((cur) => (cur === value ? '' : value))}
            />
          ))}
          {/* MM-120: the domain pills. The producing prompt's domain:
              personal (personal-learning) | reflection (agent-improvement) |
              world (memory-extraction) | unsegmented (legacy, never guessed).
              A page counts toward every domain in its `domains` set. */}
          <span
            className="text-text-secondary text-xs"
            data-testid="mm-domain-unit"
          >
            {localize('com_ui_mm_review_domain_unit')}
          </span>
          {(['personal', 'reflection', 'world', 'unsegmented'] as const).map((d) => (
            <LifecycleChip
              key={d}
              value={d}
              count={domainCounts[d]}
              active={domainFilter === d}
              onToggle={(value) => setDomainFilter((cur) => (cur === value ? '' : value))}
            />
          ))}
          <HelpButton
            helpKey="com_ui_mm_review_help_legend"
            targetKey="com_ui_mm_review_legend_group"
          />
        </div>
        {/* MM-64 (UI-14): grouping controls (wg-browser app.js pattern:
            groupBy select + maxMembers input clamped 4..60, default 12). */}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div className="relative inline-flex items-center gap-1">
            {/* MM-115 follow-up: Erik 2026-12-16 — the select had only an
                aria-label (screen-reader only, invisible on screen). A
                visible text label now names the control. */}
            <span className="text-text-secondary text-xs">
              {localize('com_ui_mm_review_group_mode_label')}
            </span>
            <select
              className="border-border-medium bg-surface-secondary text-text-primary h-8 w-auto max-w-full min-w-0 rounded-md border [background-image:none] ps-2 pe-7 text-xs"
              value={groupByMode}
              data-testid="mm-group-mode"
              onChange={(e) => setGroupByMode(e.target.value as GroupByMode)}
              aria-label={localize('com_ui_mm_review_group_mode_label')}
            >
              {GROUP_MODES.map((m) => (
                <option key={m} value={m}>
                  {localize(`com_ui_mm_review_group_mode_${m}` as TranslationKeys)}
                </option>
              ))}
            </select>
            <ChevronDown
              className="text-text-secondary pointer-events-none absolute end-2 size-3.5"
              aria-hidden="true"
            />
          </div>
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
