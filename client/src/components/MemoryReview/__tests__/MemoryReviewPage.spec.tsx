import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import MemoryReviewPage from '../MemoryReviewPage';
import { mmState } from '../api';

jest.mock('../api', () => ({
  mmState: jest.fn(),
}));
jest.mock('../MMReviewPanel', () => ({
  __esModule: true,
  default: () => <div data-testid="mm-review-panel" />,
}));
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  Button: ({
    children,
    onClick,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useDocumentTitle: () => {},
}));

const mockMmState = mmState as jest.Mock;

describe('MemoryReviewPage shell', () => {
  beforeEach(() => jest.clearAllMocks());

  it('renders the three regions with the moved panel in the center', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    expect(await screen.findByTestId('memory-review-page')).toBeInTheDocument();
    expect(screen.getByTestId('mm-review-panel')).toBeInTheDocument();
    /** Left: prompts/config placeholder, right: detail/lifecycle placeholder. */
    expect(screen.getByText('com_ui_mm_review_prompts_title')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_prompts_body')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_detail_title')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_detail_body')).toBeInTheDocument();
  });

  it('shows the loader while the state probe is in flight', () => {
    mockMmState.mockReturnValue(new Promise(() => {}));
    render(<MemoryReviewPage />);
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
  });

  /** The module 404s its endpoints when MM is disabled server-side; the page
   *  must read that as "disabled", never as a crash. */
  it('shows the disabled state when the state endpoint errors (module 404)', async () => {
    mockMmState.mockRejectedValue(
      Object.assign(new Error('Not Found'), { response: { status: 404 } }),
    );
    render(<MemoryReviewPage />);

    expect(await screen.findByText('com_ui_mm_review_disabled_title')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_disabled_body')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-review-panel')).not.toBeInTheDocument();
  });

  it('re-probes when Retry is pressed from the disabled state', async () => {
    mockMmState
      .mockRejectedValueOnce(
        Object.assign(new Error('Not Found'), { response: { status: 404 } }),
      )
      .mockResolvedValueOnce({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    await screen.findByText('com_ui_mm_review_disabled_title');
    await userEvent.click(screen.getByText('com_ui_mm_review_retry'));

    expect(await screen.findByTestId('memory-review-page')).toBeInTheDocument();
    expect(mockMmState).toHaveBeenCalledTimes(2);
  });
});
