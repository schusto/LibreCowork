/**
 * MM-95: admin ops section in the memory review left panel.
 *
 * Covers the AdminSection sub-component wired into ConfigRegion:
 *   - gating: non-admins never see the section (and no admin-endpoint
 *     call fires);
 *   - run ingestion: button POSTs ingest/run, loading state during the
 *     synchronous run, per-phase summary + meter (llmCalls,
 *     disabledCalls, linkGrowth, aliasMerge, republished) after;
 *   - cost overview: fetches cost/overview, renders actual spend
 *     (by pass / by user / by month), projected nightly and projected
 *     rebuild; tokens-only honesty when no prices are configured;
 *   - error paths: a failed run or a failed cost fetch shows an error,
 *     never a fabricated summary.
 *
 * Same mock pattern as ConfigRegion.spec (api module + @librechat/client
 * + ~/hooks; role injected via globalThis).
 */
import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '@testing-library/react';
import {
  mmPrompts,
  mmPromptHistory,
  mmPromptSave,
  mmConfig,
  mmPassPrefs,
  mmPutPassPrefs,
  mmRebuildEstimate,
  mmRebuildRun,
  mmIngestRun,
  mmCostOverview,
} from '../api';
import ConfigRegion from '../ConfigRegion';

jest.mock('../api', () => ({
  mmPrompts: jest.fn(),
  mmPromptHistory: jest.fn(),
  mmPromptSave: jest.fn(),
  mmConfig: jest.fn(),
  mmPassPrefs: jest.fn(),
  mmPutPassPrefs: jest.fn(),
  mmRebuildEstimate: jest.fn(),
  mmRebuildRun: jest.fn(),
  mmIngestRun: jest.fn(),
  mmCostOverview: jest.fn(),
}));
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  TooltipAnchor: ({ description, render }: { description: string; render: React.ReactElement }) => (
    <span title={description}>{render}</span>
  ),
  Switch: ({ checked, disabled, onCheckedChange }: Record<string, unknown>) => (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onClick={() =>
        typeof onCheckedChange === 'function' ? onCheckedChange(!checked) : undefined
      }
    />
  ),
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}));
jest.mock('~/hooks', () => ({
  /** Interpolating localize (AssumptionsQueue.spec pattern) so the
   *  summary/cost assertions can check real numbers, not just keys. */
  useLocalize: () => (key: string, options?: Record<string, unknown>) => {
    let out = key;
    for (const [k, v] of Object.entries(options ?? {})) {
      out = out.split('{' + '{' + k + '}' + '}').join(String(v));
    }
    return out;
  },
  useAuthContext: () => {
    const role = (globalThis as { __mmAuthRole?: string }).__mmAuthRole;
    return { user: role ? { role } : null };
  },
}));

const setRole = (role: string | undefined) => {
  (globalThis as { __mmAuthRole?: string }).__mmAuthRole = role;
};

const mockMmPrompts = mmPrompts as jest.Mock;
const mockMmPromptHistory = mmPromptHistory as jest.Mock;
const _mockMmPromptSave = mmPromptSave as jest.Mock;
const mockMmConfig = mmConfig as jest.Mock;
const mockMmPassPrefs = mmPassPrefs as jest.Mock;
const _mockMmPutPassPrefs = mmPutPassPrefs as jest.Mock;
const mockMmRebuildEstimate = mmRebuildEstimate as jest.Mock;
const _mockMmRebuildRun = mmRebuildRun as jest.Mock;
const mockMmIngestRun = mmIngestRun as jest.Mock;
const mockMmCostOverview = mmCostOverview as jest.Mock;

const defaultPrompts = () => [
  { slot: 'memory-extraction', text: 'extract text', source: 'default' },
  { slot: 'agent-improvement', text: 'improve text', source: 'default' },
  { slot: 'personal-learning', text: 'personal text', source: 'default' },
];

const configResponse = () => ({
  passes: {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
    linkJudge: true,
  },
  defaultsProvenance: {},
});

const passPrefsResponse = () => ({
  ceiling: {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
    linkJudge: true,
  },
  user: {
    extraction: true,
    agentImprovement: true,
    personalLearning: true,
    linkJudge: true,
  },
});

