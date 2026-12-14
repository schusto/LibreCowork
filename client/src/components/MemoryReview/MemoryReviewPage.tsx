import { useCallback, useEffect, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useDocumentTitle, useLocalize } from '~/hooks';
import MMReviewPanel from './MMReviewPanel';
import DetailRegion from './DetailRegion';
import { mmState, MMPage } from './api';

/**
 * The routed MM review surface (/memory-review): a two-region shell.
 *
 * Since MM-59 the config region (ConfigRegion, MM-40 / UI-4) lives in the left
 * sidebar panel (MMSidePanel) instead of here; the routed page keeps the review
 * panel and the detail region.
 * The right region renders the selection contract: clicking a table row in the
 * center panel sets the selected page and the right region shows
 * DetailRegion (MM-37): assumption cards, lifecycle actions, ledger rows.
 * After any resolve inside DetailRegion, onResolved bumps refreshKey which
 * makes MMReviewPanel reload its page table. The shell owns the module-level states the panel does
 * not: while /api/mm-memory/state is in flight it shows a loader, and when
 * the endpoint errors (the module 404s when MM is disabled server-side) it
 * shows a "module disabled" state instead of mounting the panel, so a disabled
 * module reads as disabled rather than as a broken page.
 */

type ShellPhase = 'loading' | 'disabled' | 'ready';

/** A titled empty-state box; the placeholder regions and the disabled state share it. */
function RegionPlaceholder({ title, body }: { title: string; body: string }) {
  return (
    <div
      data-testid="mm-region-placeholder"
      className="border-border-medium flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-6 text-center"
    >
      <h3 className="text-text-primary text-sm font-medium">{title}</h3>
      <p className="text-text-secondary text-xs">{body}</p>
    </div>
  );
}

export default function MemoryReviewPage() {
  const localize = useLocalize();
  useDocumentTitle(`${localize('com_ui_mm_review')} | LibreChat`);

  const [phase, setPhase] = useState<ShellPhase>('loading');
  /** Row selection from the center panel; null renders the right-region placeholder. */
  const [selectedPage, setSelectedPage] = useState<MMPage | null>(null);
  /** Bumped after every resolve in DetailRegion so the center table reloads. */
  const [refreshKey, setRefreshKey] = useState(0);
  /** MM-65 (scope D): the panel's loaded pages, kept so related-page slug
   *  navigation can select a real MMPage (subject/lifecycle included) when
   *  the target is in the table; otherwise a minimal page object is used. */
  const [tablePages, setTablePages] = useState<MMPage[]>([]);
  const handlePagesLoaded = useCallback((pages: MMPage[]) => setTablePages(pages), []);

  /** MM-65 (scope D): the detail region asks to navigate to a related page
   *  by slug. Prefer the real page from the center table; fall back to a
   *  minimal object (the detail region re-fetches everything by slug). */
  const navigateToSlug = useCallback(
    (slug: string) => {
      const known = tablePages.find((p) => p.slug === slug);
      setSelectedPage(known ?? ({ slug } as MMPage));
    },
    [tablePages],
  );

  /** The state probe is the module's own availability signal: the endpoint
   *  404s whenever the MM module is not enabled, which is exactly the
   *  disabled condition this page must render rather than crash on. */
  const probe = useCallback(() => {
    setPhase('loading');
    mmState()
      .then(() => setPhase('ready'))
      .catch(() => setPhase('disabled'));
  }, []);

  useEffect(() => {
    probe();
  }, [probe]);

  if (phase === 'loading') {
    return (
      <div
        role="status"
        className="bg-surface-canvas flex h-full w-full items-center justify-center"
      >
        <Spinner size={24} />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }

  if (phase === 'disabled') {
    return (
      <div className="bg-surface-canvas flex h-full w-full items-center justify-center p-6">
        <div className="flex max-w-md flex-col items-center gap-3 text-center">
          <AlertCircle className="text-text-secondary size-6" aria-hidden="true" />
          <h2 className="text-text-primary text-base font-medium">
            {localize('com_ui_mm_review_disabled_title')}
          </h2>
          <p className="text-text-secondary text-sm">
            {localize('com_ui_mm_review_disabled_body')}
          </p>
          <Button variant="outline" size="sm" className="border-border-medium" onClick={probe}>
            {localize('com_ui_mm_review_retry')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="memory-review-page"
      className="bg-surface-canvas text-text-primary grid h-full w-full grid-cols-1 gap-3 overflow-hidden p-3 lg:grid-cols-[minmax(0,2.5fr)_minmax(220px,1fr)]"
    >
      {/* Center: the review panel; row clicks drive the right region */}
      <section aria-label={localize('com_ui_mm_review')} className="min-h-0 overflow-hidden">
        <MMReviewPanel
          onSelectRow={setSelectedPage}
          refreshKey={refreshKey}
          onPagesLoaded={handlePagesLoaded}
        />
      </section>

      {/* Right: detail / lifecycle (MM-37). onResolved refreshes the center
          table via refreshKey. */}
      <section aria-label={localize('com_ui_mm_review_detail_title')} className="min-h-0">
        {selectedPage ? (
          <DetailRegion
            page={selectedPage}
            onClose={() => setSelectedPage(null)}
            onResolved={() => setRefreshKey((k) => k + 1)}
            onNavigateToSlug={navigateToSlug}
          />
        ) : (
          <RegionPlaceholder
            title={localize('com_ui_mm_review_detail_title')}
            body={localize('com_ui_mm_review_detail_body')}
          />
        )}
      </section>
    </div>
  );
}
