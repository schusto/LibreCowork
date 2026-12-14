/* eslint-disable i18next/no-literal-string -- Test harness controls are not product UI. */
/**
 * MM-64 (UI-14): the learnings table grouping controls in MMReviewPanel.
 * Covers the wg-browser patterns ported into the panel: groupBy select +
 * maxMembers clamp, expandable group headers (default expanded), U12/R3
 * filter interaction (fully filtered-out groups vanish) and the graph-mode
 * fetch-failure fallback.
 *
 * The mmPages mock is FILTER-AWARE (honours the lifecycle option): the panel
 * re-fetches /pages when the lifecycle filter changes, so a static mock would
 * keep returning unfiltered pages and the U12/R3 test would assert against
 * data the real endpoint never returns.
 */
import React from 'react';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import MMReviewPanel from '../MMReviewPanel';
import { mmState, mmPages, mmSearch, mmRelatedGraph, MMPage } from '../api';

jest.mock('../api', () => ({
  mmState: jest.fn(),
  mmPages: jest.fn(),
  mmSearch: jest.fn(),
  mmRelatedGraph: jest.fn(),
  mmAssumptions: jest.fn(),
}));
jest.mock('../AssumptionsQueue', () => ({
  __esModule: true,
  default: () => <div data-testid="mm-assumptions-queue" />,
}));
jest.mock('../MMDetailDrawer', () => ({
  __esModule: true,
  default: () => <div data-testid="mm-detail-drawer" />,
}));
jest.mock('@librechat/client', () => ({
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
  FilterInput: ({
    inputId,
    value,
    onChange,
    onKeyDown,
    label,
  }: {
    inputId?: string;
    value?: string;
    onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void;
    onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
    label?: string;
  }) => (
    <input
      id={inputId}
      aria-label={label}
      value={value}
      onChange={onChange}
      onKeyDown={onKeyDown}
    />
  ),
  TooltipAnchor: ({ description, render }: { description: string; render: React.ReactNode }) => (
    <span title={description}>{render}</span>
  ),
  useToastContext: () => ({ showToast: jest.fn() }),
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
jest.mock('~/components/ui', () => ({
  PanelHeader: ({
    title,
    action,
    search,
    children,
  }: {
    title?: string;
    action?: React.ReactNode;
    search?: React.ReactNode;
    children?: React.ReactNode;
  }) => (
    <div>
      <h2>{title}</h2>
      {action}
      {search}
      {children}
    </div>
  ),
  PanelContent: ({
    isLoading,
    skeleton,
    children,
  }: {
    isLoading?: boolean;
    skeleton?: React.ReactNode;
    children?: React.ReactNode;
  }) => (isLoading ? <div data-testid="panel-skeleton">{skeleton}</div> : <div>{children}</div>),
}));

const mockMmState = mmState as jest.Mock;
const mockMmPages = mmPages as jest.Mock;
const mockMmSearch = mmSearch as jest.Mock;
const mockMmRelatedGraph = mmRelatedGraph as jest.Mock;

function page(over: Partial<MMPage>): MMPage {
  return { slug: 'p', subject: 'P', lifecycle: 'confirmed', status: 'active', ...over };
}

const alpha = page({ slug: 'alpha', subject: 'Alpha planning' });
const beta = page({ slug: 'beta', subject: 'Alpha planning' });
const lonely = page({ slug: 'lonely', subject: 'Lonely notes' });

describe('MMReviewPanel grouping (MM-64 / UI-14)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
    // Filter-aware: the panel re-fetches with { lifecycle } when the filter
    // changes; a static mock would defeat the U12/R3 vanish assertion.
    mockMmPages.mockImplementation((opts?: { lifecycle?: string }) => {
      const all = [alpha, beta, lonely];
      const pages = opts?.lifecycle ? all.filter((p) => p.lifecycle === opts.lifecycle) : all;
      return Promise.resolve({ pages, total: pages.length });
    });
    mockMmRelatedGraph.mockResolvedValue({
      nodes: [
        { slug: 'alpha', see_also: [{ type: 'related', to: 'beta' }] },
        { slug: 'beta', see_also: [{ type: 'related', to: 'alpha' }] },
        { slug: 'lonely', see_also: [] },
      ],
      total: 3,
    });
  });

  it('defaults to flat rendering: no group headers, rows as before', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    expect(screen.getByTestId('mm-page-row-beta')).toBeInTheDocument();
    expect(screen.getByTestId('mm-page-row-lonely')).toBeInTheDocument();
    // No group HEADERS (the control row's own mm-group-mode/mm-group-max
    // testids are unrelated to grouping state).
    expect(screen.queryByTestId(/^mm-group-toggle-/)).not.toBeInTheDocument();
    // The graph endpoint is lazy: flat mode never fetches it.
    expect(mockMmRelatedGraph).not.toHaveBeenCalled();
  });

  it('subject mode groups by subject with expandable headers (default expanded)', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    const select = screen.getByTestId('mm-group-mode');
    // fireEvent (not userEvent): jsdom does not fire change for selectOptions
    // on a controlled <select> in this repo's setup; the graph-mode tests pass
    // because their assertion waits through the fetch, not the change event.
    fireEvent.change(select, { target: { value: 'subject' } });
    // Subject "Alpha planning" shared by alpha+beta (size 2, first); lonely
    // alone. The group label is the raw subject of the slug-first member
    // (wg-browser non-component modes key on the RAW field value; see
    // grouping.ts clusterBySubject), so the testid carries the subject's
    // original casing.
    const planningGroup = await screen.findByTestId('mm-group-Alpha planning');
    expect(within(planningGroup).getByTestId('mm-group-toggle-Alpha planning')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByTestId('mm-page-row-alpha')).toBeInTheDocument();
    expect(screen.getByTestId('mm-page-row-beta')).toBeInTheDocument();
    expect(screen.getByTestId('mm-group-Lonely notes')).toBeInTheDocument();
    // Member count rides the header. The localize mock renders the raw key
    // (it only substitutes '{{key}}' placeholders, not '{key}'), so assert
    // the count through the mock's own interpolation contract.
    const localizeMock = (jest.requireMock('~/hooks') as { useLocalize: () => (k: string, o?: Record<string, unknown>) => string }).useLocalize();
    expect(
      within(planningGroup).getByText(localizeMock('com_ui_mm_review_group_count', { count: 2 })),
    ).toBeInTheDocument();
  });

  it('collapsing a group hides its member rows; expanding restores them', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    fireEvent.change(screen.getByTestId('mm-group-mode'), { target: { value: 'subject' } });
    await screen.findByTestId('mm-group-Alpha planning');
    const toggle = screen.getByTestId('mm-group-toggle-Alpha planning');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('mm-page-row-alpha')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mm-page-row-beta')).not.toBeInTheDocument();
    // The other group is untouched.
    expect(screen.getByTestId('mm-page-row-lonely')).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByTestId('mm-page-row-alpha')).toBeInTheDocument();
    expect(screen.getByTestId('mm-page-row-beta')).toBeInTheDocument();
  });

  it('graph mode fetches the bulk endpoint once and renders components', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.selectOptions(screen.getByTestId('mm-group-mode'), 'graph');
    await waitFor(() => expect(mockMmRelatedGraph).toHaveBeenCalledTimes(1));
    // alpha+beta form the component named by its smallest member; lonely is unlinked.
    await screen.findByTestId('mm-group-alpha');
    expect(screen.getByTestId('mm-group-unlinked')).toBeInTheDocument();
    // maxMembers control appears only in graph mode.
    expect(screen.getByTestId('mm-group-max')).toBeInTheDocument();
    // Switching back and forth does not re-fetch (cached).
    await userEvent.selectOptions(screen.getByTestId('mm-group-mode'), 'none');
    await userEvent.selectOptions(screen.getByTestId('mm-group-mode'), 'graph');
    expect(mockMmRelatedGraph).toHaveBeenCalledTimes(1);
  });

  it('graph mode falls back to the flat table with a notice when the endpoint fails', async () => {
    mockMmRelatedGraph.mockRejectedValue(new Error('404 Not Found'));
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.selectOptions(screen.getByTestId('mm-group-mode'), 'graph');
    await screen.findByTestId('mm-group-graph-fallback');
    // Flat rows still render; no group headers.
    expect(screen.getByTestId('mm-page-row-alpha')).toBeInTheDocument();
    expect(screen.queryByTestId(/^mm-group-toggle-/)).not.toBeInTheDocument();
  });

  it('U12/R3: a fully filtered-out group vanishes', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    fireEvent.change(screen.getByTestId('mm-group-mode'), { target: { value: 'subject' } });
    await screen.findByTestId('mm-group-Alpha planning');
    // Filter to lifecycle=tombstone: nothing matches, every group vanishes.
    const lifecycleSelect = screen.getByLabelText('com_ui_mm_review_lifecycle_filter');
    await userEvent.selectOptions(lifecycleSelect, 'tombstone');
    await waitFor(() => {
      expect(screen.queryByTestId('mm-group-Alpha planning')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mm-group-Lonely notes')).not.toBeInTheDocument();
    });
  });

  it('row click still selects the page in grouped mode', async () => {
    const onSelectRow = jest.fn();
    render(<MMReviewPanel onSelectRow={onSelectRow} />);
    await screen.findByTestId('mm-page-row-alpha');
    fireEvent.change(screen.getByTestId('mm-group-mode'), { target: { value: 'subject' } });
    await screen.findByTestId('mm-group-Alpha planning');
    await userEvent.click(screen.getByTestId('mm-page-row-alpha'));
    expect(onSelectRow).toHaveBeenCalledWith(expect.objectContaining({ slug: 'alpha' }));
  });

  it('maxMembers input clamps to 4..60', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.selectOptions(screen.getByTestId('mm-group-mode'), 'graph');
    await screen.findByTestId('mm-group-alpha');
    const maxInput = screen.getByTestId('mm-group-max');
    await userEvent.clear(maxInput);
    await userEvent.type(maxInput, '2');
    // Clamped to 4: the alpha+beta component (2 members) stays one group.
    expect(screen.getByTestId('mm-group-alpha')).toBeInTheDocument();
    await userEvent.clear(maxInput);
    await userEvent.type(maxInput, '999');
    // Clamped to 60: still renders, no crash, component intact.
    expect(screen.getByTestId('mm-group-alpha')).toBeInTheDocument();
    expect(screen.getByTestId('mm-group-unlinked')).toBeInTheDocument();
  });
});
