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
} from '../api';
import ConfigRegion from '../ConfigRegion';

/**
 * MM-134 step 7: behavioral spec for the refactored ConfigRegion
 * composition (PassToggleCard / PromptEditor / DefaultBlock /
 * RevisionHistory). Complements ConfigRegion.spec.tsx (which keeps the
 * regression coverage); this file asserts the SEVEN card behaviors,
 * including the MM-134 error-<p> reconciliation (exactly one error note
 * per slot, parent-owned sibling).
 *
 * Harness copied from ConfigRegion.spec.tsx: same api mocks, same
 * @librechat/client stand-ins (Switch forwards role/aria-checked), same
 * i18n identity localize (key === text).
 */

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
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  TooltipAnchor: ({ description, render }: { description: string; render: React.ReactElement }) => (
    <span title={description}>{render}</span>
  ),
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
const _mockMmRebuildEstimate = mmRebuildEstimate as jest.Mock;
const _mockMmRebuildRun = mmRebuildRun as jest.Mock;

const SLOTS = ['memory-extraction', 'agent-improvement', 'personal-learning'];

/** Slot -> ingestion pass key (same mapping the component asserts). */
const SLOT_PASS_KEY: Record<string, string> = {
  'memory-extraction': 'extraction',
  'agent-improvement': 'agentImprovement',
  'personal-learning': 'personalLearning',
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

/** Same fixture as the regression spec: agentImprovement is ceiling-OFF;
 *  personalLearning is ceiling-ON but user-OFF (the toggle case). */
const passPrefsResponse = () => ({
  ceiling: { extraction: true, agentImprovement: false, personalLearning: true, linkJudge: true },
  user: { extraction: true, agentImprovement: false, personalLearning: false, linkJudge: false },
});

describe('ConfigRegion behavior (MM-134 refactor)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setRole(undefined);
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: false });
    mockMmConfig.mockResolvedValue(configResponse());
    mockMmPassPrefs.mockResolvedValue(passPrefsResponse());
    mockMmPromptHistory.mockResolvedValue({ slot: 'memory-extraction', history: [] });
  });

  /* ── Case 1: independent PassToggleCard instances ───────────────────── */

  it('MM-134: pass cards render independently: toggling linkJudge leaves extraction untouched and vice versa', async () => {
    // The PUT echoes the stored doc: whatever full state we sent IS truth.
    mockMmPutPassPrefs.mockImplementation(async (payload: Record<string, boolean>) => ({
      ceiling: passPrefsResponse().ceiling,
      user: payload,
      clamped: [],
    }));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-linkJudge');

    // Toggle linkJudge ON (user false -> true): extraction untouched.
    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-linkJudge'));
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-linkJudge')).toHaveAttribute(
        'data-enabled',
        'true',
      ),
    );
    expect(screen.getByTestId('mm-config-pass-extraction')).toHaveAttribute('data-enabled', 'true');
    expect(screen.getByTestId('mm-config-pass-toggle-extraction')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Toggle extraction OFF: linkJudge stays ON (no shared state).
    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-extraction'));
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-extraction')).toHaveAttribute(
        'data-enabled',
        'false',
      ),
    );
    expect(screen.getByTestId('mm-config-pass-linkJudge')).toHaveAttribute('data-enabled', 'true');
    expect(screen.getByTestId('mm-config-pass-toggle-linkJudge')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Each PUT carried the FULL state with only its own key flipped.
    expect(mockMmPutPassPrefs).toHaveBeenCalledTimes(2);
    const [first, second] = mockMmPutPassPrefs.mock.calls.map((c) => c[0]);
    expect(first).toEqual({
      extraction: true,
      agentImprovement: false,
      personalLearning: false,
      linkJudge: true,
    });
    expect(second).toEqual({
      extraction: false,
      agentImprovement: false,
      personalLearning: false,
      linkJudge: true,
    });
  });

  /* ── Case 2: ceiling-disabled lock + full-state PUT (MM-59 fix) ─────── */

  it('MM-134: ceiling-disabled pass is locked with the admin badge; enabled toggle PUTs all four pass keys', async () => {
    mockMmPutPassPrefs.mockResolvedValue({
      ceiling: passPrefsResponse().ceiling,
      user: {
        extraction: true,
        agentImprovement: false,
        personalLearning: false,
        linkJudge: false,
      },
      clamped: [],
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-extraction');

    // agentImprovement: ceiling false -> disabled switch + "set by admin".
    expect(screen.getByTestId('mm-config-pass-toggle-agentImprovement')).toBeDisabled();
    expect(screen.getByTestId('mm-config-pass-admin-agentImprovement')).toBeInTheDocument();

    // extraction: ceiling true -> enabled toggle; the PUT carries ALL keys.
    const toggle = screen.getByTestId('mm-config-pass-toggle-extraction');
    expect(toggle).toBeEnabled();
    await userEvent.click(toggle);
    await waitFor(() => expect(mockMmPutPassPrefs).toHaveBeenCalledTimes(1));
    const payload = mockMmPutPassPrefs.mock.calls[0][0];
    expect(Object.keys(payload).sort()).toEqual([
      'agentImprovement',
      'extraction',
      'linkJudge',
      'personalLearning',
    ]);
    // extraction was user-true in the fixture: the flip is to false.
    expect(payload.extraction).toBe(false);
  });

  /* ── Case 3a: optimistic toggle reconciles from the PUT response ────── */

  it('MM-134: optimistic toggle reconciles from the PUT response; a server clamp overrides the optimistic value', async () => {
    let resolvePut!: (value: unknown) => void;
    mockMmPutPassPrefs.mockReturnValue(
      new Promise((resolve) => {
        resolvePut = resolve;
      }),
    );
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-personalLearning');

    // personalLearning: ceiling true, user false -> click opts in.
    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-personalLearning'));
    // Optimistic state shows immediately while the PUT is in flight.
    expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute(
      'data-enabled',
      'true',
    );
    expect(screen.getByTestId('mm-config-pass-toggle-personalLearning')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // The server clamps personalLearning back OFF: the response IS truth.
    resolvePut({
      ceiling: passPrefsResponse().ceiling,
      user: {
        extraction: true,
        agentImprovement: false,
        personalLearning: false,
        linkJudge: false,
      },
      clamped: ['personalLearning'],
    });
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute(
        'data-enabled',
        'false',
      ),
    );
    expect(screen.getByTestId('mm-config-pass-toggle-personalLearning')).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  /* ── Case 3b: PUT failure reverts + exactly one error note ──────────── */

  it('MM-134: PUT failure reverts the optimistic toggle and renders exactly one error note (MM-134 error-<p> reconciliation)', async () => {
    mockMmPutPassPrefs.mockRejectedValue(new Error('boom'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-pass-personalLearning');

    await userEvent.click(screen.getByTestId('mm-config-pass-toggle-personalLearning'));
    const notes = await screen.findAllByTestId('mm-config-pass-error');
    // MM-134 reconciliation: the slot shows EXACTLY ONE error <p> as a
    // sibling of the card div (the parent-owned copy; the component's
    // 'sibling' branch stays dormant because renderError is not passed).
    expect(notes).toHaveLength(1);
    expect(notes[0]).toHaveTextContent('com_ui_mm_review_config_pass_save_failed');
    expect(notes[0].tagName).toBe('P');
    // The optimistic value reverted to the server truth.
    await waitFor(() =>
      expect(screen.getByTestId('mm-config-pass-personalLearning')).toHaveAttribute(
        'data-enabled',
        'false',
      ),
    );
  });

  /* ── Case 4: prefs-unavailable honesty ──────────────────────────────── */

  it('MM-134: prefs-unavailable renders the unavailable note on every pass card and no switch anywhere', async () => {
    mockMmPassPrefs.mockRejectedValue(new Error('boom'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    for (const slot of SLOTS) {
      const passKey = SLOT_PASS_KEY[slot];
      const li = screen.getByTestId(`mm-config-slot-${slot}`);
      expect(
        within(li).getByText('com_ui_mm_review_config_passes_unavailable'),
      ).toBeInTheDocument();
      expect(within(li).queryByTestId(`mm-config-pass-toggle-${passKey}`)).not.toBeInTheDocument();
    }
    // The standalone link-judge card is honest too, not just the slots.
    expect(screen.getByTestId('mm-config-pass-linkJudge')).toHaveTextContent(
      'com_ui_mm_review_config_passes_unavailable',
    );
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
  });

  /* ── Case 5a: no-op save suppression (MM-59) ────────────────────────── */

  it('MM-134: no-op save is suppressed: draft === effective text keeps Save disabled and posts nothing', async () => {
    mockMmPrompts.mockResolvedValue({ prompts: defaultPrompts(), overridable: true });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    const editor = screen.getByTestId('mm-config-effective-memory-extraction');
    expect(editor).toHaveValue('default text for memory-extraction');
    const saveBtn = within(screen.getByTestId('mm-config-slot-memory-extraction'))
      .getByText('com_ui_mm_review_config_save')
      .closest('button')!;
    // Untouched: draft seeded from the effective text -> no-op suppressed.
    expect(saveBtn).toBeDisabled();
    // Retyping the IDENTICAL text is still a no-op.
    await userEvent.clear(editor);
    await userEvent.type(editor, 'default text for memory-extraction');
    expect(saveBtn).toBeDisabled();
    expect(mockMmPromptSave).not.toHaveBeenCalled();
  });

  /* ── Case 5b: edited slot keeps its draft; untouched re-seeds ───────── */

  it('MM-134: refreshSlot keeps the edited slot draft and re-seeds untouched slots from the new effective text', async () => {
    mockMmPrompts
      .mockResolvedValueOnce({ prompts: defaultPrompts(), overridable: true })
      .mockResolvedValue({
        prompts: [
          {
            slot: 'memory-extraction',
            text: 'server-normalised A',
            source: 'revision',
            createdBy: 'user',
          },
          { slot: 'agent-improvement', text: 'new B', source: 'default' },
          { slot: 'personal-learning', text: 'new C', source: 'default' },
        ],
        overridable: true,
      });
    mockMmPromptSave.mockResolvedValue({
      revision: {
        seq: 1,
        text: 'user A',
        validFrom: '2026-01-02T00:00:00.000Z',
        createdBy: 'user',
      },
    });
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    // Edit ONLY memory-extraction; leave the other slots untouched.
    const editor = screen.getByTestId('mm-config-effective-memory-extraction');
    await userEvent.clear(editor);
    await userEvent.type(editor, 'user A');
    const saveBtn = within(screen.getByTestId('mm-config-slot-memory-extraction'))
      .getByText('com_ui_mm_review_config_save')
      .closest('button')!;
    await userEvent.click(saveBtn);

    await waitFor(() =>
      expect(mockMmPromptSave).toHaveBeenCalledWith('memory-extraction', 'user A'),
    );
    // The save triggered the slot refresh (initial load + post-save).
    await waitFor(() => expect(mockMmPrompts).toHaveBeenCalledTimes(2));
    // The EDITED slot keeps its own draft even though the refreshed
    // effective text differs (server-normalised): the draft wins.
    expect(screen.getByTestId('mm-config-effective-memory-extraction')).toHaveValue('user A');
    // UNTOUCHED slots re-seed from the refreshed effective text (MM-59).
    expect(screen.getByTestId('mm-config-effective-agent-improvement')).toHaveValue('new B');
    expect(screen.getByTestId('mm-config-effective-personal-learning')).toHaveValue('new C');
  });

  /* ── Case 6: honesty rule (MM-58) ───────────────────────────────────── */

  it('MM-134: revision slot with a failed history fetch shows default-unavailable, never the effective text as default', async () => {
    mockMmPrompts.mockResolvedValue({
      prompts: [
        { slot: 'memory-extraction', text: 'revised text', source: 'revision', createdBy: 'user' },
        { slot: 'agent-improvement', text: 'd', source: 'default' },
        { slot: 'personal-learning', text: 'd', source: 'default' },
      ],
      overridable: true,
    });
    mockMmPromptHistory.mockRejectedValue(new Error('boom'));
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');

    // The prefetch failed: the default block degrades to the explicit
    // unavailable note; nothing is fabricated.
    const unavailable = await screen.findByTestId(
      'mm-config-default-unavailable-memory-extraction',
    );
    expect(unavailable).toHaveTextContent('com_ui_mm_review_config_default_unavailable');
    // The effective text is never dressed up as the default.
    expect(screen.queryByTestId('mm-config-default-memory-extraction')).not.toBeInTheDocument();
    // The override badge still marks the slot as revision-sourced.
    expect(screen.getByTestId('mm-config-override-badge-memory-extraction')).toBeInTheDocument();
  });

  /* ── Case 7: preserved testids on the composed slot <li> ────────────── */

  it('MM-134: the composed slot <li> carries the full preserved testid set', async () => {
    render(<ConfigRegion />);
    await screen.findByTestId('mm-config-region');
    await screen.findByTestId('mm-config-pass-extraction');

    for (const slot of SLOTS) {
      const passKey = SLOT_PASS_KEY[slot];
      const li = screen.getByTestId(`mm-config-slot-${slot}`);
      // Pass card + toggle inside the slot.
      expect(within(li).getByTestId(`mm-config-pass-${passKey}`)).toBeInTheDocument();
      expect(within(li).getByTestId(`mm-config-pass-toggle-${passKey}`)).toBeInTheDocument();
      // Effective block, default block, history toggle inside the slot.
      expect(within(li).getByTestId(`mm-config-effective-${slot}`)).toBeInTheDocument();
      expect(within(li).getByTestId(`mm-config-default-${slot}`)).toBeInTheDocument();
      expect(within(li).getByTestId(`mm-config-history-toggle-${slot}`)).toBeInTheDocument();
    }
    // Standalone link-judge card testids survive the extraction.
    expect(screen.getByTestId('mm-config-pass-linkJudge')).toBeInTheDocument();
    expect(screen.getByTestId('mm-config-pass-toggle-linkJudge')).toBeInTheDocument();

    // History state testids still render on expand (empty trail).
    await userEvent.click(screen.getByTestId('mm-config-history-toggle-memory-extraction'));
    expect(
      await screen.findByTestId('mm-config-history-empty-memory-extraction'),
    ).toBeInTheDocument();
  });
});
