import React from 'react';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  mmPage,
  mmAssumptions,
  mmResolve,
  mmPages,
  mmPageRelated,
  mmPageAliases,
  mmAliasRevoke,
} from '../api';
import DetailRegion from '../DetailRegion';

jest.mock('../api', () => ({
  mmPage: jest.fn(),
  mmAssumptions: jest.fn(),
  mmResolve: jest.fn(),
  mmPages: jest.fn(),
  mmPageRelated: jest.fn(),
  mmPageAliases: jest.fn(),
  mmAliasRevoke: jest.fn(),
}));
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  Button: ({
    children,
    onClick,
    disabled,
    'aria-label': ariaLabel,
    'data-testid': testId,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    'aria-label'?: string;
    'data-testid'?: string;
  }) => (
    <button
      type="button"
      aria-label={ariaLabel}
      disabled={disabled}
      data-testid={testId}
      onClick={onClick}
    >
      {children}
    </button>
  ),
  useToastContext: () => ({ showToast: jest.fn() }),
  // MM-116: TooltipAnchor renders its children inside a tooltip trigger.
  // The test mock just renders the render prop's output directly.
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => <>{render}</>,
}));
// MM-50: localize renders the key with {{count}}/{{convs}} placeholders
// filled, so tests can assert on interpolated values (recurrence indicator).
// The interpolation is plain string replacement on the key itself; the mock
// factory is self-contained (hoisted above the imports by babel-plugin-jest).
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, unknown>) => {
    let out = key;
    for (const [k, v] of Object.entries(options ?? {})) {
      out = out.split('{' + '{' + k + '}' + '}').join(String(v));
    }
    return out;
  },
}));

const mockMmPage = mmPage as jest.Mock;
const mockMmAssumptions = mmAssumptions as jest.Mock;
const mockMmResolve = mmResolve as jest.Mock;
const mockMmPages = mmPages as jest.Mock;
const mockMmPageRelated = mmPageRelated as jest.Mock;
const mockMmPageAliases = mmPageAliases as jest.Mock;
const mockMmAliasRevoke = mmAliasRevoke as jest.Mock;

const page = { slug: 'alpha', subject: 'Alpha page', lifecycle: 'assumption' };
const assumption = {
  id: 'a1',
  ids: ['row-1'],
  slug: 'alpha',
  text: 'Alpha is a hypothesis.',
  lifecycle: 'assumption',
  subject: 'Alpha',
  scope: 'project',
  date: '2026-01-01',
  seen_in: ['conv-1', 'conv-2'],
  ready_to_promote: true,
};
const rows = [
  {
    id: 'row-1',
    lesson: 'Alpha lesson',
    lifecycle: 'confirmed',
    quote: 'verbatim source quote',
    valid_from: '2026-01-01',
    invalid_at: '2026-06-01',
  },
  { id: 'row-2', lesson: 'Old shadow', lifecycle: 'superseded' },
];

