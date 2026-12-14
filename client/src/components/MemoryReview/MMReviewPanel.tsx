import { useMemo, useState, useEffect, useId, useCallback, useRef } from 'react';
import { Button, FilterInput, TooltipAnchor, useToastContext } from '@librechat/client';
import {
  Search,
  RefreshCw,
  Download,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  CircleHelp,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import { mmState, mmPages, mmSearch, mmIngest, MMPage, MMSearchHit, MMState } from './api';
import { PanelHeader, PanelContent } from '~/components/ui';
import AssumptionsQueue from './AssumptionsQueue';
import MMDetailDrawer from './MMDetailDrawer';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const LIFECYCLES = ['', 'assumption', 'confirmed', 'tombstone', 'superseded'];
const STATUSES = ['', 'active', 'confirmed', 'draft', 'archived'];
/** Client-side staleness filter states: any / fresh / stale. */
const STALENESS = ['any', 'fresh', 'stale'] as const;
type StalenessFilter = (typeof STALENESS)[number];

/** Staleness window in days (mirrors the WP-C server-side marker window). */
const STALE_AFTER_DAYS = 90;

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
function HelpButton({ helpKey, targetKey }: { helpKey: TranslationKeys; targetKey: TranslationKeys }) {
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
        <Button size="sm" variant="outline" className="border-border-medium mt-2" onClick={onRetry}>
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
}: {
  onSelectRow?: (page: MMPage) => void;
  /** Bumped by the host (e.g. after a resolve in DetailRegion) to reload the
   *  page table; any change triggers the loadPages effect. */
  refreshKey?: number;
} = {}) {
  const localize = useLocalize();
  const headingId = useId();
  const { showToast } = useToastContext();

  const [state, setState] = useState<MMState | undefined>(undefined);
  const [pages, setPages] = useState<MMPage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  /** Explicit pages-fetch failure: rendered as an error box, never as empty. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lifecycleFilter, setLifecycleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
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
      limit: 200,
    })
      .then((res) => {
        setPages(res.pages ?? []);
        setTotal(res.total ?? 0);
        setLoadError(null);
      })
      .catch((e) => {
        setPages([]);
        setTotal(0);
        setLoadError((e?.message as string) || String(e));
      })
      .finally(() => setLoading(false));
  }, [lifecycleFilter, statusFilter]);

  useEffect(() => {
    loadState();
  }, []);

  useEffect(() => {
    // refreshKey is an external reload trigger; its value is not read here.
    loadPages();
  }, [loadPages, refreshKey]);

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

  const [ingesting, setIngesting] = useState(false);
  const handleIngest = () => {
    setIngesting(true);
    mmIngest({})
      .then((res) => {
        showToast({
          message: localize('com_ui_mm_review_ingest_done', {
            ledger: String(res.ledger.ok),
            pages: String(res.pages.ok),
            skipped: String(res.ledger.skipped + res.pages.skipped),
          }),
          status: 'success',
        });
        loadState();
        loadPages();
      })
      .catch((e) =>
        showToast({
          message: localize('com_ui_mm_review_ingest_failed', { error: e?.message ?? String(e) }),
          status: 'error',
        }),
      )
      .finally(() => setIngesting(false));
  };

  /** Unfiltered fetch used only for the legend count chips and search-hit
   *  slug resolution (search hits are page-level slugs). */
  const [allPages, setAllPages] = useState<MMPage[]>([]);
  useEffect(() => {
    mmPages({ limit: 200 })
      .then((res) => setAllPages(res.pages ?? []))
      .catch(() => setAllPages([]));
  }, [loadPages]);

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

  const legendCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const lc of ['assumption', 'confirmed', 'tombstone', 'superseded']) counts[lc] = 0;
    for (const p of allPages) {
      const lc = (p.lifecycle as string) || '';
      if (lc in counts) counts[lc] += 1;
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

  const handleQueueCount = (count: number) => {
    setQueueCount(count);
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
              description={localize('com_ui_mm_review_ingest_tip')}
              side="bottom"
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={localize('com_ui_mm_review_ingest_tip')}
                  disabled={ingesting}
                  onClick={handleIngest}
                >
                  <Download className="size-4" aria-hidden="true" />
                </Button>
              }
            />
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
            className="border-border-medium shrink-0"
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
          {(['assumption', 'confirmed', 'tombstone', 'superseded'] as const).map((lc) => (
            <LifecycleChip
              key={lc}
              value={lc}
              count={legendCounts[lc]}
              active={lifecycleFilter === lc}
              onToggle={(value) => setLifecycleFilter((cur) => (cur === value ? '' : value))}
            />
          ))}
          <HelpButton
            helpKey="com_ui_mm_review_help_legend"
            targetKey="com_ui_mm_review_legend_group"
          />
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
          {localize('com_ui_mm_review_assumptions_title', { count: queueCount })}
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
              {displayed.map((p) => (
                <tr
                  key={p.slug}
                  data-testid={`mm-page-row-${p.slug}`}
                  className="border-border-medium hover:bg-surface-hover cursor-pointer border-t"
                  onClick={() => handleRowClick(p)}
                >
                  <td className="py-1.5 pe-2">
                    <span className="text-text-primary font-medium">
                      {(p.subject as string) || p.slug}
                    </span>
                    <span className="text-text-secondary ms-1 text-xs">{p.slug}</span>
                  </td>
                  <td className="text-text-secondary py-1.5 pe-2 text-xs">
                    {(p.status as string) || '—'}
                  </td>
                  <td className="text-text-secondary py-1.5 pe-2 text-xs">
                    {(p.lifecycle as string) || '—'}
                  </td>
                  <td className="text-text-secondary py-1.5 pe-2 text-xs">
                    {Array.isArray(p.facts) ? p.facts.length : 0}
                  </td>
                  <td className="text-text-secondary py-1.5 text-xs">
                    {localize(`com_ui_mm_review_staleness_${stalenessOf(p)}`)}
                  </td>
                </tr>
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
