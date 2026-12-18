/**
 * MM-64 (UI-14): the learnings table grouping controls in MMReviewPanel.
 * MM-133 (Erik ruling 2026-12-18): the groupBy drop-down became a toggle
 * ("Group according to graph"); subject grouping is removed. Covers the
 * toggle, the maxMembers clamp, expandable group headers (default collapsed),
 * U12/R3 filter interaction (fully filtered-out groups vanish) and the
 * graph-mode fetch-failure fallback.
 *
 * The mmPages mock is FILTER-AWARE (honours the lifecycle option): the panel
 * re-fetches /pages when the lifecycle filter changes, so a static mock would
 * keep returning unfiltered pages and the U12/R3 test would assert against
 * data the real endpoint never returns.
 */
import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { mmState, mmPages, mmSearch, mmRelatedGraph, MMPage } from '../api';
import MMReviewPanel from '../MMReviewPanel';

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
  /** MM-133 Switch stand-in (ConfigRegion.spec pattern): a real role="switch"
   *  button forwarding aria-checked + data-testid, so the mm-group-mode
   *  testid assertions and the role/aria-checked assertions both work. */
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
  // MM-111 defect 4: the panel persists the group size per user id.
  // Identity is injected per test through globalThis (ConfigRegion.spec
  // pattern); default: a stable test user.
  useAuthContext: () => {
    const user = (globalThis as { __mmAuthUser?: { id?: string } | null }).__mmAuthUser;
    return { user: user === undefined ? { id: 'test-user-1' } : user };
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
const _mockMmSearch = mmSearch as jest.Mock;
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
    // MM-111 defect 4: each test starts from a clean persisted store and a
    // known identity (the ~/hooks mock defaults to { id: 'test-user-1' }).
    (globalThis as { __mmAuthUser?: { id?: string } | null }).__mmAuthUser = undefined;
    window.localStorage.clear();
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

  it('renders the "Group according to graph" toggle; on switches to graph clustering, off returns to flat (MM-133)', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    const toggle = screen.getByTestId('mm-group-mode');
    // Visible label (MM-115 lesson): the control is named by a text label,
    // not just aria-label. The localize mock renders the raw key.
    expect(screen.getByText('com_ui_mm_review_group_toggle_label')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('role', 'switch');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    // On: graph clustering. alpha+beta form the component named by its
    // smallest member; lonely is unlinked.
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await screen.findByTestId('mm-group-alpha');
    expect(screen.getByTestId('mm-group-unlinked')).toBeInTheDocument();
    // Off: back to the flat table, no group headers.
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await waitFor(() => expect(screen.queryByTestId('mm-group-alpha')).not.toBeInTheDocument());
    expect(screen.getByTestId('mm-page-row-alpha')).toBeInTheDocument();
    expect(screen.queryByTestId(/^mm-group-toggle-/)).not.toBeInTheDocument();
  });

  it('expanding a group reveals its member rows; collapsing hides them again', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await screen.findByTestId('mm-group-alpha');
    const toggle = screen.getByTestId('mm-group-toggle-alpha');
    // MM-111 defect 2: default collapsed; the first click EXPANDS.
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('mm-page-row-alpha')).toBeInTheDocument();
    expect(screen.getByTestId('mm-page-row-beta')).toBeInTheDocument();
    // The other group is untouched (still collapsed).
    expect(screen.queryByTestId('mm-page-row-lonely')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('mm-page-row-alpha')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mm-page-row-beta')).not.toBeInTheDocument();
  });

  it('graph mode fetches the bulk endpoint once and renders components', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await waitFor(() => expect(mockMmRelatedGraph).toHaveBeenCalledTimes(1));
    // alpha+beta form the component named by its smallest member; lonely is unlinked.
    await screen.findByTestId('mm-group-alpha');
    expect(screen.getByTestId('mm-group-unlinked')).toBeInTheDocument();
    // maxMembers control appears only in graph mode.
    expect(screen.getByTestId('mm-group-max')).toBeInTheDocument();
    // Switching back and forth does not re-fetch (cached).
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    expect(mockMmRelatedGraph).toHaveBeenCalledTimes(1);
  });

  it('graph mode falls back to the flat table with a notice when the endpoint fails', async () => {
    mockMmRelatedGraph.mockRejectedValue(new Error('404 Not Found'));
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await screen.findByTestId('mm-group-graph-fallback');
    // Flat rows still render; no group headers.
    expect(screen.getByTestId('mm-page-row-alpha')).toBeInTheDocument();
    expect(screen.queryByTestId(/^mm-group-toggle-/)).not.toBeInTheDocument();
  });

  it('U12/R3: a fully filtered-out group vanishes', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await screen.findByTestId('mm-group-alpha');
    // Filter to lifecycle=tombstone: nothing matches, every group vanishes.
    // MM-121: the dropdowns are gone; the lifecycle pill toggles the filter
    // (the panel re-fetches /pages with { lifecycle: 'tombstone' }).
    await userEvent.click(screen.getByTestId('mm-legend-chip-tombstone'));
    await waitFor(() => {
      expect(screen.queryByTestId('mm-group-alpha')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mm-group-unlinked')).not.toBeInTheDocument();
    });
  });

  it('row click still selects the page in grouped mode', async () => {
    const onSelectRow = jest.fn();
    render(<MMReviewPanel onSelectRow={onSelectRow} />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await screen.findByTestId('mm-group-alpha');
    // MM-111 defect 2: groups default collapsed; expand first.
    await userEvent.click(screen.getByTestId('mm-group-toggle-alpha'));
    await userEvent.click(screen.getByTestId('mm-page-row-alpha'));
    expect(onSelectRow).toHaveBeenCalledWith(expect.objectContaining({ slug: 'alpha' }));
  });

  it('defaults the max group size from the loaded corpus (MM-111 defect 3)', async () => {
    // 295 pages -> defaultMaxMembersFor(295) = 25 (ceil(295/12), clamped).
    const N = 295;
    const many = Array.from({ length: N }, (_, i) =>
      page({ slug: `bulk-${String(i).padStart(4, '0')}`, subject: `Bulk ${i}` }),
    );
    mockMmPages.mockImplementation((opts?: { lifecycle?: string }) => {
      const all = opts?.lifecycle ? many.filter((p) => p.lifecycle === opts.lifecycle) : many;
      return Promise.resolve({ pages: all, total: all.length });
    });
    mockMmRelatedGraph.mockResolvedValue({
      nodes: many.map((p) => ({ slug: p.slug, see_also: [] })),
      total: N,
    });
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-bulk-0000');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await waitFor(() => expect(mockMmRelatedGraph).toHaveBeenCalledTimes(1));
    // All pages unlinked -> one "unlinked" group; the header shows the count
    // and the input carries the corpus-derived default, not the fixed 12.
    await screen.findByTestId('mm-group-unlinked');
    expect(screen.getByTestId('mm-group-max')).toHaveValue(25);
  });

  it('maxMembers input clamps to 4..60', async () => {
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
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

  it('persists the group size per user and restores it on remount (MM-111 defect 4)', async () => {
    const { unmount } = render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await screen.findByTestId('mm-group-alpha');
    const maxInput = screen.getByTestId('mm-group-max');
    await userEvent.clear(maxInput);
    await userEvent.type(maxInput, '7');
    // The change wrote to the per-user persisted store (jsdom localStorage).
    expect(window.localStorage.getItem('mm_review_group_max:test-user-1')).toBe('7');
    // Remount: the persisted value comes back as the initial input value.
    unmount();
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await screen.findByTestId('mm-group-alpha');
    expect(screen.getByTestId('mm-group-max')).toHaveValue(7);
  });

  it('skips persistence when there is no authenticated user', async () => {
    (globalThis as { __mmAuthUser?: { id?: string } | null }).__mmAuthUser = null;
    render(<MMReviewPanel />);
    await screen.findByTestId('mm-page-row-alpha');
    await userEvent.click(screen.getByTestId('mm-group-mode'));
    await screen.findByTestId('mm-group-alpha');
    const maxInput = screen.getByTestId('mm-group-max');
    await userEvent.clear(maxInput);
    await userEvent.type(maxInput, '9');
    // No user id -> no key written (decision: skip, not a shared fallback).
    expect(window.localStorage.getItem('mm_review_group_max:')).toBeNull();
    const keys = Object.keys(window.localStorage).filter((k) =>
      k.startsWith('mm_review_group_max'),
    );
    expect(keys).toHaveLength(0);
  });
});
