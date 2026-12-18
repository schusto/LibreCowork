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
  /** MM-95: the admin ops section fetches these on mount for admins; the
   *  rebuild tests below run as ADMIN, so the module mock must carry them. */
  mmIngestRun: jest.fn(),
  mmCostOverview: jest.fn(),
}));
/** TooltipAnchor stand-in: renders the anchor (the child of `render`) wrapped
 *  in a span carrying the description, mirroring the real contract, so the
 *  help buttons stay real, focusable buttons under test AND the popup text
 *  is assertable (same pattern as AssumptionsQueue.spec). */
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  TooltipAnchor: ({ description, render }: { description: string; render: React.ReactElement }) => (
    <span title={description}>{render}</span>
  ),
  /** MM-59 Switch stand-in (ToolsSection.spec pattern): a real role="switch" button forwarding aria-checked + data-testid so the old testid assertions and the new role/aria-checked assertions both work. */
  Switch: ({
    checked,
    disabled,
    'aria-label': ariaLabel,
    onCheckedChange,
    'data-testid': testId,
  }: {
    checked?: boolean;
    disabled?: boolean;
    'aria-label'?: string;
    onCheckedChange?: (value: boolean) => void;
    'data-testid'?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-testid={testId}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
  Button: ({
    children,
    onClick,
    disabled,
    'data-testid': testId,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    'data-testid'?: string;
  }) => (
    <button type="button" disabled={disabled} data-testid={testId} onClick={onClick}>
      {children}
    </button>
  ),
}));
/** Admin identity is injected per test (default: non-admin). The state lives
 *  on globalThis so the hoisted jest.mock factory can reach it. */
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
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
const mockMmPromptSave = mmPromptSave as jest.Mock;
const mockMmConfig = mmConfig as jest.Mock;
const mockMmPassPrefs = mmPassPrefs as jest.Mock;
const mockMmPutPassPrefs = mmPutPassPrefs as jest.Mock;
const mockMmRebuildEstimate = mmRebuildEstimate as jest.Mock;
const mockMmRebuildRun = mmRebuildRun as jest.Mock;
const mockMmIngestRun = mmIngestRun as jest.Mock;
const mockMmCostOverview = mmCostOverview as jest.Mock;

const SLOTS = ['memory-extraction', 'agent-improvement', 'personal-learning'];

/** MM-58: slot -> ingestion pass key (same mapping the component asserts). */
const SLOT_PASS_KEY: Record<string, string> = {
  'memory-extraction': 'extraction',
  'agent-improvement': 'agentImprovement',
  'personal-learning': 'personalLearning',
};

/** Pass key -> help i18n key (mirrors PASS_HELP_KEY; note the snake_case
 *  i18n keys do not always match the camelCase pass key). */
const PASS_HELP_KEY: Record<string, string> = {
  extraction: 'com_ui_mm_review_help_pass_extraction',
  agentImprovement: 'com_ui_mm_review_help_pass_agent_improvement',
  personalLearning: 'com_ui_mm_review_help_pass_personal_learning',
  linkJudge: 'com_ui_mm_review_help_pass_link_judge',
};

