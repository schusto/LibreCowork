import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import MMSidePanel from '../MMSidePanel';
import { mmState } from '../api';

jest.mock('../api', () => ({
  mmState: jest.fn(),
}));
/** ConfigRegion is mocked to a minimal stand-in exposing its region testid,
 *  so the panel-level ready contract is tested without loading the real
 *  component (covered by ConfigRegion.spec). */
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
/** MM-61: the panel's "Open full review" link uses useNavigate; mock it so
 *  the spec can assert the navigation target without a router. */
const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
}));

const mockMmState = mmState as jest.Mock;

describe('MMSidePanel (left-panel MM config region, MM-59)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows a status spinner while the state probe is in flight', () => {
    mockMmState.mockReturnValue(new Promise(() => {}));
    render(<MMSidePanel />);

    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
  });

  /** The module 404s its endpoints when MM is disabled server-side; the panel
   *  must read that as "disabled", never as a crash. */
  it('shows the disabled state when the state endpoint errors (module 404)', async () => {
    mockMmState.mockRejectedValue(
      Object.assign(new Error('Not Found'), { response: { status: 404 } }),
    );
    render(<MMSidePanel />);

    expect(await screen.findByText('com_ui_mm_review_disabled_title')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mm_review_disabled_body')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-config-region')).not.toBeInTheDocument();
  });

  it('re-probes when Retry is pressed from the disabled state', async () => {
    mockMmState
      .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }))
      .mockResolvedValueOnce({ mmEnabled: true, upstreamReadable: true });
    render(<MMSidePanel />);

    await screen.findByText('com_ui_mm_review_disabled_title');
    await userEvent.click(screen.getByText('com_ui_mm_review_retry'));

    expect(await screen.findByTestId('mm-config-region')).toBeInTheDocument();
    expect(mockMmState).toHaveBeenCalledTimes(2);
  });

  it('renders the config region when the module state is ready', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    render(<MMSidePanel />);

    expect(await screen.findByTestId('mm-config-region')).toBeInTheDocument();
    expect(mockMmState).toHaveBeenCalledTimes(1);
  });

  /** MM-61 (UI-12): the routed /memory-review page was orphaned by the MM-59
   *  move; the panel must carry an explicit path to the full review surface. */
  it('MM-61: renders an "Open full review" link in the ready state that navigates to /memory-review', async () => {
    mockMmState.mockResolvedValue({});
    render(<MMSidePanel />);

    await screen.findByTestId('mm-config-region');
    const link = screen.getByTestId('mm-open-full-review');
    expect(link).toBeInTheDocument();
    expect(link).toHaveTextContent('com_ui_mm_review_open_full_review');

    await userEvent.click(link);
    expect(mockNavigate).toHaveBeenCalledWith('/memory-review');
  });

  it('MM-61: renders the "Open full review" link in the disabled state too', async () => {
    mockMmState.mockRejectedValue(
      Object.assign(new Error('Not Found'), { response: { status: 404 } }),
    );
    render(<MMSidePanel />);

    await screen.findByText('com_ui_mm_review_disabled_title');
    expect(screen.getByTestId('mm-open-full-review')).toBeInTheDocument();
  });
});
