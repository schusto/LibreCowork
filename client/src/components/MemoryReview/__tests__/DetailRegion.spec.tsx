import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { mmPage, mmAssumptions, mmResolve } from '../api';
import DetailRegion from '../DetailRegion';

jest.mock('../api', () => ({
  mmPage: jest.fn(),
  mmAssumptions: jest.fn(),
  mmResolve: jest.fn(),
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
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const mockMmPage = mmPage as jest.Mock;
const mockMmAssumptions = mmAssumptions as jest.Mock;
const mockMmResolve = mmResolve as jest.Mock;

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
    expect(apply).toBeDisabled();

    await userEvent.type(
      screen.getByPlaceholderText('com_ui_mm_review_assumption_correct_placeholder'),
      'new wording',
    );
    expect(apply).not.toBeDisabled();
    await userEvent.click(apply);
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'a1',
          decision: 'correct',
          new_text: 'new wording',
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

  /** Refile is live (MM-42 / BE-4): submit needs a subject, then resolves. */
  it('submits refile with the selected subject through mmResolve', async () => {
    mockMmResolve.mockResolvedValue({ outcome: {}, persisted: true });
    render(<DetailRegion page={page} onClose={jest.fn()} onResolved={jest.fn()} />);
    await screen.findByTestId('mm-assumption-card-a1');

    await userEvent.click(screen.getByTestId('mm-refile-a1'));
    expect(screen.getByTestId('mm-refile-panel-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-refile-unavailable')).not.toBeInTheDocument();
    // No subject selected yet: the submit stays disabled.
    expect(screen.getByTestId('mm-refile-submit-a1')).toBeDisabled();

    // The subject select offers the assumption subject plus the page subject.
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    const options = Array.from(select.options).map((o) => o.value);
    expect(options).toContain('Alpha');
    await userEvent.selectOptions(select, 'Alpha');
    const submit = screen.getByTestId('mm-refile-submit-a1');
    expect(submit).not.toBeDisabled();
    await userEvent.click(submit);
    await waitFor(() =>
      expect(mockMmResolve).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'a1', decision: 'refile', title: 'Alpha' }),
      ),
    );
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
