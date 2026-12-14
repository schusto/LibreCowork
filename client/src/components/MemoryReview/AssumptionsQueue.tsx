import { useEffect, useState } from 'react';
import { Button, TooltipAnchor, useToastContext } from '@librechat/client';
import { CircleHelp } from 'lucide-react';
import { mmAssumptions, mmResolve, MMAssumption } from './api';
import { useLocalize } from '~/hooks';

/**
 * Assumptions review queue: every lifecycle=assumption row awaiting
 * confirmation, with its source count and the two-source ready flag.
 * confirm / reject act directly; correct opens an inline wording editor.
 * Token-free: resolve makes no model call server-side.
 *
 * onResolved fires after every successful resolve so the host (MMReviewPanel)
 * can refresh its page table; onCount reports the current queue size so the
 * host can render the collapsed-header count and default its open/closed state.
 */
export default function AssumptionsQueue({
  onResolved,
  onCount,
}: {
  onResolved?: () => void;
  onCount?: (count: number) => void;
} = {}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [items, setItems] = useState<MMAssumption[]>([]);
  const [loading, setLoading] = useState(true);
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [newText, setNewText] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    mmAssumptions({ limit: 100 })
      .then((res) => {
        const list = res.assumptions ?? [];
        setItems(list);
        onCount?.(list.length);
      })
      .catch(() => {
        setItems([]);
        onCount?.(0);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const keyOf = (a: MMAssumption) => a.id ?? a.slug ?? a.text ?? '';

  const act = (
    a: MMAssumption,
    decision: 'confirm' | 'reject' | 'correct',
    extra?: Record<string, string>,
  ) => {
    const id = a.id ?? a.slug;
    setBusyId(keyOf(a));
    mmResolve({ id, decision, ...extra })
      .then(() => {
        showToast({
          message: localize('com_ui_mm_review_assumption_applied', { decision }),
          status: 'success',
        });
        setCorrectingId(null);
        setNewText('');
        load();
        onResolved?.();
      })
      .catch((e) =>
        showToast({
          message: localize('com_ui_mm_review_assumption_failed', {
            decision,
            error: (e?.message as string) ?? String(e),
          }),
          status: 'error',
        }),
      )
      .finally(() => setBusyId(null));
  };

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
        <span className="text-text-secondary text-xs font-medium">
          {localize('com_ui_mm_review_assumptions_title', { count: items.length })}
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
        return (
          <li key={k} className="border-border-medium rounded-md border p-2">
            <div className="text-sm">{text}</div>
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
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={busyId === k}
                onClick={() => act(a, 'confirm')}
              >
                {localize('com_ui_mm_review_assumption_confirm')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busyId === k}
                onClick={() => act(a, 'reject')}
              >
                {localize('com_ui_mm_review_assumption_reject')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busyId === k}
                onClick={() => setCorrectingId(correctingId === k ? null : k)}
              >
                {localize('com_ui_mm_review_assumption_correct')}
              </Button>
            </div>
            {correctingId === k && (
              <div className="mt-2">
                <textarea
                  className="border-border-light bg-surface-primary h-16 w-full rounded-md border p-2 text-sm"
                  placeholder={localize('com_ui_mm_review_assumption_correct_placeholder')}
                  value={newText}
                  onChange={(e) => setNewText(e.target.value)}
                />
                <Button
                  size="sm"
                  className="mt-1"
                  disabled={busyId === k || !newText.trim()}
                  onClick={() => act(a, 'correct', { new_text: newText.trim() })}
                >
                  {localize('com_ui_mm_review_assumption_apply_correction')}
                </Button>
              </div>
            )}
          </li>
        );
      })}
      </ul>
    </div>
  );
}
