import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import AssumptionsQueue from '../AssumptionsQueue';
import { mmAssumptions, mmResolve } from '../api';

jest.mock('../api', () => ({
  mmAssumptions: jest.fn(),
  mmResolve: jest.fn(),
}));
jest.mock('@librechat/client', () => ({
  TooltipAnchor: ({ description, render }: { description: string; render: React.ReactNode }) => (
    <span title={description}>{render}</span>
  ),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, unknown>) => {
    let out = key;
    for (const [k, v] of Object.entries(options ?? {})) {
      out = out.split('{' + '{' + k + '}' + '}').join(String(v));
    }
    return out;
  },
}));

const mockMmAssumptions = mmAssumptions as jest.Mock;
const mockMmResolve = mmResolve as jest.Mock;

const assumption = {
  id: 'a1',
  ids: ['row-1'],
  slug: 'alpha',
  text: 'Alpha is a hypothesis.',
  lifecycle: 'assumption',
  subject: 'Alpha',
  sources: 2,
  ready_to_promote: true,
};

describe('AssumptionsQueue (MM-52 / UI-7: read-only triage)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMmAssumptions.mockResolvedValue({ assumptions: [assumption], total: 1 });
  });

  /** The decision actions moved to DetailRegion; the queue must render none. */
  it('renders no decision action buttons', async () => {
    render(<AssumptionsQueue />);
    await screen.findByTestId('mm-queue-item-a1');
    expect(screen.getByText('Alpha is a hypothesis.')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_mm_review_assumption_confirm')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_mm_review_assumption_reject')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_mm_review_assumption_correct')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    // Read-only: the queue never resolves anything itself.
    expect(mockMmResolve).not.toHaveBeenCalled();
  });

  /** Triage affordance: clicking the card opens the page in the right region. */
  it('calls onSelectPage when the card is clicked', async () => {
    const onSelectPage = jest.fn();
    render(<AssumptionsQueue onSelectPage={onSelectPage} />);
    await screen.findByTestId('mm-queue-open-a1');
    await userEvent.click(screen.getByTestId('mm-queue-open-a1'));
    expect(onSelectPage).toHaveBeenCalledWith({ slug: 'alpha', subject: 'Alpha' });
  });

  /** Without a selection handler the card is plain text, never a dead button. */
  it('renders the card as plain text when no onSelectPage is provided', async () => {
    render(<AssumptionsQueue />);
    await screen.findByTestId('mm-queue-item-a1');
    expect(screen.queryByTestId('mm-queue-open-a1')).not.toBeInTheDocument();
  });

  /** The triage data (count + provenance indicators) still renders. */
  it('reports the queue count and keeps the provenance indicators', async () => {
    const onCount = jest.fn();
    render(<AssumptionsQueue onCount={onCount} />);
    await screen.findByTestId('mm-queue-item-a1');
    // MM-116: onCount now reports (count, total): one item, total 1.
    expect(onCount).toHaveBeenCalledWith(1, 1);
    expect(screen.getByText('com_ui_mm_review_assumption_sources')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_assumption_two_source_ready')).toBeInTheDocument();
  });
});
