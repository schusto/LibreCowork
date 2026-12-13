import { useMemo, useState, useEffect, useId } from 'react';
import { Search, RefreshCw, Download } from 'lucide-react';
import {
  Button,
  FilterInput,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import { PanelHeader, PanelContent } from '~/components/ui';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import {
  mmState,
  mmPages,
  mmSearch,
  mmIngest,
  MMPage,
  MMSearchHit,
  MMState,
} from './api';
import MMDetailDrawer from './MMDetailDrawer';

const LIFECYCLES = ['', 'assumption', 'confirmed', 'tombstone', 'superseded'];
const STATUSES = ['', 'active', 'confirmed', 'draft', 'archived'];

/** Coexistence state chip: shows whether the MM module is the source of truth. */
function StateChip({ state }: { state?: MMState }) {
  if (!state) return null;
  const active = state.mmEnabled;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
        active
          ? 'bg-success/15 text-success'
          : 'bg-surface-hover text-text-secondary',
      )}
      title={
        active
          ? `MM active${state.frozenAt ? ` (frozen at ${state.frozenAt})` : ''}; upstream writes frozen, reads open`
          : 'MM inactive; upstream memory is the source of truth'
      }
    >
      <span
        className={cn('size-1.5 rounded-full', active ? 'bg-success' : 'bg-text-secondary')}
      />
      {active ? 'MM active' : 'MM off'}
    </span>
  );
}

export default function MMReviewPanel() {
  const localize = useLocalize();
  const headingId = useId();
  const { showToast } = useToastContext();

  const [state, setState] = useState<MMState | undefined>(undefined);
  const [pages, setPages] = useState<MMPage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [lifecycleFilter, setLifecycleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<MMSearchHit[] | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);

  const loadState = () => {
    mmState().then(setState).catch(() => setState(undefined));
  };

  const loadPages = () => {
    setLoading(true);
    mmPages({ lifecycle: lifecycleFilter || undefined, status: statusFilter || undefined, limit: 200 })
      .then((res) => {
        setPages(res.pages ?? []);
        setTotal(res.total ?? 0);
      })
      .catch(() => {
        setPages([]);
        setTotal(0);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadState();
  }, []);

  useEffect(() => {
    loadPages();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lifecycleFilter, statusFilter]);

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
        showToast({ message: 'Search failed', status: 'error' });
      });
  };

  const [ingesting, setIngesting] = useState(false);
  const handleIngest = () => {
    setIngesting(true);
    mmIngest({})
      .then((res) => {
        showToast({
          message: `Imported ${res.ledger.ok} ledger rows, ${res.pages.ok} pages (${res.ledger.skipped + res.pages.skipped} skipped)`,
          status: 'success',
        });
        loadState();
        loadPages();
      })
      .catch((e) => showToast({ message: `Import failed: ${e?.message ?? e}`, status: 'error' }))
      .finally(() => setIngesting(false));
  };

  const displayed = useMemo(() => {
    if (searchHits) {
      const bySlug = new Map(pages.map((p) => [p.slug, p]));
      return searchHits
        .map((h) => bySlug.get(h.slug ?? '') ?? ({ slug: h.slug ?? h.id, subject: h.name } as MMPage))
        .filter((p) => p.slug);
    }
    return pages;
  }, [searchHits, pages]);

  return (
    <div
      role="region"
      aria-labelledby={headingId}
      className="flex h-full w-full flex-col overflow-hidden pt-2"
    >
      <PanelHeader
        title={localize('com_ui_mm_review') || 'Memory Review'}
        titleId={headingId}
        action={
          <div className="flex items-center gap-1">
            <StateChip state={state} />
            <TooltipAnchor
              description="Import live work-graph state"
              side="bottom"
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label="Import live work-graph state"
                  disabled={ingesting}
                  onClick={handleIngest}
                >
                  <Download className="size-4" aria-hidden="true" />
                </Button>
              }
            />
            <TooltipAnchor
              description="Reload"
              side="bottom"
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label="Reload"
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
            label="Search the memory store"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSearch();
            }}
          />
        }
      >
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={handleSearch}
            aria-label="Search"
          >
            <Search className="size-3.5" aria-hidden="true" />
          </Button>
          {searchHits && (
            <Button size="sm" variant="ghost" onClick={() => setSearchHits(null)}>
              Clear
            </Button>
          )}
          <select
            className="h-8 rounded-md border border-border bg-surface px-2 text-xs"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Status filter"
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s || 'any status'}
              </option>
            ))}
          </select>
          <select
            className="h-8 rounded-md border border-border bg-surface px-2 text-xs"
            value={lifecycleFilter}
            onChange={(e) => setLifecycleFilter(e.target.value)}
            aria-label="Lifecycle filter"
          >
            {LIFECYCLES.map((l) => (
              <option key={l} value={l}>
                {l || 'any lifecycle'}
              </option>
            ))}
          </select>
          <span className="ms-auto text-xs text-text-secondary">
            {searchHits ? `${displayed.length} hits` : `${total} pages`}
          </span>
        </div>
      </PanelHeader>

      <PanelContent isLoading={loading} className="px-3 pb-3">
        {displayed.length === 0 ? (
          <div className="flex h-full items-center justify-center p-4 text-center">
            <p className="text-text-secondary text-sm">
              {searchHits ? 'No matches.' : 'No pages. Run ingestion or add memories to populate.'}
            </p>
          </div>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-text-secondary text-xs">
              <tr>
                <th className="py-1.5 pe-2 font-medium">Subject</th>
                <th className="py-1.5 pe-2 font-medium">Status</th>
                <th className="py-1.5 pe-2 font-medium">Lifecycle</th>
                <th className="py-1.5 font-medium">Facts</th>
              </tr>
            </thead>
            <tbody>
              {displayed.map((p) => (
                <tr
                  key={p.slug}
                  className="cursor-pointer border-t border-border/50 hover:bg-surface-hover"
                  onClick={() => setSelectedSlug(p.slug)}
                >
                  <td className="py-1.5 pe-2">
                    <span className="font-medium">{(p.subject as string) || p.slug}</span>
                    <span className="text-text-secondary ms-1 text-xs">{p.slug}</span>
                  </td>
                  <td className="py-1.5 pe-2 text-xs">{(p.status as string) || '—'}</td>
                  <td className="py-1.5 pe-2 text-xs">{(p.lifecycle as string) || '—'}</td>
                  <td className="py-1.5 text-xs">{Array.isArray(p.facts) ? p.facts.length : 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </PanelContent>

      {selectedSlug && (
        <MMDetailDrawer slug={selectedSlug} onClose={() => setSelectedSlug(null)} />
      )}
    </div>
  );
}
