import { ChevronDown, ChevronRight } from 'lucide-react';
import { useLocalize } from '~/hooks';
import type { MMPromptRevision } from '../api';

/** Per-slot revision-history state (same shape as ConfigRegion's). */
export interface RevisionHistoryState {
  open: boolean;
  loading: boolean;
  error: boolean;
  history: MMPromptRevision[];
}

/**
 * MM-134 (step 6): the slot's collapsible revision-history trail,
 * extracted verbatim from ConfigRegion.tsx. Pure render + toggle
 * callback: the lazy fetch-on-expand and the history cache stay
 * parent-owned (toggleHistory).
 *
 * Testids preserved exactly: mm-config-history-toggle-{slot},
 * mm-config-history-loading-{slot}, mm-config-history-error-{slot},
 * mm-config-history-empty-{slot}, mm-config-history-entry-{slot}-{seq}.
 */
export default function RevisionHistory({
  slot,
  hist,
  onToggle,
}: {
  slot: string;
  /** This slot's history state (open/loading/error/history rows). */
  hist: RevisionHistoryState;
  /** Toggle expand/collapse; the parent fetches lazily on first expand. */
  onToggle: () => void;
}) {
  const localize = useLocalize();
  return (
    <div className="mt-2">
      <button
        type="button"
        data-testid={`mm-config-history-toggle-${slot}`}
        className="text-text-secondary flex items-center gap-1 text-xs"
        aria-expanded={hist.open}
        onClick={onToggle}
      >
        {hist.open ? (
          <ChevronDown className="size-3" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3" aria-hidden="true" />
        )}
        {localize('com_ui_mm_review_config_history_toggle')}
      </button>
      {hist.open && (
        <div className="mt-1">
          {hist.loading && (
            <p
              data-testid={`mm-config-history-loading-${slot}`}
              className="text-text-secondary text-xs"
            >
              {localize('com_ui_mm_review_config_history_loading')}
            </p>
          )}
          {hist.error && (
            <p
              data-testid={`mm-config-history-error-${slot}`}
              className="text-text-secondary text-xs"
            >
              {localize('com_ui_mm_review_config_history_failed')}
            </p>
          )}
          {!hist.loading && !hist.error && hist.history.length === 0 && (
            <p
              data-testid={`mm-config-history-empty-${slot}`}
              className="text-text-secondary text-xs"
            >
              {localize('com_ui_mm_review_config_history_empty')}
            </p>
          )}
          {hist.history.length > 0 && (
            <ul className="space-y-1">
              {hist.history.map((rev) => (
                <li
                  key={`${rev.seq}-${rev.validFrom}`}
                  data-testid={`mm-config-history-entry-${slot}-${rev.seq}`}
                  className="text-text-secondary text-xs"
                >
                  <span>{rev.validFrom}</span>
                  {rev.createdBy && <span> · {rev.createdBy}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
