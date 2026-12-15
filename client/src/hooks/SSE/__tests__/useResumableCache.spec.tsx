import { QueryKeys } from 'librechat-data-provider';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ActiveJobsResponse } from 'librechat-data-provider';
import useResumableCache from '../cache';

/**
 * COW-75 regression: the optimistic active-jobs writers rebuild the cached
 * response object. They must preserve `waitingInputIds`, otherwise a paused
 * chat's sidebar marker is erased by any unrelated run start/stop or chat
 * switch until the next server poll.
 */

jest.mock('~/data-provider', () => ({
  queueTitleGeneration: jest.fn(),
  streamStatusQueryKey: (id: string) => ['streamStatus', id],
  fetchConversationMessages: jest.fn(),
  dataService: { getConversationById: jest.fn() },
}));

jest.mock('~/utils/convos', () => ({
  fetchConvoSnapshot: jest.fn(),
  upsertConvoInAllQueries: jest.fn(),
  removeConvoFromAllQueries: jest.fn(),
}));

const activeJobsKey = [QueryKeys.activeJobs];

function seedWaiting(queryClient: QueryClient, waitingId: string) {
  queryClient.setQueryData<ActiveJobsResponse>(activeJobsKey, {
    activeJobIds: ['running-1', waitingId],
    waitingInputIds: [waitingId],
  });
}

describe('useResumableCache - optimistic active-jobs writers preserve waitingInputIds (COW-75)', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  const renderCache = () =>
    renderHook(() => useResumableCache(() => undefined, 0), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });

  it('addActiveJob keeps an existing waiting marker', () => {
    seedWaiting(queryClient, 'waiting-1');

    const { result } = renderCache();

    act(() => {
      result.current.addActiveJob('running-2');
    });

    const cached = queryClient.getQueryData<ActiveJobsResponse>(activeJobsKey);
    expect(cached?.activeJobIds).toContain('running-2');
    expect(cached?.waitingInputIds).toEqual(['waiting-1']);
  });

  it('removeActiveJob keeps an existing waiting marker', () => {
    seedWaiting(queryClient, 'waiting-1');

    const { result } = renderCache();

    act(() => {
      result.current.removeActiveJob('running-1');
    });

    const cached = queryClient.getQueryData<ActiveJobsResponse>(activeJobsKey);
    expect(cached?.activeJobIds).not.toContain('running-1');
    expect(cached?.waitingInputIds).toEqual(['waiting-1']);
  });

  it('removeActiveJob drops the waiting marker when the removed job WAS the waiting one', () => {
    /** A paused job completing should not keep a stale marker; the server
     *  response will re-sync, but the optimistic write must not lie. */
    seedWaiting(queryClient, 'waiting-1');

    const { result } = renderCache();

    act(() => {
      result.current.removeActiveJob('waiting-1');
    });

    const cached = queryClient.getQueryData<ActiveJobsResponse>(activeJobsKey);
    expect(cached?.activeJobIds).not.toContain('waiting-1');
    /* The waiting id must also be cleared: leaving it in waitingInputIds keeps the
       tab-badge count inflated after the waiting job finishes (COW-84 bug). */
    expect(cached?.waitingInputIds).not.toContain('waiting-1');
  });
});
