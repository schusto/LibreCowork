/**
 * [cowork-patch] Same Option A guarantees, exercised through the CJS entry
 * (`dist/cjs/run.cjs`) — the entry the production backend actually loads
 * (`require('@librechat/agents')` from CJS resolves to dist/cjs/main.cjs;
 * verified with require.resolve). The ESM twin lives in
 * stopBudgetExhaustion.spec.js.
 *
 * jest's transformIgnorePatterns already transpiles @librechat/agents, so
 * this spec goes through the same module the server loads at runtime.
 */
const { HumanMessage } = require('@langchain/core/messages');
const { Run, Providers, FakeChatModel, HookRegistry } = require('@librechat/agents');

const BUDGET_EXHAUSTED = 'continuation_budget_exhausted';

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

describe('Stop-budget exhaustion via CJS entry [cowork-patch Option A]', () => {
  it('exhaustion finalizes cleanly with the marker (CJS)', async () => {
    const run = await buildRun({
      runId: 'cjs-budget-a',
      maxStopContinuations: 1,
      responses: ['First segment.', 'Second segment.'],
    });
    const registry = new HookRegistry();
    registry.register('Stop', {
      hooks: [
        async () => ({
          decision: 'block',
          reason: 'outstanding work',
          additionalContext: 'Please finish the outstanding work.',
        }),
      ],
    });
    let failureFired = false;
    registry.register('StopFailure', { hooks: [async () => { failureFired = true; return {}; }] });
    run.hookRegistry = registry;

    await expect(
      run.processStream({ messages: [new HumanMessage('hi')] }, streamConfig('cjs-thread-a')),
    ).resolves.toBeDefined();

    expect(run.getHaltReason()).toBe(BUDGET_EXHAUSTED);
    expect(failureFired).toBe(false);
  });

  it('strict opt-in still throws (CJS)', async () => {
    const run = await buildRun({
      runId: 'cjs-budget-c',
      maxStopContinuations: 1,
      onStopBudgetExhausted: 'throw',
      responses: ['First segment.', 'Second segment.'],
    });
    const registry = new HookRegistry();
    registry.register('Stop', {
      hooks: [
        async () => ({
          decision: 'block',
          reason: 'outstanding work',
          additionalContext: 'Please finish the outstanding work.',
        }),
      ],
    });
    run.hookRegistry = registry;

    await expect(
      run.processStream({ messages: [new HumanMessage('hi')] }, streamConfig('cjs-thread-c')),
    ).rejects.toThrow(/terminal continuation budget was exhausted/);
  });
});