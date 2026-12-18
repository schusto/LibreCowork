import { useCallback, useEffect, useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { mmIngestRun, mmCostOverview, MMIngestRunSummary, MMCostOverviewResponse } from '../api';

type IngestPhase = 'idle' | 'running' | 'done';

/** Known ingestion meter phases, in display order (the card's proof
 *  surface). The meter's byPhase keys are model-tier names; a tier the
 *  server reports that is not in this list still renders (appended after
 *  the known ones, alphabetically) so the summary never hides activity. */
const KNOWN_PHASES = ['extraction', 'moment', 'baseline', 'distill', 'personal'];

/** The phase label key family: com_ui_mm_review_config_admin_phase_<tier>.
 *  Typed via the plural-base escape so localize() keeps its strict key
 *  check without editing useLocalize. */
const phaseKey = (tier: string): TranslationKeys =>
  `com_ui_mm_review_config_admin_phase_${tier}` as unknown as TranslationKeys;

/**
 * MM-95 (UI-17): the admin-only ops section of the memory review left
 * panel. Two actions over the MM-89..92 endpoints:
 *
 *   - Run ingestion: POST /api/mm-memory/ingest/run (synchronous; the
 *     response IS the run summary). Renders the per-phase activity from
 *     summary.meter.byPhase plus llmCalls / disabledCalls, and the
 *     linkGrowth / aliasMerge / republished blocks. Loading state during
 *     the run.
 *   - Cost overview: GET /api/mm-memory/cost/overview, fetched on mount
 *     (read-only, cheap) with a refresh button. Renders actual spend by
 *     pass / user / month and both projections (nightly, rebuild).
 *
 * Honesty rules (same discipline as the rest of the region):
 *   - A missing meter / block renders "not reported", never a zero.
 *   - Money blocks render only when the server sent them (prices
 *     configured); otherwise a tokens-only note.
 *   - The nightly projection's no-data state renders the server's reason,
 *     never a projected number.
 *
 * Gating: the PARENT (ConfigRegion) renders this component only for
 * SystemRoles.ADMIN, mirroring RebuildSection; the server enforces the
 * same predicate on both endpoints. Non-admins never see the section.
 *
 * /digest decision (MM-95 item 5): DEFERRED. GET /digest is a
 * deterministic per-user store summary (lifecycle counts, ledger counts,
 * staleness, assumptions awaiting review). Every number it reports is
 * already on the review surface (facets + pills + the assumptions queue
 * in MMReviewPanel/AssumptionsQueue); a second rendering of the same
 * counts adds noise, not information. The endpoint stays available for
 * CLI/ops consumers (MM-94 pattern). Revisit if the digest grows
 * fields the review surface does not compute.
 */
export default function AdminSection() {
  const localize = useLocalize();

  // ── Run ingestion state machine ──
  const [ingestPhase, setIngestPhase] = useState<IngestPhase>('idle');
  const [runSummary, setRunSummary] = useState<MMIngestRunSummary | null>(null);
  const [ingestError, setIngestError] = useState<string | null>(null);

  // ── Cost overview state (fetched on mount) ──
  const [cost, setCost] = useState<MMCostOverviewResponse | null>(null);
  const [costLoading, setCostLoading] = useState(true);
  const [costError, setCostError] = useState<string | null>(null);

  const runIngestion = () => {
    setIngestPhase('running');
    setIngestError(null);
    setRunSummary(null);
    mmIngestRun()
      .then((res) => {
        setRunSummary(res);
        setIngestPhase('done');
      })
      .catch((e) => {
        setIngestError((e?.message as string) ?? String(e));
        setIngestPhase('idle');
      });
  };

  const loadCost = useCallback(() => {
    setCostLoading(true);
    setCostError(null);
    mmCostOverview()
      .then((res) => {
        setCost(res);
        setCostLoading(false);
      })
      .catch((e) => {
        setCost(null);
        setCostError((e?.message as string) ?? String(e));
        setCostLoading(false);
      });
  }, []);

  // Fetch the cost overview once on mount (admin-only endpoint; this
  // component only renders for admins, so the fetch is gated with it).
  useEffect(() => {
    loadCost();
  }, [loadCost]);

  /** Phase rows: known phases first (display order), then any extra tier
   *  the meter reported, alphabetically. A phase with no bucket is
   *  reported as zero CALLS but flagged absent-token-wise? No: absence is
   *  never fabricated. A phase key that never ran has no bucket; we only
   *  render buckets the server actually sent, in known order first. */
  const phaseRows = (): string[] => {
    const byPhase = runSummary?.meter?.byPhase ?? {};
    const known = KNOWN_PHASES.filter((t) => byPhase[t] !== undefined);
    const extra = Object.keys(byPhase)
      .filter((t) => !KNOWN_PHASES.includes(t))
      .sort();
    return [...known, ...extra];
  };

  /** Rebuild-projection block, extracted to keep the JSX free of nested
   *  ternaries (no-nested-ternary). Error / present / absent, in order. */
  const renderRebuildProjection = (cost: MMCostOverviewResponse) => {
    const rebuild = cost.projection.rebuild;
    if (!rebuild) {
      return (
        <p className="text-text-secondary text-xs">
          {localize('com_ui_mm_review_config_admin_not_reported')}
        </p>
      );
    }
    if (rebuild.error) {
      return <p className="text-text-secondary text-xs">{rebuild.error}</p>;
    }
    return (
      <ul className="text-text-secondary space-y-0.5 text-xs">
        <li>
          {localize('com_ui_mm_review_config_admin_cost_rebuild_calls', {
            count: rebuild.totals?.estimated_new_calls ?? 0,
          })}
        </li>
        {typeof rebuild.totals?.money === 'number' && (
          <li>
            {localize('com_ui_mm_review_config_admin_cost_rebuild_money', {
              money: (rebuild.totals.money as number).toFixed(4),
            })}
          </li>
        )}
      </ul>
    );
  };

  return (
    <div className="border-border-medium rounded-md border p-2" data-testid="mm-config-admin">
      <h4 className="text-text-primary text-sm font-medium">
        {localize('com_ui_mm_review_config_admin_title')}
      </h4>
      <p className="text-text-secondary mt-1 text-xs">
        {localize('com_ui_mm_review_config_admin_note')}
      </p>

      {/* ── Run ingestion ── */}
      <div className="mt-2">
        {ingestPhase === 'idle' && (
          <Button size="sm" variant="outline" onClick={runIngestion}>
            {localize('com_ui_mm_review_config_admin_run_ingestion')}
          </Button>
        )}
        {ingestPhase === 'running' && (
          <p
            data-testid="mm-config-admin-ingest-running"
            role="status"
            className="text-text-secondary text-xs"
          >
            {localize('com_ui_mm_review_config_admin_ingest_running')}
          </p>
        )}
        {ingestError && (
          <p
            data-testid="mm-config-admin-ingest-error"
            role="alert"
            className="text-text-secondary mt-1 text-xs"
          >
            {ingestError}
          </p>
        )}
        {ingestPhase === 'done' && runSummary && (
          <div data-testid="mm-config-admin-ingest-summary" className="mt-2">
            <ul className="text-text-secondary space-y-0.5 text-xs">
              <li>
                {localize('com_ui_mm_review_config_admin_summary_conversations', {
                  completed: runSummary.conversationsCompleted,
                  remaining: runSummary.conversationsRemaining,
                })}
              </li>
              <li>
                {localize('com_ui_mm_review_config_admin_summary_proposals', {
                  proposals: runSummary.proposals,
                  persisted: runSummary.persisted,
                  failedRows: runSummary.failedRows,
                })}
              </li>
              {runSummary.budgetExhausted && (
                <li>{localize('com_ui_mm_review_config_admin_summary_budget')}</li>
              )}
            </ul>

            {/* Per-phase activity: the tier-wiring proof surface. Absent
                meter => explicit "not reported", never zeros. */}
            <p className="text-text-primary mt-1.5 text-xs font-medium">
              {localize('com_ui_mm_review_config_admin_phase_title')}
            </p>
            {runSummary.meter ? (
              <>
                <ul className="text-text-secondary space-y-0.5 text-xs">
                  {phaseRows().map((tier) => {
                    const b = runSummary.meter!.byPhase[tier];
                    return (
                      <li key={tier}>
                        {localize(phaseKey(tier), {
                          calls: b.calls,
                          inputTokens: b.inputTokens,
                          outputTokens: b.outputTokens,
                        })}
                      </li>
                    );
                  })}
                </ul>
                <ul className="text-text-secondary mt-0.5 space-y-0.5 text-xs">
                  <li>
                    {localize('com_ui_mm_review_config_admin_llm_calls', {
                      count: runSummary.meter.llmCalls,
                    })}
                  </li>
                  <li>
                    {localize('com_ui_mm_review_config_admin_disabled_calls', {
                      count: runSummary.meter.disabledCalls,
                    })}
                  </li>
                </ul>
              </>
            ) : (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_mm_review_config_admin_not_reported')}
              </p>
            )}

            {/* linkGrowth / aliasMerge / republished blocks. */}
            <p className="text-text-primary mt-1.5 text-xs font-medium">
              {localize('com_ui_mm_review_config_admin_link_growth')}
            </p>
            {Array.isArray(runSummary.linkGrowth) ? (
              <ul className="text-text-secondary space-y-0.5 text-xs">
                {runSummary.linkGrowth.map((g) => (
                  <li key={g.userId}>
                    {localize('com_ui_mm_review_config_admin_link_growth_user', {
                      userId: g.userId,
                      cooccur: g.cooccur ?? 0,
                      link: g.link ?? 0,
                    })}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-text-secondary text-xs">
                {runSummary.linkGrowth?.reason ??
                  localize('com_ui_mm_review_config_admin_not_reported')}
              </p>
            )}

            <p className="text-text-primary mt-1.5 text-xs font-medium">
              {localize('com_ui_mm_review_config_admin_alias_merge')}
            </p>
            {Array.isArray(runSummary.aliasMerge) ? (
              <ul className="text-text-secondary space-y-0.5 text-xs">
                {runSummary.aliasMerge.map((a) => (
                  <li key={a.userId}>
                    {localize('com_ui_mm_review_config_admin_alias_merge_user', {
                      userId: a.userId,
                      proposed: a.proposed ?? 0,
                      merged: a.merged ?? 0,
                      skipped: a.skipped ?? 0,
                    })}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-text-secondary text-xs">
                {runSummary.aliasMerge?.reason ??
                  localize('com_ui_mm_review_config_admin_not_reported')}
              </p>
            )}

            <p className="text-text-primary mt-1.5 text-xs font-medium">
              {localize('com_ui_mm_review_config_admin_republished')}
            </p>
            {runSummary.republished ? (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_mm_review_config_admin_republished_counts', {
                  ok: runSummary.republished.ok,
                  failed: runSummary.republished.failed.length,
                })}
              </p>
            ) : (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_mm_review_config_admin_not_reported')}
              </p>
            )}
          </div>
        )}
      </div>

      {/* ── Cost overview ── */}
      {costError && (
        <p
          data-testid="mm-config-admin-cost-error"
          role="alert"
          className="text-text-secondary mt-2 text-xs"
        >
          {costError}
        </p>
      )}
      {costLoading && (
        <p
          data-testid="mm-config-admin-cost-loading"
          role="status"
          className="text-text-secondary mt-2 text-xs"
        >
          {localize('com_ui_mm_review_config_admin_cost_loading')}
        </p>
      )}
      {!costLoading && !costError && cost && (
        <div data-testid="mm-config-admin-cost" className="mt-2">
          <div className="flex items-center gap-1.5">
            <p className="text-text-primary text-xs font-medium">
              {localize('com_ui_mm_review_config_admin_cost_title')}
            </p>
            <Button size="sm" variant="outline" onClick={loadCost}>
              {localize('com_ui_mm_review_config_admin_cost_refresh')}
            </Button>
          </div>
          <p className="text-text-secondary mt-0.5 text-xs">
            {localize('com_ui_mm_review_config_admin_cost_runs', { count: cost.actual.runs })}
          </p>

          {/* Actual spend by pass. */}
          <ul className="text-text-secondary mt-1 space-y-0.5 text-xs">
            {Object.entries(cost.actual.byPass).map(([tier, b]) => (
              <li key={tier}>
                <span className="text-text-primary">{tier}</span>{' '}
                {localize('com_ui_mm_review_config_admin_cost_bucket', {
                  calls: b.calls,
                  inputTokens: b.inputTokens,
                  outputTokens: b.outputTokens,
                })}
              </li>
            ))}
          </ul>

          {/* Actual spend by user. */}
          <ul className="text-text-secondary mt-1 space-y-0.5 text-xs">
            {Object.entries(cost.actual.byUser).map(([uid, b]) => (
              <li key={uid}>
                <span className="text-text-primary">{uid}</span>{' '}
                {localize('com_ui_mm_review_config_admin_cost_bucket', {
                  calls: b.calls,
                  inputTokens: b.inputTokens,
                  outputTokens: b.outputTokens,
                })}
              </li>
            ))}
          </ul>

          {/* Actual spend by month. */}
          <ul className="text-text-secondary mt-1 space-y-0.5 text-xs">
            {Object.entries(cost.actual.byMonth).map(([month, b]) => (
              <li key={month}>
                <span className="text-text-primary">{month}</span>{' '}
                {localize('com_ui_mm_review_config_admin_cost_bucket', {
                  calls: b.calls,
                  inputTokens: b.inputTokens,
                  outputTokens: b.outputTokens,
                })}
              </li>
            ))}
          </ul>

          {/* Money: only when the server priced it. Absent => tokens-only
              note, never a fabricated zero. */}
          {cost.actual.money ? (
            <p className="text-text-secondary mt-1 text-xs">
              {localize('com_ui_mm_review_config_admin_money_total', {
                total: cost.actual.money.total.toFixed(4),
              })}
            </p>
          ) : (
            <p className="text-text-secondary mt-1 text-xs">
              {localize('com_ui_mm_review_config_admin_tokens_only')}
            </p>
          )}

          {/* Projected nightly. */}
          <p className="text-text-primary mt-1.5 text-xs font-medium">
            {localize('com_ui_mm_review_config_admin_cost_projected_nightly')}
          </p>
          <p className="text-text-secondary text-xs">
            {localize('com_ui_mm_review_config_admin_cost_nightly_cadence')}
          </p>
          {cost.projection.nightly.data === 'no-data' ? (
            <p className="text-text-secondary text-xs">{cost.projection.nightly.reason}</p>
          ) : (
            <ul className="text-text-secondary space-y-0.5 text-xs">
              <li>
                {localize('com_ui_mm_review_config_admin_cost_nightly_tokens', {
                  input: cost.projection.nightly.projected?.inputTokensPerDay ?? 0,
                  output: cost.projection.nightly.projected?.outputTokensPerDay ?? 0,
                })}
              </li>
              {cost.projection.nightly.projected?.money && (
                <li>
                  {localize('com_ui_mm_review_config_admin_cost_nightly_money', {
                    perDay: cost.projection.nightly.projected.money.perDay.toFixed(4),
                    perMonth: cost.projection.nightly.projected.money.perMonth30.toFixed(2),
                  })}
                </li>
              )}
            </ul>
          )}

          {/* Projected rebuild. */}
          <p className="text-text-primary mt-1.5 text-xs font-medium">
            {localize('com_ui_mm_review_config_admin_cost_projected_rebuild')}
          </p>
          <p className="text-text-secondary text-xs">
            {localize('com_ui_mm_review_config_admin_cost_rebuild_cadence')}
          </p>
          {renderRebuildProjection(cost)}
        </div>
      )}
    </div>
  );
}
