import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { render, screen } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';

let mockIsUnseen = false;

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
  useRemScale: () => 1,
  useToastContext: () => ({ showToast: jest.fn() }),
  Spinner: ({ className, size }: { className?: string; size?: string | number }) => (
    <svg data-testid="status-ring" className={className} data-size={size} />
  ),
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
  useShiftKey: () => false,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { sharedLinksEnabled: false } }),
  useUpdateConversationMutation: () => ({ mutateAsync: jest.fn() }),
  usePinConversationMutation: () => ({ mutate: jest.fn() }),
  useProjectName: () => 'Scheduling',
}));

jest.mock('react-router-dom', () => ({
  useParams: () => ({ conversationId: 'other-convo' }),
}));

jest.mock('recoil', () => ({
  useRecoilValue: () => [],
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    conversationIdByIndex: () => 'conversationIdByIndex',
  },
}));

jest.mock('~/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  logger: { error: jest.fn() },
  setDocumentTitle: jest.fn(),
  isConversationUnseen: () => mockIsUnseen,
  hasRealTitle: (title: string) => !!title && title !== 'New Chat',
}));

jest.mock('../ConvoOptions', () => ({
  ConvoOptions: () => <div data-testid="convo-options" />,
}));

jest.mock('../ConversationEndpointIcon', () => ({
  __esModule: true,
  default: () => <div data-testid="convo-icon" />,
}));

jest.mock('../RenameForm', () => ({
  __esModule: true,
  default: () => <form data-testid="rename-form" />,
}));

import Conversation from '../Convo';

const conversation = {
  conversationId: 'convo-1',
  title: 'Waiting for Answer',
} as TConversation;

const renderRow = (props: { isGenerating?: boolean; isWaiting?: boolean } = {}) =>
  render(
    <DndProvider backend={HTML5Backend}>
      <Conversation
        conversation={conversation}
        retainView={jest.fn()}
        toggleNav={jest.fn()}
        isGenerating={props.isGenerating}
        isWaiting={props.isWaiting}
        showProjectBadge
      />
    </DndProvider>,
  );

describe('Conversation row waiting-for-input state (COW-75)', () => {
  beforeEach(() => {
    mockIsUnseen = false;
  });

  it('shows an amber pulsing ring, a bold title and a question badge while waiting', () => {
    const { container } = renderRow({ isWaiting: true });

    const ring = screen.getByTestId('status-ring');
    const className = ring.getAttribute('class') ?? '';
    expect(className).toContain('animate-pulse');
    expect(className).toContain('text-status-warning');
    expect(container.querySelector('[data-testid="convo-waiting"]')).not.toBeNull();
    expect(screen.getByText('Waiting for Answer').parentElement).toHaveClass('font-semibold');
  });

  it('does not draw the waiting state on an idle, unpaused chat', () => {
    const { container } = renderRow();

    expect(screen.queryByTestId('status-ring')).not.toBeInTheDocument();
    expect(container.querySelector('[data-testid="convo-waiting"]')).toBeNull();
    expect(screen.getByText('Waiting for Answer').parentElement).not.toHaveClass('font-semibold');
  });

  it('prefers the waiting ring over the running ring: a paused job is also listed active', () => {
    /** The active listing includes requires_action jobs (they occupy the chat
     *  slot), so a paused chat arrives with BOTH flags set. Waiting must win,
     *  otherwise the amber indicator can never render. */
    const { container } = renderRow({ isGenerating: true, isWaiting: true });

    const ring = screen.getByTestId('status-ring');
    const className = ring.getAttribute('class') ?? '';
    expect(className).toContain('animate-pulse');
    expect(className).toContain('text-status-warning');
    expect(container.querySelector('[data-testid="convo-waiting"]')).not.toBeNull();
  });

  it('shows the bold waiting title while both flags are set', () => {
    renderRow({ isGenerating: true, isWaiting: true });

    expect(screen.getByText('Waiting for Answer').parentElement).toHaveClass('font-semibold');
  });
});
