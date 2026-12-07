/**
 * [cowork-patch] Option A: Stop-hook continuation budget exhaustion must
 * finalize the current segment gracefully by default, with an observable
 * marker, and keep the stock throw behind an explicit opt-in.
 *
 * Patch under test: node_modules/@librechat/agents/dist/{esm,cjs}/run.mjs
 * (throw site ~L828 in stock 4.2.7). Reference:
 * docs/proposals/upstream-stop-hook-budget-issue.md
 *
 * Cases:
 *   (a) exhaustion + pending block with injectable content -> clean finalize,
 *       getHaltReason() === 'continuation_budget_exhausted', no throw.
 *   (b) well-behaved hook deferring at zero budget -> unchanged stock behavior.
 *   (c) onStopBudgetExhausted: 'throw' -> stock Error + StopFailure dispatch.
 *   (d) StopFinalize-merge path (Stop deferred, StopFinalize blocks with
 *       injectable content at zero budget) -> finalize, not throw.
 */
const { HumanMessage } = require('@langchain/core/messages');
const { Run, Providers, FakeChatModel, HookRegistry } = require('@librechat/agents');

const BUDGET_EXHAUSTED = 'continuation_budget_exhausted';

/** Build a real Run with a scripted fake model; no checkpointer (the throw
 *  site is checkpointer-independent — it runs before resolveCompletedSegmentConfig). */
async function buildRun({ runId, maxStopContinuations, onStopBudgetExhausted, responses }) {
  const run = await Run.create({
    runId,
    graphConfig: {
      type: 'standard',
      llmConfig: {
        provider: Providers.OPENAI,
        model: 'gpt-4o-mini',
        streaming: true,
        streamUsage: false,
      },
      instructions: 'You are a helpful assistant.',
      tools: [],
    },
    returnContent: true,
    customHandlers: {},
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    ...(maxStopContinuations != null && { maxStopContinuations }),
    ...(onStopBudgetExhausted != null && { onStopBudgetExhausted }),
  });
  run.Graph.overrideModel = new FakeChatModel({ responses });
  return run;
}

const streamConfig = (threadId) => ({
  runName: 'AgentRun',
  configurable: { thread_id: threadId },
  streamMode: 'values',
  version: 'v2',
});

/** A Stop hook that ALWAYS blocks with injectable content, regardless of the
 *  remaining budget — the misbehaving hook the stock SDK kills the run for. */
function alwaysBlockingStopHook(spy) {
  return async (input) => {
    if (spy) spy(input);
    return {
      decision: 'block',
      reason: 'outstanding work',
      additionalContext: 'Please finish the outstanding work.',
    };
  };
}

