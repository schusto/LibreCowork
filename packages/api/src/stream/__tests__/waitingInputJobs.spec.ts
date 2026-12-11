/**
 * COW-75: listing jobs a user must act on.
 *
 * `getWaitingInputJobIdsByUser` narrows the active listing to the jobs paused
 * on a live human input (`requires_action` with a non-stale `pendingAction`),
 * so the sidebar can render a distinct "waiting for user input" state.
 *
 * Semantics under test:
 * - a live pause (ask_user_question or tool_approval) is listed;
 * - an expired `pendingAction` (past `expiresAt`) is not;
 * - `requires_action` without a `pendingAction` is not;
 * - a plain running job is not;
 * - resolving the pause (clearing `pendingAction`, back to `running`) removes it.
 */

/** Suppress winston Console transport output (survives jest.resetModules) */
jest.spyOn(console, 'log').mockImplementation();

describe('InMemoryJobStore - waiting-input job listing (COW-75)', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  async function setupStore() {
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const store = new InMemoryJobStore({ ttlAfterComplete: 0 });
    await store.initialize();
    return store;
  }

  function livePause(overrides: Record<string, unknown> = {}) {
    return {
      actionId: 'a1',
      streamId: '',
      createdAt: Date.now(),
      payload: {
        type: 'ask_user_question',
        question: { question: 'Which one?' },
      },
      ...overrides,
    };
  }

  it('lists a job paused on a live pendingAction, and keeps it active too', async () => {
    const store = await setupStore();
    await store.createJob('s1', 'u1', 's1');
    await store.createJob('s2', 'u1', 's2');

    const transitioned = await store.transitionStatus('s1', {
      from: 'running',
      to: 'requires_action',
      patch: { pendingAction: livePause() as never },
    });
    expect(transitioned).toBe(true);

    const waiting = await store.getWaitingInputJobIdsByUser('u1');
    expect(waiting).toEqual(['s1']);

    const active = (await store.getActiveJobIdsByUser('u1')).sort();
    expect(active).toEqual(['s1', 's2']);

    await store.destroy();
  });

  it('excludes a job whose pendingAction has expired', async () => {
    const store = await setupStore();
    await store.createJob('s1', 'u1', 's1');
    await store.transitionStatus('s1', {
      from: 'running',
      to: 'requires_action',
      patch: { pendingAction: livePause({ expiresAt: Date.now() - 1000 }) as never },
    });

    expect(await store.getWaitingInputJobIdsByUser('u1')).toEqual([]);

    await store.destroy();
  });

  it('excludes a requires_action job without a pendingAction', async () => {
    const store = await setupStore();
    await store.createJob('s1', 'u1', 's1');
    await store.transitionStatus('s1', {
      from: 'running',
      to: 'requires_action',
    });

    expect(await store.getWaitingInputJobIdsByUser('u1')).toEqual([]);

    await store.destroy();
  });

  it('excludes a plain running job', async () => {
    const store = await setupStore();
    await store.createJob('s1', 'u1', 's1');

    expect(await store.getWaitingInputJobIdsByUser('u1')).toEqual([]);

    await store.destroy();
  });

  it('drops the job from the waiting list once the pause is resolved', async () => {
    const store = await setupStore();
    await store.createJob('s1', 'u1', 's1');
    await store.transitionStatus('s1', {
      from: 'running',
      to: 'requires_action',
      patch: { pendingAction: livePause() as never },
    });
    expect(await store.getWaitingInputJobIdsByUser('u1')).toEqual(['s1']);

    const resolved = await store.transitionStatus('s1', {
      from: 'requires_action',
      to: 'running',
      clear: ['pendingAction'],
    });
    expect(resolved).toBe(true);

    expect(await store.getWaitingInputJobIdsByUser('u1')).toEqual([]);

    await store.destroy();
  });

  it('honors the accept filter and the user scope', async () => {
    const store = await setupStore();
    await store.createJob('s1', 'u1', 's1');
    await store.createJob('s2', 'u2', 's2');
    for (const streamId of ['s1', 's2']) {
      await store.transitionStatus(streamId, {
        from: 'running',
        to: 'requires_action',
        patch: { pendingAction: livePause() as never },
      });
    }

    expect(await store.getWaitingInputJobIdsByUser('u1')).toEqual(['s1']);
    expect(await store.getWaitingInputJobIdsByUser('u2')).toEqual(['s2']);
    expect(await store.getWaitingInputJobIdsByUser('u1', undefined, () => false)).toEqual([]);
    expect(
      await store.getWaitingInputJobIdsByUser('u1', undefined, (job) => job.status === 'complete'),
    ).toEqual([]);

    await store.destroy();
  });
});
