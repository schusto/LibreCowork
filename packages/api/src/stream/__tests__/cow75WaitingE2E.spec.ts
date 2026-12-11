import type { Agents } from 'librechat-data-provider';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { buildPendingAction } from '~/agents/hitl/policy';

jest.spyOn(console, 'log').mockImplementation();

/**
 * COW-75 regression: a job paused for human review must surface in the
 * sidebar's waiting-input indicator, which is fed by
 * GenerationJobManager.getWaitingInputJobIdsForUser ->
 * jobStore.getWaitingInputJobIdsByUser.
 */
describe('COW-75 waiting-input indicator (in-memory job store)', () => {
  let jobStore: InMemoryJobStore;
  let manager: GenerationJobManagerClass;

  const USER = 'user-cow75';
  const TENANT = 'tenant-cow75';

  beforeEach(() => {
    jobStore = new InMemoryJobStore({ ttlAfterComplete: 60000 });
    const eventTransport = new InMemoryEventTransport();
    manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore,
      eventTransport,
      isRedis: false,
      cleanupOnComplete: false,
    });
    manager.initialize();
  });

  afterEach(async () => {
    await manager.destroy();
  });

  function askUserQuestionAction(
    streamId: string,
    overrides: Partial<Agents.PendingAction> = {},
  ): Agents.PendingAction {
    const payload: Agents.AskUserQuestionInterruptPayload = {
      type: 'ask_user_question',
      question: {
        question: 'Which environment should I deploy to?',
        description: 'The job paused waiting for your answer.',
        options: [
          { label: 'staging', value: 'staging' },
          { label: 'production', value: 'production' },
        ],
      },
      tool_call_id: 'call_ask_1',
    };
    return {
      ...buildPendingAction(payload, {
        streamId,
        conversationId: streamId,
        runId: 'run-cow75',
        responseMessageId: 'msg-cow75',
        ttlMs: 60_000,
      }),
      ...overrides,
    };
  }

  test('a requires_action job with a live pendingAction appears in active AND waiting lists', async () => {
    const streamId = 'stream-cow75-waiting';
    await jobStore.createJob(streamId, USER, streamId, TENANT);

    // running -> requires_action with a valid, non-expired pendingAction.
    const transitioned = await jobStore.transitionStatus(streamId, {
      from: 'running',
      to: 'requires_action',
      patch: { pendingAction: askUserQuestionAction(streamId) },
    });
    expect(transitioned).toBe(true);

    const job = await jobStore.getJob(streamId);
    expect(job?.status).toBe('requires_action');
    expect(job?.pendingAction?.payload.type).toBe('ask_user_question');

    // Active listing includes it.
    const activeIds = await jobStore.getActiveJobIdsByUser(USER, TENANT);
    expect(activeIds).toContain(streamId);

    // Waiting-input listing includes it (the COW-75 indicator source).
    const waitingIds = await jobStore.getWaitingInputJobIdsByUser(USER, TENANT);
    expect(waitingIds).toContain(streamId);

    // And the same holds through the manager layer the route actually calls.
    const managerActive = await manager.getActiveJobIdsForUser(USER, TENANT);
    const managerWaiting = await manager.getWaitingInputJobIdsForUser(USER, TENANT);
    expect(managerActive).toContain(streamId);
    expect(managerWaiting).toContain(streamId);
  });

  test('after resume (requires_action -> running, clear pendingAction) it leaves the waiting list', async () => {
    const streamId = 'stream-cow75-resume';
    await jobStore.createJob(streamId, USER, streamId, TENANT);
    await jobStore.transitionStatus(streamId, {
      from: 'running',
      to: 'requires_action',
      patch: { pendingAction: askUserQuestionAction(streamId) },
    });
    expect(await jobStore.getWaitingInputJobIdsByUser(USER, TENANT)).toContain(streamId);

    const resumed = await jobStore.transitionStatus(streamId, {
      from: 'requires_action',
      to: 'running',
      clear: ['pendingAction'],
    });
    expect(resumed).toBe(true);

    const waitingIds = await jobStore.getWaitingInputJobIdsByUser(USER, TENANT);
    expect(waitingIds).toEqual([]);
    // Still an active job, just no longer waiting on input.
    expect(await jobStore.getActiveJobIdsByUser(USER, TENANT)).toContain(streamId);
  });

  test('an expired pendingAction (expiresAt in the past) is excluded from the waiting list', async () => {
    const streamId = 'stream-cow75-expired';
    await jobStore.createJob(streamId, USER, streamId, TENANT);
    await jobStore.transitionStatus(streamId, {
      from: 'running',
      to: 'requires_action',
      patch: {
        pendingAction: askUserQuestionAction(streamId, { expiresAt: Date.now() - 1_000 }),
      },
    });

    const waitingIds = await jobStore.getWaitingInputJobIdsByUser(USER, TENANT);
    expect(waitingIds).not.toContain(streamId);

    const managerWaiting = await manager.getWaitingInputJobIdsForUser(USER, TENANT);
    expect(managerWaiting).not.toContain(streamId);
  });
});