describe('Stop-hook continuation budget exhaustion [cowork-patch Option A]', () => {
  it('(a) exhausts budget with pending injectable block: finalizes cleanly with observable marker', async () => {
    // Budget of 1: visit 1 blocks and is admitted (count 0 < 1), visit 2
    // blocks at count 1 >= 1 — the exhaustion case.
    const run = await buildRun({
      runId: 'budget-a',
      maxStopContinuations: 1,
      responses: ['First segment.', 'Second segment.'],
    });
    const registry = new HookRegistry();
    const stopInputs = [];
    registry.register('Stop', { hooks: [alwaysBlockingStopHook((i) => stopInputs.push(i))] });
    let failureFired = false;
    registry.register('StopFailure', { hooks: [async () => { failureFired = true; return {}; }] });
    run.hookRegistry = registry;

    await expect(
      run.processStream({ messages: [new HumanMessage('hi')] }, streamConfig('thread-a')),
    ).resolves.toBeDefined();

    expect(run.getHaltReason()).toBe(BUDGET_EXHAUSTED);
    expect(failureFired).toBe(false);
    // The hook saw the budget go to zero on its last call.
    expect(stopInputs.at(-1).continuationBudgetRemaining).toBe(0);
    expect(stopInputs).toHaveLength(2);
  });

  it('(b) well-behaved hook deferring at zero budget: unchanged clean completion', async () => {
    const run = await buildRun({
      runId: 'budget-b',
      maxStopContinuations: 1,
      responses: ['First segment.', 'Second segment.'],
    });
    const registry = new HookRegistry();
    const stopInputs = [];
    registry.register('Stop', {
      hooks: [
        async (input) => {
          stopInputs.push(input);
          // Exactly what harnessSupervisor's stall-recovery hook does:
          if (
            typeof input?.continuationBudgetRemaining === 'number' &&
            input.continuationBudgetRemaining <= 0
          ) {
            return {};
          }
          return {
            decision: 'block',
            reason: 'outstanding work',
            additionalContext: 'Please finish the outstanding work.',
          };
        },
      ],
    });
    let failureFired = false;
    registry.register('StopFailure', { hooks: [async () => { failureFired = true; return {}; }] });
    run.hookRegistry = registry;

    await expect(
      run.processStream({ messages: [new HumanMessage('hi')] }, streamConfig('thread-b')),
    ).resolves.toBeDefined();

    // Stock behavior: natural completion, no halt marker, no failure.
    expect(run.getHaltReason()).toBeUndefined();
    expect(failureFired).toBe(false);
    expect(stopInputs.at(-1).continuationBudgetRemaining).toBe(0);
  });

  it('(c) opt-in strict mode: stock throw still occurs and StopFailure fires', async () => {
    const run = await buildRun({
      runId: 'budget-c',
      maxStopContinuations: 1,
      onStopBudgetExhausted: 'throw',
      responses: ['First segment.', 'Second segment.'],
    });
    const registry = new HookRegistry();
    registry.register('Stop', { hooks: [alwaysBlockingStopHook()] });
    const failureErrors = [];
    registry.register('StopFailure', {
      hooks: [async (input) => { failureErrors.push(input.error); return {}; }],
    });
    run.hookRegistry = registry;

    await expect(
      run.processStream({ messages: [new HumanMessage('hi')] }, streamConfig('thread-c')),
    ).rejects.toThrow(
      'Stop hook attempted to inject messages after the terminal continuation budget was exhausted.',
    );
    expect(failureErrors).toHaveLength(1);
    expect(failureErrors[0]).toMatch(/terminal continuation budget was exhausted/);
  });

  it('(d) StopFinalize-merge path: Stop deferred, StopFinalize blocks at zero budget -> finalize, not throw', async () => {
    const run = await buildRun({
      runId: 'budget-d',
      maxStopContinuations: 0, // terminal from the start: budget already 0 on first Stop
      responses: ['Only segment.'],
    });
    const registry = new HookRegistry();
    // Well-behaved Stop hook: defers at zero budget (the production shape).
    registry.register('Stop', {
      hooks: [async (input) => (input.continuationBudgetRemaining <= 0 ? {} : {
        decision: 'block',
        additionalContext: 'keep going',
      })],
    });
    // Misbehaving StopFinalize: blocks with injectable content even though
    // the Stop hook deferred. Stock 4.2.7 merges this into the same gate and
    // throws; the patch must finalize instead.
    const finalizeInputs = [];
    registry.register('StopFinalize', {
      hooks: [
        async (input) => {
          finalizeInputs.push(input);
          return {
            decision: 'block',
            reason: 'finalize wants more',
            additionalContext: 'One more thing from the finalizer.',
          };
        },
      ],
    });
    let failureFired = false;
    registry.register('StopFailure', { hooks: [async () => { failureFired = true; return {}; }] });
    run.hookRegistry = registry;

    await expect(
      run.processStream({ messages: [new HumanMessage('hi')] }, streamConfig('thread-d')),
    ).resolves.toBeDefined();

    expect(run.getHaltReason()).toBe(BUDGET_EXHAUSTED);
    expect(failureFired).toBe(false);
    // Two StopFinalize dispatches: the stock post-Stop one (budget 0) whose
    // block merged into the gate, then the patch's terminal-admission one
    // (continuationPrevented: true). Both saw the zero-budget state.
    expect(finalizeInputs).toHaveLength(2);
    expect(finalizeInputs.every((i) => i.continuationBudgetRemaining === 0)).toBe(true);
    expect(finalizeInputs.at(-1).continuationPrevented).toBe(true);
  });

  it('(a2) finalize dispatch reaches a registered StopFinalize hook with continuationPrevented: true', async () => {
    const run = await buildRun({
      runId: 'budget-a2',
      maxStopContinuations: 1,
      responses: ['First segment.', 'Second segment.'],
    });
    const registry = new HookRegistry();
    registry.register('Stop', { hooks: [alwaysBlockingStopHook()] });
    const finalizeInputs = [];
    registry.register('StopFinalize', {
      hooks: [async (input) => { finalizeInputs.push(input); return {}; }],
    });
    run.hookRegistry = registry;

    await run.processStream({ messages: [new HumanMessage('hi')] }, streamConfig('thread-a2'));

    expect(run.getHaltReason()).toBe(BUDGET_EXHAUSTED);
    // Two dispatches: the normal post-Stop StopFinalize (budget 0, planned
    // false because the merge gate then hits exhaustion) and the patch's
    // terminal-admission dispatch. Both must report prevented/exhausted truthfully.
    expect(finalizeInputs.length).toBeGreaterThanOrEqual(1);
    const terminal = finalizeInputs.find((i) => i.continuationPrevented === true);
    expect(terminal).toBeDefined();
    expect(terminal.continuationBudgetRemaining).toBe(0);
  });
});