/** A full run summary shaped like the server's runPass return (verified
 *  against ingest-loop.js: users rows, meter snapshot, linkGrowth,
 *  aliasMerge, republished). */
const ingestRunResponse = () => ({
  users: [
    {
      userId: 'u1',
      conversations: 3,
      proposals: 5,
      persisted: 4,
      failedRows: 1,
      pointersAdvanced: 3,
      conversationsCompleted: 3,
      conversationsRemaining: 0,
    },
  ],
  proposals: 5,
  persisted: 4,
  failedRows: 1,
  conversationsProcessed: 3,
  conversationsCompleted: 3,
  conversationsRemaining: 0,
  budgetExhausted: false,
  reasons: [],
  errors: [],
  passes: {},
  meter: {
    llmCalls: 12,
    disabledCalls: 2,
    skippedCalls: 1,
    cacheHits: 3,
    byPhase: {
      extraction: { calls: 6, inputTokens: 4800, outputTokens: 1200 },
      moment: { calls: 2, inputTokens: 1600, outputTokens: 400 },
      baseline: { calls: 1, inputTokens: 800, outputTokens: 200 },
      distill: { calls: 2, inputTokens: 1600, outputTokens: 400 },
      personal: { calls: 1, inputTokens: 800, outputTokens: 200 },
    },
    byUser: { u1: { calls: 12, inputTokens: 9600, outputTokens: 2400 } },
  },
  linkGrowth: [{ userId: 'u1', cooccur: 2, link: 1, slugs: ['a-page'], errors: [] }],
  aliasMerge: { enabled: false, reason: 'pass-disabled (default off)' },
  republished: { ok: 1, failed: [] },
});

/** A cost overview shaped like GET /cost/overview (verified against
 *  routes/mm-memory.js + cost-events.js overview()). */
/** Loose record type: the mutation tests below build partial variants
 *  (no money, no-data nightly) without fighting the strict interface. */
type LooseRecord = Record<string, any>;
const costOverviewResponse = (): LooseRecord => ({
  actual: {
    runs: 4,
    byPass: {
      extraction: { calls: 10, inputTokens: 8000, outputTokens: 2000 },
      distill: { calls: 4, inputTokens: 3200, outputTokens: 800 },
    },
    byUser: { u1: { calls: 14, inputTokens: 11200, outputTokens: 2800 } },
    byMonth: {
      '2026-12': { calls: 14, inputTokens: 11200, outputTokens: 2800 },
    },
    money: { total: 1.234, priced: { extraction: 1.0, distill: 0.234 } },
  },
  projection: {
    nightly: {
      data: 'last-run',
      basis: 'last nightly run cost x cadence',
      cadenceHours: 24,
      runsPerDay: 1,
      lastRun: {
        ts: '2026-12-18T02:00:00.000Z',
        userId: 'u1',
        inputTokens: 8000,
        outputTokens: 2000,
      },
      projected: {
        inputTokensPerDay: 8000,
        outputTokensPerDay: 2000,
        money: { perDay: 0.5, perMonth30: 15 },
      },
    },
    rebuild: {
      scope: 'all',
      users: 2,
      totals: {
        conversations: 10,
        estimated_new_calls: 20,
        estimated_input_tokens: 16000,
        estimated_output_tokens: 4000,
        estimated_total_tokens: 20000,
        money: 2.5,
      },
      note: 'Read-only estimate',
    },
  },
  live: null,
  zeroLLM: false,
  pricesConfigured: true,
  note: 'actual = persisted per-run snapshots',
});

