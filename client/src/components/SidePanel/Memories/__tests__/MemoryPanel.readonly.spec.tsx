import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import { mmState } from '~/components/MemoryReview/api';
import MemoryPanel from '../MemoryPanel';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { role: 'USER', name: 'Erik' } }),
  useHasAccess: () => true,
  useClockFormat: () => (d: Date) => d,
  useScrollFade: () => ({ attach: jest.fn(), hasMore: false }),
}));

jest.mock('~/components/MemoryReview/api', () => ({
  mmState: jest.fn(),
}));

jest.mock('~/data-provider', () => ({
  useMemoriesQuery: () => ({
    data: {
      memories: [{ id: 'm1', key: 'k1', value: 'v1', agentId: null }],
      tokenLimit: null,
    },
    isLoading: false,
  }),
  useGetUserQuery: () => ({ data: { personalization: { memories: true } } }),
  useUpdateMemoryPreferencesMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  /** The child components (create dialog, card actions, admin settings) mount
   *  inside the panel; their mutations are never invoked by these specs, but
   *  they must exist or the render crashes before the assertions run. */
  useCreateMemoryMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDeleteMemoryMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useUpdateMemoryMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useUpdateMemoryPermissionsMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));

/** Minimal stand-ins for every @librechat/client export the panel and its
 *  children (create dialog, card actions, empty state) import; the specs
 *  assert structure, not the design-system internals. */
jest.mock('@librechat/client', () => ({
  Button: ({ children, ...rest }: Record<string, unknown>) => (
    <button type="button" {...rest}>
      {children as React.ReactNode}
    </button>
  ),
  CheckboxGlyph: () => <span />,
  Dropdown: () => <div data-testid="dropdown" />,
  FilterInput: ({ inputId }: { inputId?: string }) => (
    <input data-testid="filter-input" id={inputId} />
  ),
  TooltipAnchor: ({ render: el }: { render: React.ReactElement }) => el,
  OGDialogTrigger: ({ children }: { children: React.ReactElement }) => children,
  OGDialog: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  OGDialogTemplate: () => <div />,
  FieldMessage: () => <span />,
  Label: ({ children }: { children?: React.ReactNode }) => <label>{children}</label>,
  Input: (props: Record<string, unknown>) => <input {...props} />,
  Textarea: (props: Record<string, unknown>) => <textarea {...props} />,
  Spinner: () => <span />,
  EmptyState: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  TrashIcon: () => <span />,
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
}));

const mockMmState = mmState as jest.Mock;

describe('MemoryPanel — MM coexistence read-only state (MM-30)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMmState.mockResolvedValue({ mmEnabled: true, upstreamReadable: true });
  });

  it('shows the read-only banner and an Open Memory Review link when MM is active', async () => {
    render(<MemoryPanel />);
    expect(await screen.findByTestId('memories-readonly-banner')).toBeInTheDocument();
    expect(screen.getByTestId('memories-readonly-banner')).toHaveTextContent(
      'com_ui_memories_readonly_banner',
    );
    expect(screen.getByTestId('memories-readonly-open-review')).toBeInTheDocument();
    expect(screen.getByTestId('memories-readonly-open-review')).toHaveTextContent(
      'com_ui_memories_readonly_open_review',
    );
  });

  it('renders NO write affordances while MM is active (no create, no toggle, no card actions)', async () => {
    render(<MemoryPanel />);
    await screen.findByTestId('memories-readonly-banner');
    /** The create button's aria-label; the opt-out toggle's aria-label; the
     *  per-card edit/delete actions. None may exist while frozen. */
    expect(screen.queryByLabelText('com_ui_create_memory')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_use_memory')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_edit_memory')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_delete_memory')).not.toBeInTheDocument();
  });

  it('marks the banner with the read-only label for assistive tech', async () => {
    render(<MemoryPanel />);
    const banner = await screen.findByTestId('memories-readonly-banner');
    expect(banner).toHaveAttribute('aria-label', 'com_ui_memories_readonly_label');
  });

  it('stays fully writable when the MM module is disabled', async () => {
    mockMmState.mockResolvedValue({ mmEnabled: false, upstreamReadable: true });
    render(<MemoryPanel />);
    /** The create affordance must be back and no banner may appear. */
    await screen.findByLabelText('com_ui_create_memory');
    expect(screen.queryByTestId('memories-readonly-banner')).not.toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_use_memory')).toBeInTheDocument();
  });

  /** The state probe failing must NEVER degrade the panel: the built-in
   *  feature is enabled independently of MM; an MM outage is not a freeze.
   *  The server-side 409 MM_ACTIVE freeze remains the enforcement backstop;
   *  the UI degrades optimistically, never into a confusing error toast. */
  it('treats a failing state probe as MM-inactive (no banner, writes stay)', async () => {
    mockMmState.mockRejectedValue(new Error('network'));
    render(<MemoryPanel />);
    await screen.findByLabelText('com_ui_create_memory');
    expect(screen.queryByTestId('memories-readonly-banner')).not.toBeInTheDocument();
  });
});
