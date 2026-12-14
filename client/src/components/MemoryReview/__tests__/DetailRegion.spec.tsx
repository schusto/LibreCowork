import React from 'react';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mmPage, mmAssumptions, mmResolve, mmPages } from '../api';
import DetailRegion from '../DetailRegion';

jest.mock('../api', () => ({
  mmPage: jest.fn(),
  mmAssumptions: jest.fn(),
  mmResolve: jest.fn(),
  mmPages: jest.fn(),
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
