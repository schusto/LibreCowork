import { useCallback, useEffect, useState } from 'react';
import { Button } from '@librechat/client';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { mmIngestRun, mmCostOverview, MMIngestRunSummary, MMCostOverviewResponse } from '../api';
import { useLocalize } from '~/hooks';

type IngestPhase = 'idle' | 'running' | 'done';

/** Known ingestion meter phases, in display order (the card's proof
 *  surface). The meter's byPhase keys are model-tier names; a tier the
 *  server reports that is not in this list still renders (appended after
 *  the known ones, alphabetically) so the summary never hides activity. */
const KNOWN_PHASES = ['extraction', 'moment', 'baseline', 'distill', 'personal'];

/** The phase label key family: com_ui_mm_review_config_admin_phase_<tier>.
 *  Explicit per-tier keys (not a template string) so every key is a literal
 *  in the source: the unused-i18n gate scans for literal keys and would
 *  otherwise report the family as unused. Typed via the plural-base escape
 *  so localize() keeps its strict key check without editing useLocalize. */
const PHASE_KEYS: Record<string, TranslationKeys> = {
  extraction: 'com_ui_mm_review_config_admin_phase_extraction' as TranslationKeys,
  moment: 'com_ui_mm_review_config_admin_phase_moment' as TranslationKeys,
  baseline: 'com_ui_mm_review_config_admin_phase_baseline' as TranslationKeys,
  distill: 'com_ui_mm_review_config_admin_phase_distill' as TranslationKeys,
  personal: 'com_ui_mm_review_config_admin_phase_personal' as TranslationKeys,
};
const phaseKey = (tier: string): TranslationKeys => PHASE_KEYS[tier] ?? (tier as TranslationKeys);

/** MM-139: one deterministic number format for every headline/drill-down
 *  figure: en-US grouping, no decimals (token counts and call counts are
 *  large integers; cents would imply precision the projection does not
 *  have). Money keeps its own toFixed formatting (priced figures carry
 *  decimals by nature). */
