import { useEffect, useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import { mmAssumptions, MMAssumption } from './api';
import { useLocalize } from '~/hooks';

/**
 * Assumptions review queue: every lifecycle=assumption row awaiting
 * confirmation, with its source count and the two-source ready flag.
 *
 * MM-52 (UI-7): read-only triage surface. The confirm/reject/correct actions
 * that used to live here were a WEAKER duplicate of the right-window card
 * actions (no quote carried on confirm, no reject confirmation step, no
 * recurrence context); all decisions now happen on the detail card in
 * DetailRegion. The queue keeps counts, the recurrence/provenance indicators
 * and click-to-open: onSelectPage (when the host provides one) opens the
 * assumption's page in the right region. Token-free: this component makes no
 * resolve calls at all.
 *
 * onCount reports the current queue size so the host (MMReviewPanel) can
 * render the collapsed-header count and default its open/closed state.
 */
export default function AssumptionsQueue({
  onCount,
  onSelectPage,
}: {
  /** MM-116: the host shows how many statements remain UNREVIEWED, not
   *  just how many fit on screen: count = shown, total = server total. */
  onCount?: (count: number, total: number) => void;
  onSelectPage?: (page: { slug: string; subject?: string }) => void;
} = {}) {
  const localize = useLocalize();
  const [items, setItems] = useState<MMAssumption[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    mmAssumptions({ limit: 100 })
      .then((res) => {
        const list = res.assumptions ?? [];
        setItems(list);
        setTotal(res.total ?? list.length);
        onCount?.(list.length, res.total ?? list.length);
      })
      .catch(() => {
        setItems([]);
        onCount?.(0, 0);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const keyOf = (a: MMAssumption) => a.id ?? a.slug ?? a.text ?? '';

  if (loading) {
    return (
      <p className="text-text-secondary p-3 text-sm">
        {localize('com_ui_mm_review_assumptions_loading')}
      </p>
    );
  }
  if (items.length === 0) {
    return (
      <p className="text-text-secondary p-3 text-sm">
        {localize('com_ui_mm_review_assumptions_empty')}
      </p>
    );
  }

  return (
    <div>
      {/* Queue help (MM-49 / UI-5c): one (?) explaining what the queue is. */}
      <div className="flex items-center gap-1 px-3 pt-2">
        <span className="text-text-secondary text-xs font-medium" data-testid="mm-queue-title">
          {items.length < total
            ? localize('com_ui_mm_review_assumptions_title_partial', {
                count: items.length,
                total,
              })
            : localize('com_ui_mm_review_assumptions_title', { count: items.length, total })}
        </span>
        <TooltipAnchor
          description={localize('com_ui_mm_review_help_assumptions')}
          side="top"
          render={
            <button
              type="button"
              className="text-text-secondary hover:text-text-primary rounded p-0.5"
              aria-label={localize('com_ui_mm_review_help_aria', {
                target: localize('com_ui_mm_review_assumptions_title'),
              })}
              data-testid="mm-assumptions-help"
            >
              <CircleHelp className="size-3.5" aria-hidden="true" />
            </button>
          }
        />
      </div>
      <ul className="space-y-2 p-3">
        {items.map((a) => {
          const k = keyOf(a);
          const text = (a.text as string) || (a.statement as string) || k;
          const slug = a.slug ?? '';
          const openable = Boolean(onSelectPage) && Boolean(slug);
          return (
            <li
              key={k}
              className="border-border-medium rounded-md border p-2"
              data-testid={`mm-queue-item-${k}`}
            >
              {openable ? (
                <button
                  type="button"
                  data-testid={`mm-queue-open-${k}`}
                  className="block w-full text-start"
                  aria-label={localize('com_ui_mm_review_assumptions_open_aria', { text })}
                  onClick={() => onSelectPage?.({ slug, subject: a.subject })}
                >
                  <div className="text-sm">{text}</div>
                </button>
              ) : (
                <div className="text-sm">{text}</div>
              )}
              <div className="text-text-secondary mt-1 flex items-center gap-2 text-xs">
                <span>
                  {localize('com_ui_mm_review_assumption_sources', {
                    count: a.sources ?? 1,
                  })}
                </span>
                {a.ready_to_promote && (
                  <span className="bg-status-success-subtle text-status-success rounded px-1.5 py-0.5">
                    {localize('com_ui_mm_review_assumption_two_source_ready')}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
