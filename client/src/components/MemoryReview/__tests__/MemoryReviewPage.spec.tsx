import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import MemoryReviewPage from '../MemoryReviewPage';
import DetailRegionPlaceholder from '../DetailRegionPlaceholder';
import { mmState, MMPage } from '../api';

jest.mock('../api', () => ({
  mmState: jest.fn(),
}));
/** The panel is mocked to a button that emits a row selection, proving the
 *  onSelectRow contract between panel and page without loading the real one. */
jest.mock('../MMReviewPanel', () => ({
  __esModule: true,
  default: ({
    onSelectRow,
  }: {
    onSelectRow?: (page: import('../api').MMPage) => void;
  }) => (
    <div data-testid="mm-review-panel">
      <button
        type="button"
        onClick={() =>
          onSelectRow?.({ slug: 'alpha', subject: 'Alpha page', lifecycle: 'confirmed' })
        }
      >
        select-alpha
      </button>
    </div>
  ),
}));
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  Button: ({
    children,
    onClick,
    'aria-label': ariaLabel,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    'aria-label'?: string;
  }) => (
    <button type="button" aria-label={ariaLabel} onClick={onClick}>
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
    /** Before any selection the right region shows the plain placeholder. */
    expect(screen.queryByTestId('mm-detail-placeholder')).not.toBeInTheDocument();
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

  /** UI-2 selection contract: a row click in the center panel swaps the
   *  right-region placeholder for the detail placeholder with the page data. */
  it('renders the detail placeholder with the selected page on row selection', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    await screen.findByTestId('memory-review-page');
    await userEvent.click(screen.getByText('select-alpha'));

    expect(screen.getByTestId('mm-detail-placeholder')).toBeInTheDocument();
    expect(screen.getByText('Alpha page')).toBeInTheDocument();
    expect(screen.getByText('alpha')).toBeInTheDocument();
  });

  it('clears the selection when the detail placeholder Close is pressed', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    await screen.findByTestId('memory-review-page');
    await userEvent.click(screen.getByText('select-alpha'));
    expect(screen.getByTestId('mm-detail-placeholder')).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText('com_ui_mm_review_detail_close'));

    expect(screen.queryByTestId('mm-detail-placeholder')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_detail_title')).toBeInTheDocument();
  });
});

describe('DetailRegionPlaceholder', () => {
  const page: MMPage = {
    slug: 'beta',
    subject: 'Beta page',
    lifecycle: 'assumption',
  };

  it('shows slug, subject and calls onClose', async () => {
    const onClose = jest.fn();
    render(<DetailRegionPlaceholder page={page} onClose={onClose} />);

    expect(screen.getByTestId('mm-detail-placeholder')).toBeInTheDocument();
    expect(screen.getByText('Beta page')).toBeInTheDocument();
    expect(screen.getByText('beta')).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText('com_ui_mm_review_detail_close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
