import { Button, TooltipAnchor } from '@librechat/client';
import { CircleHelp } from 'lucide-react';
import { useLocalize } from '~/hooks';
import type { MMRebuildEstimate, MMRebuildSummary } from '../api';

type RebuildPhase = 'idle' | 'estimating' | 'estimated' | 'running' | 'done';

/**
 * MM-88 (M10-B): the admin-only Rebuild (BE-7) section, extracted verbatim
 * from ConfigRegion.tsx. Pure presentation over the estimate-first flow the
 * parent drives (startEstimate / confirmRun); all state and the API calls
 * stay in the parent. Non-admins never see the control (parent gate).
 */
export default function RebuildSection({
  rebuildPhase,
  estimate,
  runSummary,
  rebuildError,
  onStartEstimate,
  onConfirmRun,
  onCancelEstimate,
}: {
  rebuildPhase: RebuildPhase;
  estimate: MMRebuildEstimate | null;
  runSummary: MMRebuildSummary | null;
  rebuildError: string | null;
  onStartEstimate: () => void;
  onConfirmRun: () => void;
  onCancelEstimate: () => void;
}) {
  const localize = useLocalize();
  return (
      <div className="border-border-medium rounded-md border p-2" data-testid="mm-config-rebuild">
        <div className="flex items-start gap-1.5">
          <h4 className="text-text-primary text-sm font-medium">
            {localize('com_ui_mm_review_config_rebuild_title')}
          </h4>
          <TooltipAnchor
            description={localize('com_ui_mm_review_help_rebuild')}
            side="top"
            render={
              <button
                type="button"
                className="text-text-secondary hover:text-text-primary rounded p-0.5"
                aria-label={localize('com_ui_mm_review_help_aria', {
                  target: localize('com_ui_mm_review_config_rebuild_title'),
                })}
                data-testid="mm-config-rebuild-help"
              >
                <CircleHelp className="size-3.5" aria-hidden="true" />
              </button>
            }
          />
        </div>
        <p className="text-text-secondary mt-1 text-xs">
          {localize('com_ui_mm_review_config_rebuild_note')}
        </p>

        {rebuildError && (
          <p
            data-testid="mm-config-rebuild-error"
            role="alert"
            className="text-text-secondary mt-2 text-xs"
          >
            {rebuildError}
          </p>
        )}

        {rebuildPhase === 'idle' && (
          <Button size="sm" variant="outline" className="mt-2" onClick={onStartEstimate}>
            {localize('com_ui_mm_review_config_rebuild')}
          </Button>
        )}
        {rebuildPhase === 'estimating' && (
          <p
            data-testid="mm-config-rebuild-estimating"
            role="status"
            className="text-text-secondary mt-2 text-xs"
          >
            {localize('com_ui_mm_review_config_rebuild_estimating')}
          </p>
        )}
        {rebuildPhase === 'estimated' && estimate && (
          <div data-testid="mm-config-rebuild-estimate" className="mt-2">
            <ul className="text-text-secondary space-y-0.5 text-xs">
              <li>
                {localize('com_ui_mm_review_config_rebuild_conversations', {
                  count: estimate.totals.conversations,
                })}
              </li>
              <li>
                {localize('com_ui_mm_review_config_rebuild_calls', {
                  count: estimate.totals.estimated_new_calls,
                })}
              </li>
              <li>
                {localize('com_ui_mm_review_config_rebuild_tokens', {
                  input: estimate.totals.estimated_input_tokens,
                  output: estimate.totals.estimated_output_tokens,
                  total: estimate.totals.estimated_total_tokens,
                })}
              </li>
            </ul>
            <p className="text-text-secondary mt-1 text-xs">{estimate.note}</p>
            <div className="mt-2 flex gap-1.5">
              <Button size="sm" onClick={onConfirmRun}>
                {localize('com_ui_mm_review_config_rebuild_confirm')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className=""
                onClick={onCancelEstimate}
              >
                {localize('com_ui_mm_review_config_rebuild_cancel')}
              </Button>
            </div>
          </div>
        )}
        {rebuildPhase === 'running' && (
          <p
            data-testid="mm-config-rebuild-running"
            role="status"
            className="text-text-secondary mt-2 text-xs"
          >
            {localize('com_ui_mm_review_config_rebuild_running')}
          </p>
        )}
        {rebuildPhase === 'done' && runSummary && (
          <div data-testid="mm-config-rebuild-summary" className="mt-2">
            <ul className="text-text-secondary space-y-0.5 text-xs">
              {runSummary.users.map((u) => (
                <li key={u.userId}>
                  {localize('com_ui_mm_review_config_rebuild_summary_user', {
                    conversations: u.conversations,
                    proposals: u.proposals,
                    persisted: u.persisted,
                    failedRows: u.failedRows,
                    pointersReStamped: u.pointersReStamped,
                  })}
                </li>
              ))}
            </ul>
            <p className="text-text-secondary mt-1 text-xs">{runSummary.note}</p>
          </div>
        )}
      </div>
  );
}