describe('DetailRegion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMmPage.mockResolvedValue({ page, rows });
    mockMmAssumptions.mockResolvedValue({ assumptions: [assumption], total: 1 });
    mockMmPages.mockResolvedValue({ pages: [], total: 0 });
    mockMmPageRelated.mockResolvedValue({ slug: 'alpha', see_also: [] });
    // MM-67: default = not an alias (the Alias section stays hidden unless a
    // test opts in); revoke never fires by accident.
    mockMmPageAliases.mockResolvedValue({
      slug: 'alpha',
      canonical: 'alpha',
      isAlias: false,
      rows: [],
    });
    mockMmAliasRevoke.mockResolvedValue({
      slug: 'alpha',
      revoked: true,
      row: { kind: 'alias_revoke', date: '2026-12-15', old: 'alpha', new: 'beta' },
    });
  });

  it('renders the assumption card with quote and bi-temporal fields', async () => {
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    expect(await screen.findByTestId('mm-assumption-card-a1')).toBeInTheDocument();
    expect(screen.getByText('Alpha is a hypothesis.')).toBeInTheDocument();
    expect(screen.getByTestId('mm-source-quote')).toHaveTextContent('verbatim source quote');
    expect(screen.queryByTestId('mm-quote-missing')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_detail_valid_from')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_detail_invalid_at')).toBeInTheDocument();
  });

  it('shows the quote-missing note when no ledger row carries a quote', async () => {
    mockMmPage.mockResolvedValue({
      page,
      rows: [{ id: 'other', lesson: 'x', lifecycle: 'confirmed' }],
    });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');
    expect(screen.getByTestId('mm-quote-missing')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-source-quote')).not.toBeInTheDocument();
  });

  it('shows the empty message when the page has no assumptions', async () => {
    mockMmAssumptions.mockResolvedValue({ assumptions: [], total: 0 });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    expect(await screen.findByTestId('mm-detail-empty')).toBeInTheDocument();
  });

  it('shows an error state with Retry when the fetch fails', async () => {
    mockMmPage.mockRejectedValue(new Error('boom'));
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    expect(await screen.findByTestId('mm-detail-error')).toBeInTheDocument();
    await userEvent.click(screen.getByText('com_ui_mm_review_retry'));
    await waitFor(() => expect(mockMmPage).toHaveBeenCalledTimes(2));
  });

  /** Reject must show the tombstone-consequence step BEFORE calling resolve. */
  it('requires confirmation before rejecting', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-reject-a1'));
    expect(screen.getByTestId('mm-reject-confirm-a1')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_detail_reject_confirm')).toBeInTheDocument();
    expect(mockMmResolve).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('mm-reject-final-a1'));
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'a1', decision: 'reject' }),
      ),
    );
  });

  /** Correct requires non-empty text and passes new_text (+ quote when present). */
  it('requires non-empty text before applying a correction', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-correct-a1'));
    const apply = screen.getByTestId('mm-correct-apply-a1');
    // MM-52: the editor opens PRE-FILLED with the current statement (the
    // stored attested wording outranks the algorithmic phrasing), so the
    // apply button is enabled immediately and the honest pre-fill note is
    // shown. Typing appends to the seeded wording.
    const editor = screen.getByPlaceholderText(
      'com_ui_mm_review_assumption_correct_placeholder',
    ) as HTMLTextAreaElement;
    expect(editor.value).toBe('Alpha is a hypothesis.');
    expect(screen.getByTestId('mm-correct-prefill-note-a1')).toBeInTheDocument();
    expect(apply).not.toBeDisabled();

    await userEvent.type(editor, ' new wording');
    expect(editor.value).toBe('Alpha is a hypothesis. new wording');
    await userEvent.click(apply);
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'a1',
          decision: 'correct',
          new_text: 'Alpha is a hypothesis. new wording',
          quote: 'verbatim source quote',
        }),
      ),
    );
  });

  /** Confirm passes the visible quote so the confirmation is attested. */
  it('passes the quote on confirm when the ledger row carries one', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    render(<DetailRegion page={page} onClose={jest.fn()} onResolved={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-confirm-a1'));
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'a1', decision: 'confirm', quote: 'verbatim source quote' }),
      ),
    );
  });

  /** Refile is live (MM-42 / BE-4): submit needs a subject, then resolves.
   *  MM-52 (UI-7): the MM-50 datalist was replaced by a custom suggestion
   *  dropdown that is visible the moment the panel opens (no typing). The
   *  input value is still what submits; free text stays the backup path. */
  /** MM-119 IMPROVE (Erik 2026-12-17): the refile text field performs a
   *  SEARCH over live page subjects; the first item is ALWAYS a bold
   *  "Create new page <typed>". The automatic suggestions stay on open. */
  it('typing in the refile field searches, with a bold Create new page first', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    mockMmPages.mockResolvedValue({
      pages: [
        { slug: 'beta', subject: 'Beta page' },
        { slug: 'gamma', subject: 'Gamma notes' },
      ],
      total: 2,
    });
    render(<DetailRegion page={page} onClose={jest.fn()} onResolved={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-refile-a1'));
    const subjectInput = screen.getByPlaceholderText(
      'com_ui_mm_review_detail_refile_subject_placeholder',
    ) as HTMLInputElement;

    // Type a term that overlaps an existing subject: the list switches to
    // SEARCH results, and the FIRST item is the bold create-new entry.
    await userEvent.type(subjectInput, 'gamma');
    expect(screen.getByTestId('mm-refile-suggestions-a1')).toBeInTheDocument();
    const first = screen.getByTestId('mm-refile-suggestion-a1-0');
    expect(first).toHaveTextContent('com_ui_mm_review_detail_refile_create_new');
    // The create-new item is bold.
    const boldSpan = first.querySelector('span');
    expect(boldSpan?.className).toContain('font-bold');
    // A matching existing subject appears below it.
    const second = screen.getByTestId('mm-refile-suggestion-a1-1');
    expect(second).toHaveTextContent('Gamma notes');

    // Selecting the create-new item files to a new page with that title.
    await userEvent.click(first);
    expect(subjectInput.value).toBe('gamma');
    expect(screen.getByTestId('mm-refile-submit-a1')).not.toBeDisabled();
  });

  /** MM-119 batch-1 review fix (Erik 2026-12-18): the typed search does
   *  PREFIX token matching, not whole-word equality. 'syst' must surface a
   *  page whose subject contains 'system'; a 2-char prefix must NOT match
   *  (the min-token-length rule keeps short fragments out). */
  it('refile search matches partial prefixes (syst -> system), 2-char prefix does not', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    mockMmPages.mockResolvedValue({
      pages: [
        { slug: 'syslog', subject: 'System Events correlation' },
        { slug: 'unrelated', subject: 'Beta page' },
      ],
      total: 2,
    });
    render(<DetailRegion page={page} onClose={jest.fn()} onResolved={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-refile-a1'));
    const subjectInput = screen.getByPlaceholderText(
      'com_ui_mm_review_detail_refile_subject_placeholder',
    ) as HTMLInputElement;

    // 'syst' is a prefix of 'system': the page surfaces below the bold
    // create-new item (whole-word equality would return only create-new).
    await userEvent.type(subjectInput, 'syst');
    expect(screen.getByTestId('mm-refile-suggestions-a1')).toBeInTheDocument();
    expect(screen.getByTestId('mm-refile-suggestion-a1-0')).toHaveTextContent(
      'com_ui_mm_review_detail_refile_create_new',
    );
    expect(screen.getByTestId('mm-refile-suggestion-a1-1')).toHaveTextContent(
      'System Events correlation',
    );

    // Negative case: a 2-char prefix ('sy') is below the min token length
    // and matches nothing; only the bold create-new item remains. 'sys'
    // (3 chars, a prefix of 'system') still matches on the way down.
    await userEvent.type(subjectInput, String.fromCharCode(8)); // backspace -> 'sys'
    expect(screen.getByTestId('mm-refile-suggestion-a1-1')).toHaveTextContent(
      'System Events correlation',
    );
    fireEvent.change(subjectInput, { target: { value: 'sy' } }); // -> 'sy'
    expect(
      screen.queryByTestId('mm-refile-suggestion-a1-1'),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('mm-refile-suggestion-a1-0')).toHaveTextContent(
      'com_ui_mm_review_detail_refile_create_new',
    );
  });

  it('shows ranked suggestions on open and submits the picked subject', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    mockMmPages.mockResolvedValue({
      pages: [{ slug: 'beta', subject: 'Beta page' }],
      total: 1,
    });
    render(<DetailRegion page={page} onClose={jest.fn()} onResolved={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-refile-a1'));
    expect(screen.getByTestId('mm-refile-panel-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-refile-unavailable')).not.toBeInTheDocument();
    // No subject entered yet: the submit stays disabled.
    expect(screen.getByTestId('mm-refile-submit-a1')).toBeDisabled();

    // MM-52: the suggestion list is present WITHOUT any typing. The seed is
    // the statement + subject, so 'Alpha' (token overlap) ranks first and
    // the current page subject 'Alpha page' is kept and marked current.
    expect(screen.getByTestId('mm-refile-suggestions-a1')).toBeInTheDocument();
    expect(screen.getByTestId('mm-refile-suggestion-a1-0')).toHaveTextContent('Alpha');
    const currentRow = screen.getByTestId('mm-refile-suggestion-a1-1');
    expect(currentRow).toHaveTextContent('Alpha page');
    expect(currentRow).toHaveTextContent('com_ui_mm_review_detail_refile_suggestion_current');

    // Clicking a suggestion fills the input; the input value is what submits.
    await userEvent.click(screen.getByTestId('mm-refile-suggestion-a1-0'));
    const subjectInput = screen.getByPlaceholderText(
      'com_ui_mm_review_detail_refile_subject_placeholder',
    ) as HTMLInputElement;
    expect(subjectInput.value).toBe('Alpha');
    expect(screen.getByTestId('mm-refile-submit-a1')).not.toBeDisabled();
    await userEvent.click(screen.getByTestId('mm-refile-submit-a1'));
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'a1', decision: 'refile', title: 'Alpha' }),
      ),
    );
  });

  /** MM-52: keyboard navigation of the suggestion list: ArrowDown moves the
   *  highlight, Enter selects, Escape closes only the list (panel stays). */
  it('navigates refile suggestions with the keyboard', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    mockMmPages.mockResolvedValue({
      pages: [{ slug: 'beta', subject: 'Beta page' }],
      total: 1,
    });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-refile-a1'));
    const subjectInput = screen.getByPlaceholderText(
      'com_ui_mm_review_detail_refile_subject_placeholder',
    );

    // First suggestion is highlighted on open; ArrowDown moves to the second.
    await userEvent.type(subjectInput, '{ArrowDown}');
    expect(subjectInput).toHaveAttribute('aria-activedescendant', 'mm-refile-suggestion-a1-1');

    // Enter selects the highlighted suggestion into the input.
    await userEvent.type(subjectInput, '{Enter}');
    expect((subjectInput as HTMLInputElement).value).toBe('Alpha page');
    expect(screen.queryByTestId('mm-refile-suggestions-a1')).not.toBeInTheDocument();

    // Reopen via focus; Escape closes the list but NOT the panel.
    // (fireEvent.focus: the list opens synchronously on the focus event.)
    fireEvent.focus(subjectInput);
    expect(screen.getByTestId('mm-refile-suggestions-a1')).toBeInTheDocument();
    await userEvent.type(subjectInput, '{Escape}');
    expect(screen.queryByTestId('mm-refile-suggestions-a1')).not.toBeInTheDocument();
    expect(screen.getByTestId('mm-refile-panel-a1')).toBeInTheDocument();
  });

  /** MM-50: a typed free-text subject submits as the title. */
  it('accepts a free-text refile subject and submits it as title', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-refile-a1'));
    await userEvent.type(
      screen.getByPlaceholderText('com_ui_mm_review_detail_refile_subject_placeholder'),
      'Brand new subject',
    );
    await userEvent.click(screen.getByTestId('mm-refile-submit-a1'));
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'a1', decision: 'refile', title: 'Brand new subject' }),
      ),
    );
  });

  /** MM-50: the honest relabel note is part of the refile panel. */
  it('shows the honest relabel note in the refile panel', async () => {
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-refile-a1'));
    expect(screen.getByTestId('mm-refile-relabel-note-a1')).toHaveTextContent(
      'com_ui_mm_review_detail_refile_relabel_note',
    );
  });

  /** MM-50: a statement group with more than one row shows the recurrence
   *  indicator; a single-row entry does not. The indicator element and its
   *  presence/absence are asserted here; the interpolated text itself is
   *  covered by the com_ui_mm_review_detail_recurrence_one/_other keys
   *  (the suite's localize mock renders keys verbatim). */
  it('renders the recurrence indicator for group entries only', async () => {
    mockMmAssumptions.mockResolvedValue({
      assumptions: [
        { ...assumption, ids: ['row-1', 'row-9'], seen_in: ['conv-1', 'conv-2'] },
        {
          id: 'a2',
          ids: ['row-2'],
          slug: 'alpha',
          text: 'Single occurrence.',
          seen_in: ['conv-1'],
        },
      ],
      total: 2,
    });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    expect(screen.getByTestId('mm-recurrence-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-recurrence-a2')).not.toBeInTheDocument();
  });

  /** Superseded rows are hidden behind the labelled toggle. */
  it('hides superseded rows behind the toggle and reveals them on click', async () => {
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-row-row-1');
    expect(screen.queryByTestId('mm-row-row-2')).not.toBeInTheDocument();

    const toggle = screen.getByTestId('mm-superseded-toggle');
    await userEvent.click(toggle);
    expect(screen.getByTestId('mm-row-row-2')).toBeInTheDocument();
  });

  /* MM-54: per-row actions on every non-tombstone ledger row. */

  it('renders per-row actions on confirmed rows', async () => {
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-row-row-1');
    expect(screen.getByTestId('mm-row-reject-row-1')).toBeInTheDocument();
    expect(screen.getByTestId('mm-row-supersede-row-1')).toBeInTheDocument();
    expect(screen.getByTestId('mm-row-move-row-1')).toBeInTheDocument();
  });

  /** Reject on a row goes through the two-step confirm and resolves that
   *  row id only (not the assumption id). */
  it('reject on a row goes through the two-step confirm and resolves that row id only', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-row-row-1');

    await userEvent.click(screen.getByTestId('mm-row-reject-row-1'));
    expect(screen.getByTestId('mm-row-reject-confirm-row-1')).toBeInTheDocument();
    expect(mockMmResolve).not.toHaveBeenCalled();

    await userEvent.type(
      screen.getByPlaceholderText('com_ui_mm_review_detail_reject_reason_placeholder'),
      'wrong fact',
    );
    await userEvent.click(screen.getByTestId('mm-row-reject-final-row-1'));
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'row-1', decision: 'reject', reason: 'wrong fact' }),
      ),
    );
  });

  /** Supersede opens the editor pre-filled with the row lesson and submits
   *  decision=supersede (MM-130: recorded as supersede, never correct) with
   *  the new text plus the verbatim quote when the row carries one (the
   *  server attests it). */
  it('supersede opens the editor pre-filled and submits supersede with the quote', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-row-row-1');

    await userEvent.click(screen.getByTestId('mm-row-supersede-row-1'));
    expect(screen.getByTestId('mm-row-supersede-editor-row-1')).toBeInTheDocument();
    // The row's supersede textarea is the only one rendered (no assumption
    // editor is open), so getByPlaceholderText is unambiguous.
    const editor = screen.getByPlaceholderText(
      'com_ui_mm_review_assumption_correct_placeholder',
    ) as HTMLTextAreaElement;
    expect(editor.value).toBe('Alpha lesson');
    await userEvent.clear(editor);
    await userEvent.type(editor, 'New attested wording');
    await userEvent.click(screen.getByTestId('mm-row-supersede-apply-row-1'));
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'row-1',
          decision: 'supersede',
          new_text: 'New attested wording',
          quote: 'verbatim source quote',
        }),
      ),
    );
    // MM-130: supersede must never be recorded as a correction.
    expect(mockMmResolve).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: 'row-1', decision: 'correct' }),
    );
  });

  /** Move opens the panel with ranked suggestions visible on open (no
   *  typing) and submits decision=move with the picked page title. */
  it('move opens the panel with suggestions on open and submits move with the title', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    mockMmPages.mockResolvedValue({
      pages: [{ slug: 'beta', subject: 'Beta page' }],
      total: 1,
    });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-row-row-1');

    await userEvent.click(screen.getByTestId('mm-row-move-row-1'));
    expect(screen.getByTestId('mm-row-move-panel-row-1')).toBeInTheDocument();
    // Suggestions on open, before any typing (seed = row lesson + entity).
    expect(screen.getByTestId('mm-row-move-suggestions-row-1')).toBeInTheDocument();
    expect(screen.getByTestId('mm-row-move-submit-row-1')).toBeDisabled();

    await userEvent.click(screen.getByTestId('mm-row-move-suggestion-row-1-0'));
    expect(screen.getByTestId('mm-row-move-submit-row-1')).not.toBeDisabled();
    await userEvent.click(screen.getByTestId('mm-row-move-submit-row-1'));
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'row-1', decision: 'move', title: 'Alpha' }),
      ),
    );
  });

  /** Tombstoned rows are deletion markers: no action buttons at all. */
  it('tombstoned rows render no actions', async () => {
    mockMmPage.mockResolvedValue({
      page,
      rows: [{ id: 'row-t', lesson: 'Dead fact', lifecycle: 'tombstone' }],
    });
    render(<DetailRegion page={page} onClose={jest.fn()} />);
    await screen.findByTestId('mm-row-row-t');
    expect(screen.queryByTestId('mm-row-reject-row-t')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mm-row-supersede-row-t')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mm-row-move-row-t')).not.toBeInTheDocument();
  });

  /** MM-65 (scope D): the Related section renders only when see_also edges
   *  exist. Each row shows the target slug, the edge type label and the
   *  (truncated) why text; the slug navigates via onNavigateToSlug. */
  describe('related section (MM-65)', () => {
    it('renders see_also edges with type label and why text', async () => {
      mockMmPageRelated.mockResolvedValue({
        slug: 'alpha',
        see_also: [
          { type: 'cooccur', to: 'beta', why: 'shared conversations in the last 90 days' },
          { type: 'supersedes', to: 'gamma' },
        ],
      });
      const onNavigate = jest.fn();
      render(<DetailRegion page={page} onClose={jest.fn()} onNavigateToSlug={onNavigate} />);
      expect(await screen.findByTestId('mm-related-0')).toBeInTheDocument();
      expect(screen.getByTestId('mm-related-0')).toHaveTextContent('beta');
      expect(screen.getByTestId('mm-related-0')).toHaveTextContent(
        'com_ui_mm_review_detail_related_type_cooccur',
      );
      expect(screen.getByTestId('mm-related-why-0')).toHaveTextContent(
        'shared conversations in the last 90 days',
      );
      // second edge: no why on the wire -> no why paragraph rendered
      expect(screen.getByTestId('mm-related-1')).toHaveTextContent('gamma');
      expect(screen.getByTestId('mm-related-1')).toHaveTextContent(
        'com_ui_mm_review_detail_related_type_supersedes',
      );
      expect(screen.queryByTestId('mm-related-why-1')).not.toBeInTheDocument();
      expect(screen.getByTestId('mm-detail-region')).toHaveTextContent(
        'com_ui_mm_review_detail_related_title',
      );

      await userEvent.click(screen.getByText('beta'));
      expect(onNavigate).toHaveBeenCalledWith('beta');
    });

    it('renders nothing when see_also is empty', async () => {
      mockMmPageRelated.mockResolvedValue({ slug: 'alpha', see_also: [] });
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      await screen.findByTestId('mm-assumption-card-a1');
      expect(screen.queryByTestId('mm-related-0')).not.toBeInTheDocument();
      expect(screen.queryByText('com_ui_mm_review_detail_related_title')).not.toBeInTheDocument();
    });

    it('hides the section when the related fetch fails and never crashes', async () => {
      mockMmPageRelated.mockRejectedValue(new Error('not found'));
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      // the region itself stays ready (the related failure must not flip it)
      await screen.findByTestId('mm-assumption-card-a1');
      expect(screen.queryByTestId('mm-detail-error')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mm-related-0')).not.toBeInTheDocument();
    });

    it('renders related slugs as plain text when no navigation hook is given', async () => {
      mockMmPageRelated.mockResolvedValue({
        slug: 'alpha',
        see_also: [{ type: 'related', to: 'beta', why: 'same subject' }],
      });
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      expect(await screen.findByTestId('mm-related-0')).toBeInTheDocument();
      expect(screen.getByTestId('mm-related-0')).toHaveTextContent('beta');
      expect(screen.getByTestId('mm-related-0').querySelector('button')).not.toBeInTheDocument();
    });
  });

  /* MM-67 (scope 4): the Alias section. Shown only when the aliases
     endpoint says isAlias true; hidden on not-an-alias and on fetch error
     (same graceful pattern as the Related section); revoke is two-step and
     refetches the section after the POST. */
  describe('alias section (MM-67)', () => {
    const aliasPayload = {
      slug: 'alpha',
      canonical: 'beta',
      isAlias: true,
      aliasOf: 'beta',
      rows: [
        {
          kind: 'alias',
          date: '2026-11-02',
          old: 'alpha',
          new: 'beta',
          why: 'same person, merged cluster',
        },
      ],
    };

    it('renders the alias statement with the canonical slug, why and date', async () => {
      mockMmPageAliases.mockResolvedValue(aliasPayload);
      const onNavigate = jest.fn();
      render(<DetailRegion page={page} onClose={jest.fn()} onNavigateToSlug={onNavigate} />);
      expect(await screen.findByTestId('mm-alias-statement')).toHaveTextContent(
        'com_ui_mm_review_detail_alias_statement',
      );
      expect(screen.getByTestId('mm-detail-region')).toHaveTextContent(
        'com_ui_mm_review_detail_alias_title',
      );
      // the verdict row's why + date render when the ledger carries them.
      // (The suite's localize mock renders the KEY verbatim: {{why}} is NOT
      // interpolated, so the why text stays inside the key. The date is a
      // plain value and renders as-is.)
      expect(screen.getByTestId('mm-alias-why')).toHaveTextContent('2026-11-02');
      expect(screen.getByTestId('mm-alias-why')).toHaveTextContent(
        'com_ui_mm_review_detail_alias_why',
      );

      // canonical slug navigates via the MM-65 onNavigateToSlug pattern
      await userEvent.click(
        screen.getByRole('button', { name: 'com_ui_mm_review_detail_alias_open_aria' }),
      );
      expect(onNavigate).toHaveBeenCalledWith('beta');
    });

    it('renders the canonical slug as plain text without a navigation hook', async () => {
      mockMmPageAliases.mockResolvedValue(aliasPayload);
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      expect(await screen.findByTestId('mm-alias-statement')).toBeInTheDocument();
      // no button anywhere in the alias statement area carrying the slug
      expect(
        screen.queryByRole('button', { name: 'com_ui_mm_review_detail_alias_open_aria' }),
      ).not.toBeInTheDocument();
    });

    it('is hidden when the page is not an alias', async () => {
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      await screen.findByTestId('mm-assumption-card-a1');
      expect(screen.queryByTestId('mm-alias-statement')).not.toBeInTheDocument();
      expect(screen.queryByText('com_ui_mm_review_detail_alias_title')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mm-alias-revoke')).not.toBeInTheDocument();
    });

    it('hides the section when the aliases fetch fails and never crashes', async () => {
      mockMmPageAliases.mockRejectedValue(new Error('not found'));
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      // the region itself stays ready (the aliases failure must not flip it)
      await screen.findByTestId('mm-assumption-card-a1');
      expect(screen.queryByTestId('mm-detail-error')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mm-alias-statement')).not.toBeInTheDocument();
    });

    /** Revoke is two-step (the reject confirm pattern): the POST fires only
     *  after the confirm click, then the aliases section is refetched. */
    it('revoke goes through the two-step confirm, POSTs and refetches', async () => {
      // Queue BEFORE render: call 1 = the initial per-slug load (still an
      // alias), call 2 = the post-revoke refetch (canonical === slug now, so
      // the section disappears once the refetch lands).
      mockMmPageAliases.mockResolvedValueOnce(aliasPayload).mockResolvedValueOnce({
        slug: 'alpha',
        canonical: 'alpha',
        isAlias: false,
        rows: [],
      });
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      await screen.findByTestId('mm-alias-statement');

      await userEvent.click(screen.getByTestId('mm-alias-revoke'));
      expect(screen.getByTestId('mm-alias-revoke-confirm')).toBeInTheDocument();
      expect(mockMmAliasRevoke).not.toHaveBeenCalled();

      await userEvent.click(screen.getByTestId('mm-alias-revoke-final'));
      await waitFor(() => expect(mockMmAliasRevoke).toHaveBeenCalledWith('alpha'));
      // refetch of the aliases section after the POST (first call = initial
      // load, second = post-revoke refetch)
      await waitFor(() => expect(mockMmPageAliases).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(screen.queryByTestId('mm-alias-statement')).not.toBeInTheDocument(),
      );
    });

    /** 409 / network error: inline error message, no crash, section stays. */
    it('shows an inline error when the revoke fails', async () => {
      mockMmPageAliases.mockResolvedValue(aliasPayload);
      mockMmAliasRevoke.mockRejectedValue(
        new Error('no live alias on this slug: nothing to revoke'),
      );
      render(<DetailRegion page={page} onClose={jest.fn()} />);
      await screen.findByTestId('mm-alias-statement');

      await userEvent.click(screen.getByTestId('mm-alias-revoke'));
      await userEvent.click(screen.getByTestId('mm-alias-revoke-final'));
      // (The localize mock renders the key verbatim, so the rejection message
      // stays inside the {{error}} slot of the key; the element's presence
      // with the key proves the inline error rendered. In production the
      // server message lands in {{error}}.)
      expect(await screen.findByTestId('mm-alias-revoke-error')).toBeInTheDocument();
      expect(screen.getByTestId('mm-alias-revoke-error')).toHaveTextContent(
        'com_ui_mm_review_detail_alias_revoke_failed',
      );
      // no crash: the region and the alias section stay rendered
      expect(screen.getByTestId('mm-detail-region')).toBeInTheDocument();
      expect(screen.getByTestId('mm-alias-statement')).toBeInTheDocument();
    });
  });

  it('calls onClose from the Close button and nothing when page is null', async () => {
    const onClose = jest.fn();
    const { rerender } = render(<DetailRegion page={page} onClose={onClose} />);
    await screen.findByTestId('mm-detail-region');
    await userEvent.click(screen.getByLabelText('com_ui_mm_review_detail_close'));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(<DetailRegion page={null} onClose={onClose} />);
    expect(screen.queryByTestId('mm-detail-region')).not.toBeInTheDocument();
  });
});
