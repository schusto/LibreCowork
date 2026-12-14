import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { replyNotificationsAtom, replyNotificationSoundAtom } from '../replyNotificationSettings';
import useWaitingInputAlerts from '../useWaitingInputAlerts';
import { startupConfigKey } from '~/data-provider';

/**
 * COW-84: a chat that pauses on the user (waitingInputIds from the active-jobs poll) is
 * announced on the finished-reply machinery: merged tab count, once per pendingAction,
 * channels exactly as the reply settings dictate.
 */

/* The hooks barrel is circular with ~/data-provider; mocking it wholesale keeps the
   suite off that cycle while still exercising the hook's real diff/notify logic. */
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

let mockActiveJobsData: { activeJobIds: string[]; waitingInputIds?: string[] } | undefined =
  undefined;
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useActiveJobs: () => ({ data: mockActiveJobsData }),
}));

const permissionRequest = jest.fn();

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = permissionRequest;
  onclick: (() => void) | null = null;
  close = jest.fn();

  constructor(
    public title: string,
    public options?: { body?: string; tag?: string },
  ) {
    createdNotifications.push(this);
  }
}

const createdNotifications: FakeNotification[] = [];

const createOscillator = jest.fn();
const createGain = jest.fn();
let audioState: AudioContextState = 'running';
const resumeAudio = jest.fn().mockResolvedValue(undefined);

class FakeAudioContext {
  get state() {
    return audioState;
  }

  currentTime = 0;
  destination = {};
  resume = resumeAudio;
  createOscillator = createOscillator;
  createGain = createGain;
}

function stubOscillator() {
  createOscillator.mockImplementation(() => ({
    type: '',
    frequency: { value: 0 },
    connect: jest.fn(() => ({ connect: jest.fn() })),
    start: jest.fn(),
    stop: jest.fn(),
  }));
  createGain.mockImplementation(() => ({
    gain: {
      setValueAtTime: jest.fn(),
      exponentialRampToValueAtTime: jest.fn(),
    },
    connect: jest.fn(),
  }));
}

type Toggles = { notifications?: boolean; sound?: boolean };

const listKey = [QueryKeys.allConversations, { isArchived: false }];

const seedConvo = (
  queryClient: QueryClient,
  conversationId: string,
  title: string,
  lastResponseAt?: string,
) => {
  queryClient.setQueryData(listKey, {
    pages: [
      {
        conversations: [{ conversationId, title, ...(lastResponseAt ? { lastResponseAt } : {}) }],
        nextCursor: null,
      },
    ],
    pageParams: [null],
  });
};

function setup(toggles: Toggles = {}, initialRoute = '/') {
  const { notifications = false, sound = false } = toggles;
  const pathnameRef = { current: initialRoute };

  const Probe = () => {
    const location = useLocation();
    pathnameRef.current = location.pathname;
    return null;
  };

  const settings = createStore();
  settings.set(replyNotificationsAtom, notifications);
  settings.set(replyNotificationSoundAtom, sound);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(startupConfigKey(false), { interface: {} });

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={settings}>
          <MemoryRouter initialEntries={[initialRoute]}>
            {children}
            <Probe />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>
    </RecoilRoot>
  );

  return {
    ...renderHook(() => useWaitingInputAlerts(), { wrapper }),
    pathnameRef,
    queryClient,
  };
}

