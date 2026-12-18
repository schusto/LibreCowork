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
   *  summary/cost assertions can check real numbers, not just keys.
   *  MM-139: the template is resolved from the raw en translation file
   *  FIRST (translation.json is plain data; jest reads it directly), so
   *  placeholder-free keys render their real English text and the headline
   *  assertions can check the exact rendered strings. Keys missing from the
   *  file fall back to the bare key. */
  useLocalize: () => {
    const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
    return (key: string, options?: Record<string, unknown>) => {
      let out = typeof en[key] === 'string' ? en[key] : key;
      for (const [k, v] of Object.entries(options ?? {})) {
        out = out.split('{' + '{' + k + '}' + '}').join(String(v));
      }
      return out;
    };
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
        calls: 14, // MM-139: the run's meter.llmCalls
        inputTokens: 8000,
        outputTokens: 2000,
      },
      projected: {
        callsPerDay: 14, // MM-139: last run x runsPerDay (1 here)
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
    expect(within(admin).getByText('Admin ops')).toBeInTheDocument();
    expect(within(admin).getByText('Run ingestion')).toBeInTheDocument();
    await waitFor(() => expect(mockMmCostOverview).toHaveBeenCalledTimes(1));
  });

  it('run ingestion: loading state during the run, then the per-phase summary', async () => {
    // NOTE: the mocked localize interpolates {{key}} placeholders against
    // the raw en strings (MM-139), so the rendered text is the real English
    // with real counter values.
    setRole('ADMIN');
    let resolveRun: (v: unknown) => void = () => {};
    mockMmIngestRun.mockReturnValue(
      new Promise((resolve) => {
        resolveRun = resolve;
      }),
    );
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    await userEvent.click(screen.getByText('Run ingestion'));
    await waitFor(() => expect(mockMmIngestRun).toHaveBeenCalledTimes(1));
    // Loading state while the synchronous run is in flight.
    expect(screen.getByTestId('mm-config-admin-ingest-running')).toBeInTheDocument();
    // The button is gone while running (no double trigger).
    expect(screen.queryByText('Run ingestion')).not.toBeInTheDocument();

    resolveRun(ingestRunResponse());

    const summary = await screen.findByTestId('mm-config-admin-ingest-summary');
    // Per-phase activity: every phase renders its own row with the
    // fixture's real counter values (fixture: extraction 6/4800/1200,
    // moment 2/1600/400, baseline 1/800/200, distill 2/1600/400,
    // personal 1/800/200).
    // Raw numbers: the phase rows interpolate the bucket values WITHOUT
    // the component's fmt() helper (only the cost block formats).
    const phaseRows: Array<[string, string]> = [
      ['extraction', 'extraction — 6 calls · 4800 input tokens · 1200 output tokens'],
      ['moment', 'moment — 2 calls · 1600 input tokens · 400 output tokens'],
      // count=1 pluralizes to "1 calls" under the mock (no i18next
      // plurals); the real app renders "1 call".
      ['baseline', 'baseline — 1 calls · 800 input tokens · 200 output tokens'],
      ['distill', 'distill — 2 calls · 1600 input tokens · 400 output tokens'],
      ['personal', 'personal — 1 calls · 800 input tokens · 200 output tokens'],
    ];
    for (const [phase, row] of phaseRows) {
      expect(within(summary).getByText(row)).toBeInTheDocument();
    }
    // Meter counters: the llmCalls / disabledCalls rows with their values.
    expect(within(summary).getByText('LLM calls: 12')).toBeInTheDocument();
    expect(within(summary).getByText('Disabled calls: 2')).toBeInTheDocument();
    // linkGrowth / aliasMerge / republished blocks.
    expect(summary).toHaveTextContent('Link growth');
    expect(summary).toHaveTextContent('u1 — 2 co-occurrence rows · 1 judged links');
    expect(summary).toHaveTextContent('Alias merge');
    expect(summary).toHaveTextContent('Republished pages');
    expect(summary).toHaveTextContent('1 republished · 0 failed');
  });

  it('run ingestion failure shows an error, never a summary', async () => {
    setRole('ADMIN');
    mockMmIngestRun.mockRejectedValue(new Error('store down'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    await userEvent.click(screen.getByText('Run ingestion'));
    const err = await screen.findByTestId('mm-config-admin-ingest-error');
    expect(err).toHaveTextContent('store down');
    expect(screen.queryByTestId('mm-config-admin-ingest-summary')).not.toBeInTheDocument();
    // The run button returns after the failure.
    expect(screen.getByText('Run ingestion')).toBeInTheDocument();
  });

  it('cost overview headline: cadence-labelled nightly + rebuild lines with the projected calls and tokens', async () => {
    setRole('ADMIN');
    render(<ConfigRegion />);
    const cost = await screen.findByTestId('mm-config-admin-cost');
    await waitFor(() =>
      expect(
        within(cost).queryByText('Loading cost overview…'),
      ).not.toBeInTheDocument(),
    );
    const headline = within(cost).getByTestId('mm-config-admin-cost-headline');

    // The ~/hooks mock interpolates {{key}} placeholders against the RAW
    // en key strings, so the rendered headline carries the real i18n
    // values with real numbers (fmt = toLocaleString('en-US')).
    // Nightly line: cadence clause (server cadenceHours=24) + tokens-first
    // figures with the projected calls.
    expect(headline).toHaveTextContent(
      'per scheduled ingestion run (every 24h): ~14 model calls · ~8,000 input + ~2,000 output tokens',
    );
    // Prices ARE configured: the headline money figures carry the cost and
    // the operator statement is NOT shown.
    expect(headline).toHaveTextContent('projected 0.5000 per night · 15.00 per 30 days');
    // Rebuild line: one-time cadence folded in + projected calls + money.
    expect(headline).toHaveTextContent('one-time, per full rebuild: ~20 projected model calls · ~16,000 input + ~4,000 output tokens');
    expect(headline).toHaveTextContent('projected rebuild spend: 2.5000');
    expect(
      within(headline).queryByTestId('mm-config-admin-cost-tokens-note'),
    ).not.toBeInTheDocument();
  });

  it('cost overview: per-user drill-down and meter details are collapsed by default', async () => {
    setRole('ADMIN');
    render(<ConfigRegion />);
    const cost = await screen.findByTestId('mm-config-admin-cost');
    await waitFor(() =>
      expect(
        within(cost).queryByText('Loading cost overview…'),
      ).not.toBeInTheDocument(),
    );

    // Both sections render their toggles, collapsed: the bucket internals
    // (pass keys, month bucket, runs line, money total) are NOT in the DOM.
    const perUser = within(cost).getByTestId('mm-config-admin-cost-per-user');
    const details = within(cost).getByTestId('mm-config-admin-cost-details');
    expect(
      within(perUser).getByTestId('mm-config-admin-cost-per-user-toggle'),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(
      within(details).getByTestId('mm-config-admin-cost-details-toggle'),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(within(cost).queryByText('extraction')).not.toBeInTheDocument();
    expect(within(cost).queryByText('2026-12')).not.toBeInTheDocument();
    expect(
      within(cost).queryByText('Persisted run snapshots: 4'),
    ).not.toBeInTheDocument();
    expect(
      within(cost).queryByText(/Actual spend \(priced tiers\)/),
    ).not.toBeInTheDocument();
    expect(
      within(details).getByText('Show meter details'),
    ).toBeInTheDocument();

    // Per-user toggle reveals the user row with its numbers (fmt: 11,200).
    await userEvent.click(
      within(perUser).getByTestId('mm-config-admin-cost-per-user-toggle'),
    );
    expect(
      within(perUser).getByTestId('mm-config-admin-cost-per-user-toggle'),
    ).toHaveAttribute('aria-expanded', 'true');
    // The mock interpolates against the raw en values, so the row renders
    // with real numbers (fmt: 11,200 / 2,800).
    expect(perUser).toHaveTextContent('u1 — 14 calls · 11,200 input · 2,800 output tokens');
  });

  it('cost overview: meter details toggle reveals runs line, buckets and money total', async () => {
    setRole('ADMIN');
    render(<ConfigRegion />);
    const cost = await screen.findByTestId('mm-config-admin-cost');
    await waitFor(() =>
      expect(
        within(cost).queryByText('Loading cost overview…'),
      ).not.toBeInTheDocument(),
    );
    const details = within(cost).getByTestId('mm-config-admin-cost-details');

    await userEvent.click(
      within(details).getByTestId('mm-config-admin-cost-details-toggle'),
    );
    expect(
      within(details).getByTestId('mm-config-admin-cost-details-toggle'),
    ).toHaveAttribute('aria-expanded', 'true');
    // The label flips to Hide.
    expect(within(details).getByText('Hide meter details')).toBeInTheDocument();
    // The moved internals render: runs line, pass + month buckets, money.
    expect(
      within(details).getByText('Persisted run snapshots: 4'),
    ).toBeInTheDocument();
    expect(within(details).getByText('extraction')).toBeInTheDocument();
    expect(within(details).getByText('distill')).toBeInTheDocument();
    expect(within(details).getByText('2026-12')).toBeInTheDocument();
    expect(details).toHaveTextContent('Actual spend (priced tiers): 1.2340');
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
        within(cost).queryByText('Loading cost overview…'),
      ).not.toBeInTheDocument(),
    );
    // The operator statement renders in the headline (tokens-only honesty:
    // no price was computed, so none is shown). The money total lives in the
    // collapsed meter details; absent from the DOM entirely.
    const headline = within(cost).getByTestId('mm-config-admin-cost-headline');
    expect(
      within(headline).getByTestId('mm-config-admin-cost-tokens-note'),
    ).toHaveTextContent("Tokens shown; multiply by your provider's rates for the price.");
    expect(cost).not.toHaveTextContent('Actual spend (priced tiers)');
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
        within(cost).queryByText('Loading cost overview…'),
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