/** DOM order check: a appears before b inside the same <li> slot card. */
const beforeInSlot = (slot: string, a: HTMLElement, b: HTMLElement): boolean => {
  const li = (slot: string) =>
    document.querySelector(`[data-testid="mm-config-slot-${slot}"]`) as HTMLElement;
  const pos = a.compareDocumentPosition(b);
  return (
    (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && li(slot).contains(a) && li(slot).contains(b)
  );
};

const defaultPrompts = () =>
  SLOTS.map((slot) => ({
    slot,
    text: `default text for ${slot}`,
    source: 'default',
    createdBy: 'default',
  }));

const configResponse = () => ({
  passes: { extraction: true, agentImprovement: false, personalLearning: true, linkJudge: true },
  defaultsProvenance: {
    'memory-extraction': 'file',
    'agent-improvement': 'yaml',
    'personal-learning': 'file',
  },
});

/** MM-48: ceiling mirrors the config; user starts at the ceiling, except
 *  personalLearning where the user has opted out (exercises the case where
 *  the effective state differs from the ceiling). */
const passPrefsResponse = () => ({
  ceiling: { extraction: true, agentImprovement: false, personalLearning: true, linkJudge: true },
  user: { extraction: true, agentImprovement: false, personalLearning: false, linkJudge: false },
});

const estimateResponse = () => ({
  mode: 'estimate',
  scope: 'user',
  users: 1,
  totals: {
    conversations: 12,
    estimated_new_calls: 5,
    estimated_input_tokens: 1000,
    estimated_output_tokens: 200,
    estimated_total_tokens: 1200,
  },
  plans: {},
  requires_confirmation: true,
  note: 'estimate note',
});

const runResponse = () => ({
  status: 'done',
  mode: 'run',
  users: [
    {
      userId: 'u1',
      conversations: 12,
      proposals: 3,
      persisted: 3,
      failedRows: 0,
      pointersReStamped: 12,
    },
  ],
  meter: null,
  note: 'run note',
});

describe('ConfigRegion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setRole(undefined);
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: false });
    mockMmConfig.mockResolvedValue(configResponse());
    mockMmPassPrefs.mockResolvedValue(passPrefsResponse());
    mockMmPromptHistory.mockResolvedValue({ slot: 'memory-extraction', history: [] });
    /** MM-95: AdminSection mounts for admins and fetches the cost overview;
     *  these tests are about the rebuild flow, so the admin-endpoint mocks
     *  just need to resolve harmlessly. */
    mockMmCostOverview.mockResolvedValue({
      actual: { runs: 0, byPass: {}, byUser: {}, byMonth: {} },
      projection: { nightly: { data: 'no-data', reason: 'no snapshots' } },
      live: null,
      zeroLLM: false,
      pricesConfigured: false,
      note: 'test',
    });
    mockMmIngestRun.mockResolvedValue({
      users: [],
      proposals: 0,
      persisted: 0,
      failedRows: 0,
      conversationsProcessed: 0,
      conversationsCompleted: 0,
      conversationsRemaining: 0,
      budgetExhausted: false,
      reasons: [],
      errors: [],
      passes: {},
    });
  });

  it('renders three slots with effective text and the override badge when source is revision', async () => {
    mockMmPrompts.mockResolvedValue({
      prompts: [
        {
          slot: 'memory-extraction',
          text: 'revised extraction',
          source: 'revision',
          createdBy: 'user',
          validFrom: '2026-01-01T00:00:00.000Z',
        },
        {
          slot: 'agent-improvement',
          text: 'default text for agent-improvement',
          source: 'default',
        },
        {
          slot: 'personal-learning',
          text: 'default text for personal-learning',
          source: 'default',
        },
      ],
      overridable: true,
    });
    // The seed row in history IS the default text for a revised slot.
    mockMmPromptHistory.mockResolvedValue({
      slot: 'memory-extraction',
      history: [
        {
          slot: 'memory-extraction',
          text: 'the seed default',
          validFrom: '2025-01-01T00:00:00.000Z',
          seq: 0,
          createdBy: 'seed',
        },
        {
          slot: 'memory-extraction',
          text: 'revised extraction',
          validFrom: '2026-01-01T00:00:00.000Z',
          seq: 1,
          createdBy: 'user',
        },
      ],
    });
    render(<ConfigRegion />);

    expect(await screen.findByTestId('mm-config-region')).toBeInTheDocument();
    for (const slot of SLOTS) {
      expect(screen.getByTestId(`mm-config-slot-${slot}`)).toBeInTheDocument();
    }
    // MM-59: overridable renders the effective text in an editable textarea (value, not textContent).
    expect(screen.getByTestId('mm-config-effective-memory-extraction')).toHaveValue(
      'revised extraction',
    );
    expect(screen.getByTestId('mm-config-override-badge-memory-extraction')).toBeInTheDocument();
    expect(
      screen.queryByTestId('mm-config-override-badge-agent-improvement'),
    ).not.toBeInTheDocument();
    // MM-58: history is prefetched for revision-sourced slots without any
    // user action (the default underneath must not depend on expanding).
    await waitFor(() => expect(mockMmPromptHistory).toHaveBeenCalledWith('memory-extraction'));
  });

  /* ── MM-59 item 1: in-place editing of the active prompt ─────────────── */

  it('MM-59: overridable mode renders the effective prompt as an editable textarea prefilled with the effective text', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    for (const slot of SLOTS) {
      const editor = screen.getByTestId(`mm-config-effective-${slot}`);
      expect(editor.tagName).toBe('TEXTAREA');
      expect(editor).toHaveValue(`default text for ${slot}`);
      // The old append-only textarea is GONE (in-place editing is the one way).
      expect(screen.queryByTestId(`mm-config-textarea-${slot}`)).not.toBeInTheDocument();
    }
  });

  it('MM-59: editing the effective text and clicking Save POSTs the edited text and refreshes the slot', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    mockMmPromptSave.mockResolvedValue({
      revision: {
        seq: 1,
        text: 'revised extraction text',
        validFrom: '2026-01-02T00:00:00.000Z',
        createdBy: 'user',
      },
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    const editor = screen.getByTestId('mm-config-effective-memory-extraction');
    await userEvent.clear(editor);
    await userEvent.type(editor, 'revised extraction text');
    const slotEl = screen.getByTestId('mm-config-slot-memory-extraction');
    const saveBtn = within(slotEl).getByText('com_ui_mm_review_config_save').closest('button')!;
    expect(saveBtn).not.toBeDisabled();
    await userEvent.click(saveBtn);

    await waitFor(() =>
      expect(mockMmPromptSave).toHaveBeenCalledWith('memory-extraction', 'revised extraction text'),
    );
    // Refresh: listSlots is called again (initial load + post-save refresh).
    await waitFor(() => expect(mockMmPrompts).toHaveBeenCalledTimes(2));
    // The refreshed effective text stays in the editor (never cleared to
    // empty). The default mock keeps serving the same text after the
    // refresh, so the editor must still hold the edited text.
    expect(screen.getByTestId('mm-config-effective-memory-extraction')).toHaveValue(
      'revised extraction text',
    );
  });

  it('MM-59: save is disabled while the text is unchanged from the effective text or empty', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    const slotEl = screen.getByTestId('mm-config-slot-memory-extraction');
    const saveBtn = within(slotEl).getByText('com_ui_mm_review_config_save').closest('button')!;

    // Untouched (seeded with the effective text): no-op revision suppressed.
    expect(saveBtn).toBeDisabled();

    const editor = screen.getByTestId('mm-config-effective-memory-extraction');
    // Empty text: save stays disabled.
    await userEvent.clear(editor);
    expect(saveBtn).toBeDisabled();
    // Type back the SAME text: still unchanged -> still disabled.
    await userEvent.type(editor, `default text for memory-extraction`);
    expect(saveBtn).toBeDisabled();
    // One character different: enabled.
    await userEvent.type(editor, '!');
    expect(saveBtn).not.toBeDisabled();
  });

  it('MM-59: read-only mode (overridable false) renders the effective prompt read-only, no editor textarea', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: false });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    for (const slot of SLOTS) {
      const effective = screen.getByTestId(`mm-config-effective-${slot}`);
      // Read-only rendering: a <pre>, never an editable textarea.
      expect(effective.tagName).toBe('PRE');
      expect(effective).toHaveTextContent(`default text for ${slot}`);
      expect(screen.queryByTestId(`mm-config-textarea-${slot}`)).not.toBeInTheDocument();
    }
    expect(screen.queryByText('com_ui_mm_review_config_save')).not.toBeInTheDocument();
  });

  it('history renders valid_from entries with createdBy', async () => {
    mockMmPromptHistory.mockResolvedValue({
      slot: 'memory-extraction',
      history: [
        {
          slot: 'memory-extraction',
          text: 'seed',
          validFrom: '2025-01-01T00:00:00.000Z',
          seq: 0,
          createdBy: 'seed',
        },
        {
          slot: 'memory-extraction',
          text: 'rev',
          validFrom: '2026-01-01T00:00:00.000Z',
          seq: 1,
          createdBy: 'user',
        },
      ],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    await userEvent.click(screen.getByTestId('mm-config-history-toggle-memory-extraction'));
    const entry0 = await screen.findByTestId('mm-config-history-entry-memory-extraction-0');
    expect(entry0).toHaveTextContent('2025-01-01T00:00:00.000Z');
    expect(entry0).toHaveTextContent('seed');
    const entry1 = screen.getByTestId('mm-config-history-entry-memory-extraction-1');
    expect(entry1).toHaveTextContent('2026-01-01T00:00:00.000Z');
    expect(entry1).toHaveTextContent('user');
    /** No destructive action anywhere in the history list. */
    expect(
      within(screen.getByTestId('mm-config-slot-memory-extraction')).queryByText(/delete|remove/i),
    ).not.toBeInTheDocument();
  });

  it('history shows the empty state when no revisions exist', async () => {
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    await userEvent.click(screen.getByTestId('mm-config-history-toggle-memory-extraction'));
    expect(
      await screen.findByTestId('mm-config-history-empty-memory-extraction'),
    ).toBeInTheDocument();
  });

  it('renders pass toggles from /pass-prefs: user state drives the switch, /config still loads', async () => {
    render(<ConfigRegion />);
    const region = await screen.findByTestId('mm-config-region');
    await screen.findByTestId('mm-config-pass-extraction');
    await waitFor(() => expect(mockMmConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockMmPassPrefs).toHaveBeenCalledTimes(1));
    void region;

    // data-enabled reflects the USER effective state, not the raw config:
    // personalLearning is ceiling-enabled but the user opted out.
    const extraction = screen.getByTestId('mm-config-pass-extraction');
    expect(extraction).toHaveAttribute('data-enabled', 'true');
    const agentImprovement = screen.getByTestId('mm-config-pass-agentImprovement');
    expect(agentImprovement).toHaveAttribute('data-enabled', 'false');
    expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute(
      'data-enabled',
      'false',
    );
    // Ceiling-enabled passes are user toggles: enabled Switch (MM-59: role="switch").
    expect(screen.getByTestId('mm-config-pass-toggle-extraction')).toBeEnabled();
    expect(screen.getByTestId('mm-config-pass-toggle-personalLearning')).toBeEnabled();
    expect(screen.getByTestId('mm-config-pass-toggle-extraction')).toHaveAttribute(
      'role',
      'switch',
    );
    expect(screen.getByTestId('mm-config-pass-toggle-extraction')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByTestId('mm-config-pass-toggle-personalLearning')).toHaveAttribute(
      'aria-checked',
      'false',
    );
    // Ceiling-disabled pass: disabled control + admin note.
    expect(screen.getByTestId('mm-config-pass-toggle-agentImprovement')).toBeDisabled();
    expect(screen.getByTestId('mm-config-pass-toggle-agentImprovement')).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(
      within(agentImprovement).getByTestId('mm-config-pass-admin-agentImprovement'),
    ).toBeInTheDocument();
    // Enabled/disabled marking follows the effective state.
    expect(
      within(agentImprovement).getByText('com_ui_mm_review_config_pass_disabled'),
    ).toBeInTheDocument();
    expect(
      within(extraction).getByText('com_ui_mm_review_config_pass_enabled'),
    ).toBeInTheDocument();
  });

  it('ceiling-disabled pass renders disabled with the admin note and is not clickable', async () => {
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-agentImprovement');

    const toggle = screen.getByTestId('mm-config-pass-toggle-agentImprovement');
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId('mm-config-pass-admin-agentImprovement')).toBeInTheDocument();

    // A click on a disabled control fires nothing: no PUT, no state change.
    await userEvent.click(toggle);
    expect(mockMmPutPassPrefs).not.toHaveBeenCalled();
    expect(screen.getByTestId('mm-config-pass-agentImprovement')).toHaveAttribute(
      'data-enabled',
      'false',
    );
  });

  it('toggling a ceiling-enabled pass PUTs the new state and reflects the response', async () => {
    mockMmPutPassPrefs.mockResolvedValue({
      ceiling: {
        extraction: true,
        agentImprovement: false,
        personalLearning: true,
        linkJudge: true,
      },
      // The server echoes the stored doc: the opt-in stuck.
      user: { extraction: true, agentImprovement: false, personalLearning: true, linkJudge: true },
      clamped: [],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-personalLearning');

    // personalLearning: ceiling true, user false -> clicking opts in.
    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-personalLearning'));
    await waitFor(() =>
      expect(mockMmPutPassPrefs).toHaveBeenCalledWith({
        extraction: true,
        agentImprovement: false,
        personalLearning: true,
        linkJudge: false,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute(
        'data-enabled',
        'true',
      ),
    );
    // MM-59: the Switch reflects the stored truth via aria-checked.
    expect(screen.getByTestId('mm-config-pass-toggle-personalLearning')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(mockMmPutPassPrefs).toHaveBeenCalledTimes(1);
  });

  /* MM-59 item 2 (persistence fix): the server clampToCeiling treats ABSENT
   * keys as reset-to-ceiling, so a single-key PUT silently clobbers the
   * other passes. The toggle must PUT the FULL desired state. */
  it('MM-59: toggling personalLearning PUTs the FULL three-key state, not a single key', async () => {
    mockMmPutPassPrefs.mockResolvedValue({
      ceiling: {
        extraction: true,
        agentImprovement: false,
        personalLearning: true,
        linkJudge: true,
      },
      user: { extraction: true, agentImprovement: false, personalLearning: true, linkJudge: true },
      clamped: [],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-personalLearning');

    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-personalLearning'));
    await waitFor(() => expect(mockMmPutPassPrefs).toHaveBeenCalledTimes(1));
    const payload = mockMmPutPassPrefs.mock.calls[0][0];
    expect(payload).toEqual({
      extraction: true,
      agentImprovement: false,
      personalLearning: true,
      linkJudge: false,
    });
    // Explicitly NOT the legacy single-key clobber payload.
    expect(Object.keys(payload).sort()).toEqual([
      'agentImprovement',
      'extraction',
      'linkJudge',
      'personalLearning',
    ]);
  });

  it('MM-59: toggling extraction (currently on) PUTs the full state with extraction off', async () => {
    mockMmPutPassPrefs.mockResolvedValue({
      ceiling: {
        extraction: true,
        agentImprovement: false,
        personalLearning: true,
        linkJudge: true,
      },
      user: {
        extraction: false,
        agentImprovement: false,
        personalLearning: false,
        linkJudge: false,
      },
      clamped: [],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-extraction');

    // extraction: ceiling true, user true -> clicking opts out.
    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-extraction'));
    await waitFor(() => expect(mockMmPutPassPrefs).toHaveBeenCalledTimes(1));
    expect(mockMmPutPassPrefs.mock.calls[0][0]).toEqual({
      extraction: false,
      agentImprovement: false,
      personalLearning: false,
      linkJudge: false,
    });
  });

  it('reverts the optimistic toggle and shows an error note when the PUT fails', async () => {
    mockMmPutPassPrefs.mockRejectedValue(new Error('boom'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-personalLearning');

    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-personalLearning'));
    // The error note appears and the switch reverts to the server truth.
    expect(await screen.findByTestId('mm-config-pass-error')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute(
        'data-enabled',
        'false',
      ),
    );
  });

  /* MM-70: the LLM link judge toggle. Same MM-48 discipline (ceiling ->
   * user choice -> admin badge) in its own card, no prompt slot. */
  it('MM-70: renders the linkJudge toggle from /pass-prefs with help text', async () => {
    render(<ConfigRegion />);
    const card = await screen.findByTestId('mm-config-pass-linkJudge');
    // user false (fixture), ceiling true -> enabled switch, off state.
    expect(card).toHaveAttribute('data-enabled', 'false');
    expect(card).toHaveAttribute('data-ceiling', 'true');
    const toggle = screen.getByTestId('mm-config-pass-toggle-linkJudge');
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    // Help popup present (the deterministic linkage is always on, zero-LLM).
    expect(screen.getByTestId('mm-config-pass-help-linkJudge')).toBeInTheDocument();
    // No prompt-slot card for the judge: the toggle card is NOT inside a slot li.
    expect(screen.queryByTestId('mm-config-slot-linkJudge')).not.toBeInTheDocument();
  });

  it('MM-70: ceiling-disabled linkJudge renders locked with the admin badge', async () => {
    mockMmPassPrefs.mockResolvedValue({
      ceiling: {
        extraction: true,
        agentImprovement: false,
        personalLearning: true,
        linkJudge: false,
      },
      user: {
        extraction: true,
        agentImprovement: false,
        personalLearning: false,
        linkJudge: false,
      },
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-linkJudge');
    expect(screen.getByTestId('mm-config-pass-toggle-linkJudge')).toBeDisabled();
    expect(screen.getByTestId('mm-config-pass-admin-linkJudge')).toBeInTheDocument();
  });

  it('MM-70: toggling linkJudge PUTs the FULL four-key state', async () => {
    mockMmPutPassPrefs.mockResolvedValue({
      ceiling: {
        extraction: true,
        agentImprovement: false,
        personalLearning: true,
        linkJudge: true,
      },
      user: { extraction: true, agentImprovement: false, personalLearning: false, linkJudge: true },
      clamped: [],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-linkJudge');
    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-linkJudge'));
    await waitFor(() => expect(mockMmPutPassPrefs).toHaveBeenCalledTimes(1));
    expect(mockMmPutPassPrefs.mock.calls[0][0]).toEqual({
      extraction: true,
      agentImprovement: false,
      personalLearning: false,
      linkJudge: true,
    });
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-linkJudge')).toHaveAttribute(
        'data-enabled',
        'true',
      ),
    );
  });

  it('MM-63: renders provenance labels: shipped prompt file vs yaml override', async () => {
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-provenance-memory-extraction');
    expect(screen.getByTestId('mm-config-provenance-memory-extraction')).toHaveTextContent(
      'com_ui_mm_review_config_provenance_prompt_file',
    );
    expect(screen.getByTestId('mm-config-provenance-agent-improvement')).toHaveTextContent(
      'com_ui_mm_review_config_provenance_yaml',
    );
    expect(screen.getByTestId('mm-config-provenance-personal-learning')).toHaveTextContent(
      'com_ui_mm_review_config_provenance_prompt_file',
    );
  });

  it('non-admin sees no rebuild control at all', async () => {
    setRole('USER');
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    expect(screen.queryByTestId('mm-config-rebuild')).not.toBeInTheDocument();
    expect(mockMmRebuildEstimate).not.toHaveBeenCalled();
  });

  it('admin rebuild flow: estimate first, explicit confirm before the run POST', async () => {
    setRole('ADMIN');
    mockMmRebuildEstimate.mockResolvedValue(estimateResponse());
    mockMmRebuildRun.mockResolvedValue(runResponse());
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    await userEvent.click(screen.getByText('com_ui_mm_review_config_rebuild'));
    await waitFor(() => expect(mockMmRebuildEstimate).toHaveBeenCalledTimes(1));
    /** The run POST must NOT have fired on estimate. */
    expect(mockMmRebuildRun).not.toHaveBeenCalled();

    const estimate = await screen.findByTestId('mm-config-rebuild-estimate');
    expect(estimate).toHaveTextContent('estimate note');
    expect(
      within(estimate).getByText('com_ui_mm_review_config_rebuild_conversations'),
    ).toBeInTheDocument();

    await userEvent.click(within(estimate).getByText('com_ui_mm_review_config_rebuild_confirm'));
    await waitFor(() => expect(mockMmRebuildRun).toHaveBeenCalledTimes(1));
    const summary = await screen.findByTestId('mm-config-rebuild-summary');
    expect(summary).toHaveTextContent('run note');
  });

  it('shows the loading state while prompts are in flight', async () => {
    mockMmPrompts.mockReturnValue(new Promise(() => {}));
    render(<ConfigRegion />);
    expect(screen.getByTestId('mm-config-loading')).toBeInTheDocument();
    // Let the still-pending config fetch settle inside act() so the
    // assertion above is not followed by an untracked state update.
    await waitFor(() => expect(mockMmConfig).toHaveBeenCalledTimes(1));
  });

  it('shows the error state with retry when the prompts endpoint fails', async () => {
    mockMmPrompts.mockRejectedValueOnce(new Error('boom'));
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: false });
    render(<ConfigRegion />);

    expect(await screen.findByTestId('mm-config-error')).toBeInTheDocument();
    await userEvent.click(screen.getByText('com_ui_mm_review_retry'));
    expect(await screen.findByTestId('mm-config-region')).toBeInTheDocument();
  });

  /** Honesty rule: a revised slot with no history still shows an explicit
   *  "default unavailable" note; a default is never fabricated. */
  it('never fabricates a default: unavailable note when no default source exists', async () => {
    mockMmPrompts.mockResolvedValue({
      prompts: [
        { slot: 'memory-extraction', text: 'revised', source: 'revision', createdBy: 'user' },
        { slot: 'agent-improvement', text: 'd', source: 'default' },
        { slot: 'personal-learning', text: 'd', source: 'default' },
      ],
      overridable: true,
    });
    mockMmPromptHistory.mockResolvedValue({ slot: 'memory-extraction', history: [] });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    await userEvent.click(screen.getByTestId('mm-config-history-toggle-memory-extraction'));
    expect(
      await screen.findByTestId('mm-config-default-unavailable-memory-extraction'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('mm-config-default-memory-extraction')).not.toBeInTheDocument();
  });

  it('renders keyboard-reachable help buttons for each pass toggle (MM-49 / UI-5c)', async () => {
    setRole('ADMIN');
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-extraction');

    /** MM-58: the pass help buttons live inside the slot cards now (the
     *  shared passes section is gone); they are still real, focusable
     *  buttons with a help aria-label, keyboard-reachable by construction. */
    const helpButtons = screen.getAllByRole('button', { name: /help/i });
    expect(helpButtons.length).toBeGreaterThan(0);
    for (const passKey of ['extraction', 'agentImprovement', 'personalLearning']) {
      expect(screen.getByTestId(`mm-config-pass-help-${passKey}`)).toBeInTheDocument();
    }
    // Rebuild section help exists for admins.
    expect(screen.getByTestId('mm-config-rebuild-help')).toBeInTheDocument();
    // Every help control is a focusable <button>, not a decorative span.
    for (const btn of helpButtons) {
      expect(btn.tagName).toBe('BUTTON');
      expect(btn).not.toBeDisabled();
    }
  });
  /* ── MM-58 ─────────────────────────────────────────────────────────── */

  it('MM-58: each slot renders its pass toggle BEFORE the prompt editor', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    await screen.findByTestId('mm-config-pass-extraction');

    for (const slot of SLOTS) {
      const passKey = SLOT_PASS_KEY[slot];
      /** MM-59: the editor is the in-place effective-text control (the old append-only textarea is gone); the toggle still precedes it. */
      const toggle = screen.getByTestId(`mm-config-pass-toggle-${passKey}`);
      const editor = screen.getByTestId(`mm-config-effective-${slot}`);
      expect(beforeInSlot(slot, toggle, editor)).toBe(true);
    }
  });

  it('MM-58: the shared passes section is gone; toggles live inside the slots', async () => {
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    await screen.findByTestId('mm-config-pass-extraction');

    // No standalone passes container / heading note survives the restructure.
    expect(screen.queryByText('com_ui_mm_review_config_passes_title')).not.toBeInTheDocument();
    for (const slot of SLOTS) {
      const passKey = SLOT_PASS_KEY[slot];
      const li = screen.getByTestId(`mm-config-slot-${slot}`);
      expect(within(li).getByTestId(`mm-config-pass-${passKey}`)).toBeInTheDocument();
      expect(within(li).getByTestId(`mm-config-pass-toggle-${passKey}`)).toBeInTheDocument();
    }
  });

  it('MM-62: each editor help button shows the no-rebuild disclosure, not the frozen pass help (UI-13)', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    await screen.findByTestId('mm-config-pass-extraction');

    for (const slot of SLOTS) {
      const passKey = SLOT_PASS_KEY[slot];
      const editorHelp = screen.getByTestId(`mm-config-editor-help-${slot}`);
      const toggleHelp = screen.getByTestId(`mm-config-pass-help-${passKey}`);
      // MM-62: the Save-row (?) carries the NEW save-revision disclosure key;
      // the toggle's (?) keeps the frozen MM-49 pass help text. The duplicate
      // is gone: the two popups must differ.
      expect(editorHelp.closest('span[title]')).toHaveAttribute(
        'title',
        'com_ui_mm_review_config_save_help',
      );
      expect(toggleHelp.closest('span[title]')).toHaveAttribute('title', PASS_HELP_KEY[passKey]);
      expect(editorHelp.closest('span[title]')).not.toHaveAttribute(
        'title',
        toggleHelp.closest('span[title]')!.getAttribute('title')!,
      );
    }
  });

  it('MM-58: after a successful save with history open the trail re-fetches and the new revision renders', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    mockMmPromptHistory.mockResolvedValue({
      slot: 'memory-extraction',
      history: [
        {
          slot: 'memory-extraction',
          text: 'seed',
          validFrom: '2025-01-01T00:00:00.000Z',
          seq: 0,
          createdBy: 'seed',
        },
      ],
    });
    mockMmPromptSave.mockResolvedValue({
      revision: {
        seq: 1,
        text: 'new text',
        validFrom: '2026-01-02T00:00:00.000Z',
        createdBy: 'user',
      },
    });
    /** First fetch: seed only. The post-save re-fetch: the store now holds
     *  the appended revision (append-only trail, oldest first). */
    mockMmPromptHistory
      .mockResolvedValueOnce({
        slot: 'memory-extraction',
        history: [
          {
            slot: 'memory-extraction',
            text: 'seed',
            validFrom: '2025-01-01T00:00:00.000Z',
            seq: 0,
            createdBy: 'seed',
          },
        ],
      })
      .mockResolvedValue({
        slot: 'memory-extraction',
        history: [
          {
            slot: 'memory-extraction',
            text: 'seed',
            validFrom: '2025-01-01T00:00:00.000Z',
            seq: 0,
            createdBy: 'seed',
          },
          {
            slot: 'memory-extraction',
            text: 'new text',
            validFrom: '2026-01-02T00:00:00.000Z',
            seq: 1,
            createdBy: 'user',
          },
        ],
      });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    // Open history first: this fetches the trail (call #1).
    await userEvent.click(screen.getByTestId('mm-config-history-toggle-memory-extraction'));
    await screen.findByTestId('mm-config-history-entry-memory-extraction-0');
    expect(mockMmPromptHistory).toHaveBeenCalledTimes(1);

    // MM-59: edit the in-place effective editor, then save.
    const editor = screen.getByTestId('mm-config-effective-memory-extraction');
    await userEvent.clear(editor);
    await userEvent.type(editor, 'new text');
    const saveBtn = within(screen.getByTestId('mm-config-slot-memory-extraction'))
      .getByText('com_ui_mm_review_config_save')
      .closest('button')!;
    await userEvent.click(saveBtn);

    // The open history re-fetches WITHOUT manual toggling (call #2) and the
    // new revision renders immediately.
    await waitFor(() => expect(mockMmPromptHistory).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByTestId('mm-config-history-entry-memory-extraction-1'),
    ).toHaveTextContent('2026-01-02T00:00:00.000Z');
  });

  it('MM-58: a revision-sourced slot shows its default WITHOUT expanding history', async () => {
    mockMmPrompts.mockResolvedValue({
      prompts: [
        { slot: 'memory-extraction', text: 'revised', source: 'revision', createdBy: 'user' },
        { slot: 'agent-improvement', text: 'd', source: 'default' },
        { slot: 'personal-learning', text: 'd', source: 'default' },
      ],
      overridable: true,
    });
    mockMmPromptHistory.mockResolvedValue({
      slot: 'memory-extraction',
      history: [
        {
          slot: 'memory-extraction',
          text: 'the seed default',
          validFrom: '2025-01-01T00:00:00.000Z',
          seq: 0,
          createdBy: 'seed',
        },
        {
          slot: 'memory-extraction',
          text: 'revised',
          validFrom: '2026-01-01T00:00:00.000Z',
          seq: 1,
          createdBy: 'user',
        },
      ],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    // History was NEVER expanded in this test, yet the prefetched oldest
    // row renders as the default underneath the override.
    const defaultBlock = await screen.findByTestId('mm-config-default-memory-extraction');
    expect(defaultBlock).toHaveTextContent('the seed default');
    expect(
      screen.queryByTestId('mm-config-default-unavailable-memory-extraction'),
    ).not.toBeInTheDocument();
    expect(mockMmPromptHistory).toHaveBeenCalledWith('memory-extraction');
  });

  it('MM-58: prefs-unavailable renders an honest note per slot, never a fake switch', async () => {
    mockMmPassPrefs.mockRejectedValue(new Error('boom'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    for (const slot of SLOTS) {
      const passKey = SLOT_PASS_KEY[slot];
      const li = screen.getByTestId(`mm-config-slot-${slot}`);
      // The pass row exists but carries the unavailable NOTE, not a control.
      expect(
        within(li).getByText('com_ui_mm_review_config_passes_unavailable'),
      ).toBeInTheDocument();
      expect(within(li).queryByTestId(`mm-config-pass-toggle-${passKey}`)).not.toBeInTheDocument();
      expect(within(li).queryByRole('switch')).not.toBeInTheDocument();
    }
  });
});