describe('useWaitingInputAlerts', () => {
  let hasFocus: jest.SpyInstance;

  beforeEach(() => {
    window.localStorage.clear();
    createdNotifications.length = 0;
    permissionRequest.mockReset();
    createOscillator.mockReset();
    createGain.mockReset();
    audioState = 'running';
    resumeAudio.mockReset().mockResolvedValue(undefined);
    stubOscillator();
    FakeNotification.permission = 'granted';
    /* jsdom ships neither API; the narrowest honest stand-ins are constructor shims. */
    window.Notification = FakeNotification as unknown as typeof Notification;
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    hasFocus = jest.spyOn(document, 'hasFocus').mockReturnValue(false);
  });

  afterEach(() => {
    hasFocus.mockRestore();
    Reflect.deleteProperty(window, 'Notification');
    Reflect.deleteProperty(window, 'AudioContext');
    mockActiveJobsData = undefined;
  });

  const setJobs = (waitingInputIds: string[], activeJobIds = waitingInputIds) => {
    mockActiveJobsData = { activeJobIds, waitingInputIds };
  };

  it('announces a chat that newly enters the waiting set', () => {
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0].title).toBe('com_ui_action_needed');
    expect(createdNotifications[0].options?.body).toBe('Paused chat');
    expect(createdNotifications[0].options?.tag).toBe('convo-wait');
  });

  it('does not fire a burst for a backlog that predates the session', () => {
    /* The first resolved poll only baselines, so a chat already waiting when the tab
       opened does not announce. */
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(0);
  });

  it('treats an unanswered jobs poll as no information, not as nothing waiting', () => {
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    mockActiveJobsData = undefined;
    rerender();
    setJobs(['convo-wait']);
    rerender();

    /* The undefined poll must not have baselined the waiting chat away. */
    expect(createdNotifications).toHaveLength(1);
  });

  it('alerts again when a chat leaves the waiting set and pauses once more', () => {
    /* Once per pendingAction: a new wait is a new episode and alerts again; the wait
       itself never re-alerts while it persists (see the next test). */
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();
    expect(createdNotifications).toHaveLength(1);

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(2);
  });

  it('does not re-alert while the same chat stays waiting', () => {
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();
    expect(createdNotifications).toHaveLength(1);

    /* Successive polls carrying the same waiting set must not stack notifications. */
    rerender();
    rerender();

    expect(createdNotifications).toHaveLength(1);
  });

  it('stays quiet while the user is looking at the app', () => {
    hasFocus.mockReturnValue(true);
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(0);
  });

  it('announces nothing and claims nothing when both channels are off', () => {
    const { rerender, queryClient } = setup({});
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(0);
    expect(createOscillator).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('replyAlerts:announced:waitingNotification')).toBeNull();
    expect(window.localStorage.getItem('replyAlerts:announced:waitingSound')).toBeNull();
  });

  it('plays the chime for sound-only users without desktop notifications', () => {
    const { rerender, queryClient } = setup({ sound: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(0);
    expect(createOscillator).toHaveBeenCalledTimes(2);
    const claims = JSON.parse(
      window.localStorage.getItem('replyAlerts:announced:waitingSound') ?? '[]',
    );
    expect(claims).toEqual([['convo-wait', '1:pending']]);
  });

  it('plays the chime and notifies when both channels are on', () => {
    const { rerender, queryClient } = setup({ notifications: true, sound: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(1);
    expect(createOscillator).toHaveBeenCalledTimes(2);
  });

  it('stays quiet for a wait another tab has already announced', () => {
    window.localStorage.setItem(
      'replyAlerts:announced:waitingNotification',
      JSON.stringify([['convo-wait', '1:pending']]),
    );
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(0);
  });

  it('does not consume a finished-reply claim', () => {
    /* The waiting channels are separate: a claimed reply announcement must not silence
       the waiting alert. */
    window.localStorage.setItem(
      'replyAlerts:announced:notification',
      JSON.stringify([['convo-wait', 'pending']]),
    );
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(1);
  });

  it('keys the claim on the reply stamp when the cache knows one', () => {
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat', '2026-08-16T10:00:00.000Z');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    const claims = JSON.parse(
      window.localStorage.getItem('replyAlerts:announced:waitingNotification') ?? '[]',
    );
    expect(claims).toEqual([['convo-wait', '1:2026-08-16T10:00:00.000Z']]);
  });

  it('falls back to the untitled label when the conversation has no title', () => {
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', '');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0].options?.body).toBe('com_ui_untitled');
  });

  it('leaves a wait claimable when its notification could not be created', () => {
    window.Notification = function () {
      throw new TypeError('Illegal constructor');
    } as unknown as typeof Notification;
    (window.Notification as unknown as { permission: string }).permission = 'granted';
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    expect(() => {
      setJobs(['convo-wait']);
      rerender();
    }).not.toThrow();

    const raw = window.localStorage.getItem('replyAlerts:announced:waitingNotification');
    const claims = raw == null ? [] : (JSON.parse(raw) as Array<[string, string]>);
    expect(claims.some(([id]) => id === 'convo-wait')).toBe(false);
  });

  it('returns the waiting ids for the tab-badge count', () => {
    const { result, rerender } = setup();

    setJobs(['convo-a', 'convo-b']);
    rerender();

    expect([...result.current].sort()).toEqual(['convo-a', 'convo-b']);

    setJobs([]);
    rerender();

    expect(result.current).toEqual([]);
  });

  const otherTabLease = (at = Date.now()) =>
    window.localStorage.setItem(
      'replyAlerts:focusedAt',
      JSON.stringify({ owner: 'other-tab', at }),
    );

  it('stays quiet while another tab of the app holds focus', () => {
    otherTabLease();
    const { rerender, queryClient } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(0);
    expect(window.localStorage.getItem('replyAlerts:announced:waitingNotification')).toBeNull();
  });

  it('announces a wait held back by a lease once it lapses', async () => {
    jest.useFakeTimers();
    try {
      otherTabLease();
      const { rerender, queryClient } = setup({ notifications: true });
      seedConvo(queryClient, 'convo-wait', 'Paused chat');

      setJobs([]);
      rerender();
      setJobs(['convo-wait']);
      rerender();
      expect(createdNotifications).toHaveLength(0);

      await act(async () => {
        jest.advanceTimersByTime(60_001);
      });

      expect(createdNotifications).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('navigates to the conversation when the notification is clicked', async () => {
    const windowFocus = jest.spyOn(window, 'focus').mockImplementation(() => undefined);
    const { rerender, queryClient, pathnameRef } = setup({ notifications: true });
    seedConvo(queryClient, 'convo-wait', 'Paused chat');

    setJobs([]);
    rerender();
    setJobs(['convo-wait']);
    rerender();

    expect(createdNotifications).toHaveLength(1);
    act(() => {
      createdNotifications[0].onclick?.();
    });

    await waitFor(() => expect(pathnameRef.current).toBe('/c/convo-wait'));
    expect(windowFocus).toHaveBeenCalled();
    expect(createdNotifications[0].close).toHaveBeenCalled();
    windowFocus.mockRestore();
  });
});