describe('ConfigRegion admin ops section (MM-95)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setRole(undefined);
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: false });
    mockMmConfig.mockResolvedValue(configResponse());
    mockMmPassPrefs.mockResolvedValue(passPrefsResponse());
    mockMmPromptHistory.mockResolvedValue({ slot: 'memory-extraction', history: [] });
    mockMmCostOverview.mockResolvedValue(costOverviewResponse());
    mockMmIngestRun.mockResolvedValue(ingestRunResponse());
  });

  it('non-admin sees no admin section and no admin-endpoint call', async () => {
    setRole('USER');
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    expect(screen.queryByTestId('mm-config-admin')).not.toBeInTheDocument();
    expect(mockMmCostOverview).not.toHaveBeenCalled();
    expect(mockMmIngestRun).not.toHaveBeenCalled();
  });

  it('admin sees the section with the run button and a cost fetch fires on mount', async () => {
    setRole('ADMIN');
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    const admin = await screen.findByTestId('mm-config-admin');
    expect(within(admin).getByText('com_ui_mm_review_config_admin_title')).toBeInTheDocument();
    expect(
      within(admin).getByText('com_ui_mm_review_config_admin_run_ingestion'),
    ).toBeInTheDocument();
    await waitFor(() => expect(mockMmCostOverview).toHaveBeenCalledTimes(1));
  });

  it('run ingestion: loading state during the run, then the per-phase summary', async () => {
    // NOTE: the mocked localize interpolates {{key}} placeholders; the raw
    // i18n keys (com_ui_mm_review_config_admin_*) carry no placeholders, so
    // numeric assertions below check the per-phase ROWS and the block
    // presence, not the interpolated counter values.
    setRole('ADMIN');
    let resolveRun: (v: unknown) => void = () => {};
    mockMmIngestRun.mockReturnValue(
      new Promise((resolve) => {
        resolveRun = resolve;
      }),
    );
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    await userEvent.click(screen.getByText('com_ui_mm_review_config_admin_run_ingestion'));
    await waitFor(() => expect(mockMmIngestRun).toHaveBeenCalledTimes(1));
    // Loading state while the synchronous run is in flight.
    expect(screen.getByTestId('mm-config-admin-ingest-running')).toBeInTheDocument();
    // The button is gone while running (no double trigger).
    expect(
      screen.queryByText('com_ui_mm_review_config_admin_run_ingestion'),
    ).not.toBeInTheDocument();

    resolveRun(ingestRunResponse());

    const summary = await screen.findByTestId('mm-config-admin-ingest-summary');
    // Per-phase activity: every phase key renders its own row.
    for (const phase of ['extraction', 'moment', 'baseline', 'distill', 'personal']) {
      expect(
        within(summary).getByText(`com_ui_mm_review_config_admin_phase_${phase}`),
      ).toBeInTheDocument();
    }
    // Meter counters: the llmCalls / disabledCalls rows render (the mocked
    // localize returns the bare key, so the values are not in the DOM).
    expect(
      within(summary).getByText('com_ui_mm_review_config_admin_llm_calls'),
    ).toBeInTheDocument();
    expect(
      within(summary).getByText('com_ui_mm_review_config_admin_disabled_calls'),
    ).toBeInTheDocument();
    // linkGrowth / aliasMerge / republished blocks.
    expect(summary).toHaveTextContent('com_ui_mm_review_config_admin_link_growth');
    expect(summary).toHaveTextContent('com_ui_mm_review_config_admin_alias_merge');
    expect(summary).toHaveTextContent('com_ui_mm_review_config_admin_republished');
  });

  it('run ingestion failure shows an error, never a summary', async () => {
    setRole('ADMIN');
    mockMmIngestRun.mockRejectedValue(new Error('store down'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    await userEvent.click(screen.getByText('com_ui_mm_review_config_admin_run_ingestion'));
    const err = await screen.findByTestId('mm-config-admin-ingest-error');
    expect(err).toHaveTextContent('store down');
    expect(screen.queryByTestId('mm-config-admin-ingest-summary')).not.toBeInTheDocument();
    // The run button returns after the failure.
    expect(screen.getByText('com_ui_mm_review_config_admin_run_ingestion')).toBeInTheDocument();
  });

  it('cost overview renders actual spend by pass/user/month plus both projections', async () => {
    setRole('ADMIN');
    render(<ConfigRegion />);
    const cost = await screen.findByTestId('mm-config-admin-cost');
    await waitFor(() =>
      expect(
        within(cost).queryByText('com_ui_mm_review_config_admin_cost_loading'),
      ).not.toBeInTheDocument(),
    );

    // Actual buckets: pass keys and the month bucket render.
    expect(within(cost).getByText('extraction')).toBeInTheDocument();
    expect(within(cost).getByText('distill')).toBeInTheDocument();
    expect(within(cost).getByText('u1')).toBeInTheDocument();
    expect(within(cost).getByText('2026-12')).toBeInTheDocument();
    // Money is shown when prices are configured.
    expect(cost).toHaveTextContent('com_ui_mm_review_config_admin_money_total');
    // Both projections render.
    expect(
      within(cost).getByText('com_ui_mm_review_config_admin_cost_projected_nightly'),
    ).toBeInTheDocument();
    expect(
      within(cost).getByText('com_ui_mm_review_config_admin_cost_projected_rebuild'),
    ).toBeInTheDocument();
    // MM-139: both projection blocks carry a cadence header stating WHEN the
    // cost occurs (nightly = per scheduled run; rebuild = one-time).
    expect(
      within(cost).getByText('com_ui_mm_review_config_admin_cost_nightly_cadence'),
    ).toBeInTheDocument();
    expect(
      within(cost).getByText('com_ui_mm_review_config_admin_cost_rebuild_cadence'),
    ).toBeInTheDocument();
    expect(cost).toHaveTextContent('com_ui_mm_review_config_admin_cost_runs');
  });

  it('cost overview without prices shows tokens only (no fabricated money)', async () => {
    setRole('ADMIN');
    const resp = costOverviewResponse();
    delete (resp.actual as Record<string, unknown>).money;
    resp.projection.nightly.projected = {
      inputTokensPerDay: 8000,
      outputTokensPerDay: 2000,
    };
    delete (resp.projection.rebuild.totals as Record<string, unknown>).money;
    resp.pricesConfigured = false;
    mockMmCostOverview.mockResolvedValue(resp);
    render(<ConfigRegion />);
    const cost = await screen.findByTestId('mm-config-admin-cost');
    await waitFor(() =>
      expect(
        within(cost).queryByText('com_ui_mm_review_config_admin_cost_loading'),
      ).not.toBeInTheDocument(),
    );
    expect(cost).toHaveTextContent('extraction');
    expect(cost).toHaveTextContent('com_ui_mm_review_config_admin_tokens_only');
    expect(cost).not.toHaveTextContent('com_ui_mm_review_config_admin_money_total');
  });

  it('cost overview no-data nightly projection renders the reason, not a zero', async () => {
    setRole('ADMIN');
    const resp = costOverviewResponse();
    resp.projection.nightly = {
      data: 'no-data',
      reason: 'no persisted nightly run snapshots yet',
    };
    mockMmCostOverview.mockResolvedValue(resp);
    render(<ConfigRegion />);
    const cost = await screen.findByTestId('mm-config-admin-cost');
    await waitFor(() =>
      expect(
        within(cost).queryByText('com_ui_mm_review_config_admin_cost_loading'),
      ).not.toBeInTheDocument(),
    );
    expect(cost).toHaveTextContent('no persisted nightly run snapshots yet');
  });

  it('cost fetch failure shows an error note, never a fabricated overview', async () => {
    setRole('ADMIN');
    mockMmCostOverview.mockRejectedValue(new Error('403'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    const err = await screen.findByTestId('mm-config-admin-cost-error');
    expect(err).toHaveTextContent('403');
    expect(screen.queryByTestId('mm-config-admin-cost')).not.toBeInTheDocument();
  });

  it('the admin section sits below the rebuild section for admins', async () => {
    setRole('ADMIN');
    mockMmRebuildEstimate.mockResolvedValue({
      mode: 'estimate',
      scope: 'user',
      users: 1,
      totals: {
        conversations: 0,
        estimated_new_calls: 0,
        estimated_input_tokens: 0,
        estimated_output_tokens: 0,
        estimated_total_tokens: 0,
      },
      plans: null,
      requires_confirmation: true,
      note: 'estimate note',
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    const rebuild = await screen.findByTestId('mm-config-rebuild');
    const admin = await screen.findByTestId('mm-config-admin');
    const pos = rebuild.compareDocumentPosition(admin);
    expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
