/* eslint-disable i18next/no-literal-string -- Test harness controls are not product UI. */
import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '@testing-library/react';
import ConfigRegion from '../ConfigRegion';
import {
  mmPrompts,
  mmPromptHistory,
  mmPromptSave,
  mmConfig,
  mmPassPrefs,
  mmPutPassPrefs,
  mmRebuildEstimate,
  mmRebuildRun,
} from '../api';

jest.mock('../api', () => ({
  mmPrompts: jest.fn(),
  mmPromptHistory: jest.fn(),
  mmPromptSave: jest.fn(),
  mmConfig: jest.fn(),
  mmPassPrefs: jest.fn(),
  mmPutPassPrefs: jest.fn(),
  mmRebuildEstimate: jest.fn(),
  mmRebuildRun: jest.fn(),
}));
/** TooltipAnchor stand-in: renders the anchor (the child of `render`) as-is so
 *  the help buttons stay real, focusable buttons under test. */
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  TooltipAnchor: ({ render }: { render: React.ReactElement }) => render,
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

const SLOTS = ['memory-extraction', 'agent-improvement', 'personal-learning'];

const defaultPrompts = () =>
  SLOTS.map((slot) => ({ slot, text: `default text for ${slot}`, source: 'default', createdBy: 'default' }));

const configResponse = () => ({
  passes: { extraction: true, agentImprovement: false, personalLearning: true },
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
  ceiling: { extraction: true, agentImprovement: false, personalLearning: true },
  user: { extraction: true, agentImprovement: false, personalLearning: false },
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
  });

  it('renders three slots with effective text and the override badge when source is revision', async () => {
    mockMmPrompts.mockResolvedValue({
      prompts: [
        { slot: 'memory-extraction', text: 'revised extraction', source: 'revision', createdBy: 'user', validFrom: '2026-01-01T00:00:00.000Z' },
        { slot: 'agent-improvement', text: 'default text for agent-improvement', source: 'default' },
        { slot: 'personal-learning', text: 'default text for personal-learning', source: 'default' },
      ],
      overridable: true,
    });
    // The seed row in history IS the default text for a revised slot.
    mockMmPromptHistory.mockResolvedValue({
      slot: 'memory-extraction',
      history: [
        { slot: 'memory-extraction', text: 'the seed default', validFrom: '2025-01-01T00:00:00.000Z', seq: 0, createdBy: 'seed' },
        { slot: 'memory-extraction', text: 'revised extraction', validFrom: '2026-01-01T00:00:00.000Z', seq: 1, createdBy: 'user' },
      ],
    });
    render(<ConfigRegion />);

    expect(await screen.findByTestId('mm-config-region')).toBeInTheDocument();
    for (const slot of SLOTS) {
      expect(screen.getByTestId(`mm-config-slot-${slot}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('mm-config-effective-memory-extraction')).toHaveTextContent('revised extraction');
    expect(screen.getByTestId('mm-config-override-badge-memory-extraction')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-config-override-badge-agent-improvement')).not.toBeInTheDocument();
  });

  it('read-only mode (overridable false) renders no textarea and no save affordance', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: false });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    for (const slot of SLOTS) {
      expect(screen.queryByTestId(`mm-config-textarea-${slot}`)).not.toBeInTheDocument();
    }
    expect(screen.queryByText('com_ui_mm_review_config_save')).not.toBeInTheDocument();
  });

  it('editable mode renders textarea + save; save POSTs the revision and refreshes the slot', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    mockMmPromptSave.mockResolvedValue({ revision: { seq: 1, text: 'new text', validFrom: '2026-01-02T00:00:00.000Z', createdBy: 'user' } });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    const textarea = screen.getByTestId('mm-config-textarea-memory-extraction');
    await userEvent.type(textarea, 'new text');
    const slotEl = screen.getByTestId('mm-config-slot-memory-extraction');
    const saveBtn = within(slotEl).getByText('com_ui_mm_review_config_save').closest('button')!;
    expect(saveBtn).not.toBeDisabled();
    await userEvent.click(saveBtn);

    await waitFor(() => expect(mockMmPromptSave).toHaveBeenCalledWith('memory-extraction', 'new text'));
    // Refresh: listSlots is called again (initial load + post-save refresh).
    await waitFor(() => expect(mockMmPrompts).toHaveBeenCalledTimes(2));
  });

  it('save is disabled while the draft is empty', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    const slotEl = screen.getByTestId('mm-config-slot-memory-extraction');
    const saveBtn = within(slotEl).getByText('com_ui_mm_review_config_save').closest('button')!;
    expect(saveBtn).toBeDisabled();
  });

  it('history renders valid_from entries with createdBy', async () => {
    mockMmPromptHistory.mockResolvedValue({
      slot: 'memory-extraction',
      history: [
        { slot: 'memory-extraction', text: 'seed', validFrom: '2025-01-01T00:00:00.000Z', seq: 0, createdBy: 'seed' },
        { slot: 'memory-extraction', text: 'rev', validFrom: '2026-01-01T00:00:00.000Z', seq: 1, createdBy: 'user' },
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
    expect(within(screen.getByTestId('mm-config-slot-memory-extraction')).queryByText(/delete|remove/i)).not.toBeInTheDocument();
  });

  it('history shows the empty state when no revisions exist', async () => {
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    await userEvent.click(screen.getByTestId('mm-config-history-toggle-memory-extraction'));
    expect(await screen.findByTestId('mm-config-history-empty-memory-extraction')).toBeInTheDocument();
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
    expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute('data-enabled', 'false');
    // Ceiling-enabled passes are user toggles: enabled control.
    expect(screen.getByTestId('mm-config-pass-toggle-extraction')).toBeEnabled();
    expect(screen.getByTestId('mm-config-pass-toggle-personalLearning')).toBeEnabled();
    // Ceiling-disabled pass: disabled control + admin note.
    expect(screen.getByTestId('mm-config-pass-toggle-agentImprovement')).toBeDisabled();
    expect(within(agentImprovement).getByTestId('mm-config-pass-admin-agentImprovement')).toBeInTheDocument();
    // Enabled/disabled marking follows the effective state.
    expect(within(agentImprovement).getByText('com_ui_mm_review_config_pass_disabled')).toBeInTheDocument();
    expect(within(extraction).getByText('com_ui_mm_review_config_pass_enabled')).toBeInTheDocument();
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
    expect(screen.getByTestId('mm-config-pass-agentImprovement')).toHaveAttribute('data-enabled', 'false');
  });

  it('toggling a ceiling-enabled pass PUTs the new state and reflects the response', async () => {
    mockMmPutPassPrefs.mockResolvedValue({
      ceiling: { extraction: true, agentImprovement: false, personalLearning: true },
      // The server echoes the stored doc: the opt-in stuck.
      user: { extraction: true, agentImprovement: false, personalLearning: true },
      clamped: [],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-personalLearning');

    // personalLearning: ceiling true, user false -> clicking opts in.
    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-personalLearning'));
    await waitFor(() =>
      expect(mockMmPutPassPrefs).toHaveBeenCalledWith({ personalLearning: true }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute('data-enabled', 'true'),
    );
    expect(mockMmPutPassPrefs).toHaveBeenCalledTimes(1);
  });

  it('reverts the optimistic toggle and shows an error note when the PUT fails', async () => {
    mockMmPutPassPrefs.mockRejectedValue(new Error('boom'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-personalLearning');

    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-personalLearning'));
    // The error note appears and the switch reverts to the server truth.
    expect(await screen.findByTestId('mm-config-pass-error')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute('data-enabled', 'false'),
    );
  });

  it('renders provenance labels: shipped text file vs yaml override', async () => {
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-provenance-memory-extraction');
    expect(screen.getByTestId('mm-config-provenance-memory-extraction')).toHaveTextContent(
      'com_ui_mm_review_config_provenance_file',
    );
    expect(screen.getByTestId('mm-config-provenance-agent-improvement')).toHaveTextContent(
      'com_ui_mm_review_config_provenance_yaml',
    );
    expect(screen.getByTestId('mm-config-provenance-personal-learning')).toHaveTextContent(
      'com_ui_mm_review_config_provenance_file',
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
    expect(within(estimate).getByText('com_ui_mm_review_config_rebuild_conversations')).toBeInTheDocument();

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
    expect(await screen.findByTestId('mm-config-default-unavailable-memory-extraction')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-config-default-memory-extraction')).not.toBeInTheDocument();
  });

  it('renders keyboard-reachable help buttons for each pass toggle (MM-49 / UI-5c)', async () => {
    setRole('ADMIN');
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-extraction');

    /** One help button per pass, plus the rebuild help: all real buttons with
     *  a help aria-label, so getAllByRole('button', { name: /help/i }) sees
     *  them and they are keyboard-reachable by construction. */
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
});