const fmt = (n: number): string => n.toLocaleString('en-US');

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
  // MM-139: both drill-down sections default COLLAPSED; the headline is the
  // default view. Plain useState booleans (the RevisionHistory disclosure
  // pattern; no Collapse library in this codebase).
  const [perUserOpen, setPerUserOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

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
          {/* MM-139 headline: the two cadence-labelled projection lines,
              tokens first, money only when the server priced it. */}
          <div data-testid="mm-config-admin-cost-headline" className="mt-1">
            {/* Nightly line. no-data => the server's reason, never a
                fabricated number (honesty rule). */}
            {cost.projection.nightly.data === 'no-data' ? (
              <p className="text-text-secondary text-xs">
                {typeof cost.projection.nightly.cadenceHours === 'number'
                  ? localize('com_ui_mm_review_config_admin_cost_nightly_cadence_hours', {
                      hours: cost.projection.nightly.cadenceHours,
                    })
                  : localize('com_ui_mm_review_config_admin_cost_nightly_cadence_generic')}
                {' — '}
                {cost.projection.nightly.reason}
              </p>
            ) : (
              <p className="text-text-secondary text-xs">
                {typeof cost.projection.nightly.cadenceHours === 'number'
                  ? localize('com_ui_mm_review_config_admin_cost_nightly_cadence_hours', {
                      hours: cost.projection.nightly.cadenceHours,
                    })
                  : localize('com_ui_mm_review_config_admin_cost_nightly_cadence_generic')}
                {': '}
                {localize('com_ui_mm_review_config_admin_cost_headline_nightly', {
                  calls: fmt(cost.projection.nightly.projected?.callsPerDay ?? 0),
                  input: fmt(cost.projection.nightly.projected?.inputTokensPerDay ?? 0),
                  output: fmt(cost.projection.nightly.projected?.outputTokensPerDay ?? 0),
                })}
                {cost.projection.nightly.projected?.money &&
                  ` — ${localize('com_ui_mm_review_config_admin_cost_headline_money_nightly', {
                    perDay: cost.projection.nightly.projected.money.perDay.toFixed(4),
                    perMonth: cost.projection.nightly.projected.money.perMonth30.toFixed(2),
                  })}`}
              </p>
            )}

            {/* Rebuild line: absent => not reported; error => the error text
                (existing behavior). */}
            {/* eslint-disable-next-line no-nested-ternary -- pre-existing MM-139 shape */}
            {!cost.projection.rebuild ? (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_mm_review_config_admin_cost_rebuild_cadence_generic')}
                {': '}
                {localize('com_ui_mm_review_config_admin_not_reported')}
              </p>
            ) : cost.projection.rebuild.error ? (
              <p className="text-text-secondary text-xs">{cost.projection.rebuild.error}</p>
            ) : (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_mm_review_config_admin_cost_rebuild_cadence_generic')}
                {': '}
                {localize('com_ui_mm_review_config_admin_cost_headline_rebuild', {
                  calls: fmt((cost.projection.rebuild.totals?.estimated_new_calls as number) ?? 0),
                  input: fmt(
                    (cost.projection.rebuild.totals?.estimated_input_tokens as number) ?? 0,
                  ),
                  output: fmt(
                    (cost.projection.rebuild.totals?.estimated_output_tokens as number) ?? 0,
                  ),
                })}
                {typeof cost.projection.rebuild.totals?.money === 'number' &&
                  ` — ${localize('com_ui_mm_review_config_admin_cost_headline_money_rebuild', {
                    money: (cost.projection.rebuild.totals.money as number).toFixed(4),
                  })}`}
              </p>
            )}

            {/* Operator statement when NO price was computed (prices absent
                or the server priced no tier): never a price that was not
                computed. With prices configured the headline money figures
                carry the cost and this line is not shown. */}
            {(!cost.pricesConfigured || !cost.actual.money) && (
              <p
                data-testid="mm-config-admin-cost-tokens-note"
                className="text-text-secondary text-xs"
              >
                {localize('com_ui_mm_review_config_admin_cost_tokens_operator')}
              </p>
            )}
          </div>

          {/* Per-user drill-down (collapsed by default). */}
          <div data-testid="mm-config-admin-cost-per-user" className="mt-1.5">
            <button
              type="button"
              data-testid="mm-config-admin-cost-per-user-toggle"
              className="text-text-secondary hover:text-text-primary flex items-center gap-1 text-xs"
              aria-expanded={perUserOpen}
              onClick={() => setPerUserOpen((v) => !v)}
            >
              {perUserOpen ? (
                <ChevronDown className="size-3" aria-hidden="true" />
              ) : (
                <ChevronRight className="size-3" aria-hidden="true" />
              )}
              {localize('com_ui_mm_review_config_admin_cost_per_user')}
            </button>
            {perUserOpen && (
              <ul className="text-text-secondary mt-0.5 space-y-0.5 text-xs">
                {Object.entries(cost.actual.byUser).map(([uid, b]) => (
                  <li key={uid}>
                    {localize('com_ui_mm_review_config_admin_cost_user_row', {
                      userId: uid,
                      calls: fmt(b.calls),
                      input: fmt(b.inputTokens),
                      output: fmt(b.outputTokens),
                    })}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Meter details (collapsed by default): the moved internals. */}
          <div data-testid="mm-config-admin-cost-details" className="mt-1.5">
            <button
              type="button"
              data-testid="mm-config-admin-cost-details-toggle"
              className="text-text-secondary hover:text-text-primary flex items-center gap-1 text-xs"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((v) => !v)}
            >
              {detailsOpen ? (
                <ChevronDown className="size-3" aria-hidden="true" />
              ) : (
                <ChevronRight className="size-3" aria-hidden="true" />
              )}
              {detailsOpen
                ? localize('com_ui_mm_review_config_admin_cost_hide_details')
                : localize('com_ui_mm_review_config_admin_cost_show_details')}
            </button>
            {detailsOpen && (
              <div className="mt-0.5">
                <p className="text-text-secondary text-xs">
                  {localize('com_ui_mm_review_config_admin_cost_runs', { count: cost.actual.runs })}
                </p>

                {/* Actual spend by pass. */}
                <ul className="text-text-secondary mt-1 space-y-0.5 text-xs">
                  {Object.entries(cost.actual.byPass).map(([tier, b]) => (
                    <li key={tier}>
                      <span className="text-text-primary">{tier}</span>{' '}
                      {localize('com_ui_mm_review_config_admin_cost_bucket', {
                        calls: fmt(b.calls),
                        inputTokens: fmt(b.inputTokens),
                        outputTokens: fmt(b.outputTokens),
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
                        calls: fmt(b.calls),
                        inputTokens: fmt(b.inputTokens),
                        outputTokens: fmt(b.outputTokens),
                      })}
                    </li>
                  ))}
                </ul>

                {/* Actual money total: only when the server priced it
                    (never a fabricated zero). */}
                {cost.actual.money && (
                  <p className="text-text-secondary mt-1 text-xs">
                    {localize('com_ui_mm_review_config_admin_money_total', {
                      total: cost.actual.money.total.toFixed(4),
                    })}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
