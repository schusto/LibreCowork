/* eslint-disable i18next/no-literal-string -- Test harness controls are not product UI. */
import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import MemoryReviewPage from '../MemoryReviewPage';
import { mmState, MMPage } from '../api';

jest.mock('../api', () => ({
  mmState: jest.fn(),
  mmPage: jest.fn(),
  mmAssumptions: jest.fn(),
  mmResolve: jest.fn(),
  mmPageRelated: jest.fn(),
}));
/** The panel is mocked to a button that emits a row selection, proving the
 *  onSelectRow contract between panel and page without loading the real one.
 *  refreshKey is echoed so the page->panel refresh wiring stays observable. */
jest.mock('../MMReviewPanel', () => ({
  __esModule: true,
  default: ({
    onSelectRow,
    refreshKey,
  }: {
    onSelectRow?: (page: import('../api').MMPage) => void;
    refreshKey?: number;
  }) => (
    <div data-testid="mm-review-panel" data-refresh-key={String(refreshKey ?? '')}>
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
/** DetailRegion is mocked to a minimal stand-in exposing Close and a resolve
 *  trigger, so the page-level selection + refreshKey contract is tested
 *  without loading the real detail component (covered by DetailRegion.spec). */
jest.mock('../DetailRegion', () => ({
  __esModule: true,
  default: ({
    page,
    onClose,
    onResolved,
  }: {
    page: import('../api').MMPage | null;
    onClose: () => void;
    onResolved?: () => void;
  }) =>
    page ? (
      <div data-testid="mm-detail-region">
        <span>{page.subject}</span>
        <button type="button" aria-label="com_ui_mm_review_detail_close" onClick={onClose}>
          close
        </button>
        <button type="button" onClick={() => onResolved?.()}>
          resolved
        </button>
      </div>
    ) : null,
}));
/** ConfigRegion is mocked to a minimal stand-in exposing its region testid,
 *  Since MM-59 the config region lives in the left sidebar panel (MMSidePanel),
 *  NOT in the routed page; the page spec asserts its absence here. */
jest.mock('../ConfigRegion', () => ({
  __esModule: true,
  default: () => <div data-testid="mm-config-region" />,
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

  it('renders the two regions: review panel center, detail placeholder right', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    expect(await screen.findByTestId('memory-review-page')).toBeInTheDocument();
    expect(screen.getByTestId('mm-review-panel')).toBeInTheDocument();
    /** Right: the detail/lifecycle placeholder still renders. */
    expect(screen.getByText('com_ui_mm_review_detail_title')).toBeInTheDocument();
    /** MM-59: the config region moved to the left sidebar panel; it must NOT
     *  render inside the routed page anymore. */
    expect(screen.queryByTestId('mm-config-region')).not.toBeInTheDocument();
    /** Before any selection the right region shows the plain placeholder. */
    expect(screen.queryByTestId('mm-detail-region')).not.toBeInTheDocument();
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
      .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }))
      .mockResolvedValueOnce({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    await screen.findByText('com_ui_mm_review_disabled_title');
    await userEvent.click(screen.getByText('com_ui_mm_review_retry'));

    expect(await screen.findByTestId('memory-review-page')).toBeInTheDocument();
    expect(mockMmState).toHaveBeenCalledTimes(2);
  });

  /** UI-3 selection contract: a row click in the center panel mounts the real
   *  DetailRegion in the right region with the selected page. */
  it('renders DetailRegion with the selected page on row selection', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    await screen.findByTestId('memory-review-page');
    await userEvent.click(screen.getByText('select-alpha'));

    expect(screen.getByTestId('mm-detail-region')).toBeInTheDocument();
    expect(screen.getByText('Alpha page')).toBeInTheDocument();
  });

  it('clears the selection when DetailRegion Close is pressed', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    await screen.findByTestId('memory-review-page');
    await userEvent.click(screen.getByText('select-alpha'));
    expect(screen.getByTestId('mm-detail-region')).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText('com_ui_mm_review_detail_close'));

    expect(screen.queryByTestId('mm-detail-region')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_detail_title')).toBeInTheDocument();
  });

  /** MM-37 refresh contract: onResolved from DetailRegion bumps refreshKey,
   *  which the panel receives as a prop (its loadPages effect keys on it). */
  it('bumps refreshKey for the panel when DetailRegion reports a resolve', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MemoryReviewPage />);

    await screen.findByTestId('memory-review-page');
    const panel = screen.getByTestId('mm-review-panel');
    expect(panel).toHaveAttribute('data-refresh-key', '0');

    await userEvent.click(screen.getByText('select-alpha'));
    await userEvent.click(screen.getByText('resolved'));

    expect(panel).toHaveAttribute('data-refresh-key', '1');
  });
});
