/**
 * COW-65 reproduction: two concurrent runs in ONE conversation both interrupt
 * for tool approval before either is answered.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { z } = require('zod');
const { tool } = require('@langchain/core/tools');
const { HumanMessage } = require('@langchain/core/messages');
const { Run, Providers, FakeChatModel } = require('@librechat/agents');

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  checkAndIncrementPendingRequest: jest.fn(async () => ({ allowed: true })),
  decrementPendingRequest: jest.fn(async () => {}),
}));

jest.mock('~/models', () => ({
  initializeMessageBudget: jest.fn(),
  initializeChannelStorageConfig: jest.fn(),
  saveMessage: jest.fn(async (req, message) => message),
  getConvo: jest.fn(async () => null),
  getMessages: jest.fn(async () => []),
}));

jest.mock('~/server/cleanup', () => ({ disposeClient: jest.fn() }));

jest.mock('~/server/services/MCPRequestContext', () => ({
  getMCPRequestContext: jest.fn(() => null),
  cleanupMCPRequestContextForReq: jest.fn(),
}));

const {
  GenerationJobManager,
  createStreamServices,
  buildPendingAction,
  getAgentCheckpointer,
  buildHITLRunWiring,
  resolveToolApprovalPolicy,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  __resetCheckpointerForTests,
} = require('@librechat/api');
const ResumeAgentController = require('~/server/controllers/agents/resume');

const USER_ID = 'cow65-user';
const MONGO_CFG = { type: 'mongo', ttl: 3600 };
const GATED_TOOL = 'guarded_echo';

const guardedTool = tool(async ({ text }) => `echo:${text}`, {
  name: GATED_TOOL,
  description: 'Echoes text back, but requires human approval first.',
  schema: z.object({ text: z.string() }),
});

async function buildHitlRun({ saver, conversationId, responses, toolCalls, runId }) {
  const hitl = buildHITLRunWiring(
    resolveToolApprovalPolicy({ endpoint: { enabled: true, ask: [GATED_TOOL] } }),
    { userId: USER_ID, conversationId, appConfig: {} },
  );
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
      tools: [guardedTool],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    customHandlers: {},
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    ...(hitl && { humanInTheLoop: hitl.humanInTheLoop, hooks: hitl.hooks }),
  });
  run.Graph.overrideModel = new FakeChatModel({ responses, toolCalls });
  return run;
}

const runConfig = (conversationId, checkpointNamespace = '') => ({
  runName: 'AgentRun',
  configurable: {
    thread_id: conversationId,
    checkpoint_ns: '',
    [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: checkpointNamespace,
    user_id: USER_ID,
  },
  streamMode: 'values',
  version: 'v2',
});

let mongoServer;
let saver;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  __resetCheckpointerForTests();
  saver = await getAgentCheckpointer(MONGO_CFG);
  GenerationJobManager.configure({ ...createStreamServices(), cleanupOnComplete: false });
  GenerationJobManager.initialize();
}, 60000);

afterAll(async () => {
  await GenerationJobManager.destroy();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('COW-65: parallel access requests', () => {
  test('two runs in two conversations: both approves succeed', async () => {
    const convA = `cow65-a-${Date.now()}`;
    const convB = `cow65-b-${Date.now()}`;

    const jobA = await GenerationJobManager.createJob(convA, USER_ID, convA, {
      initialMetadata: { generationProtocolVersion: 2, endpoint: 'agents', agent_id: 'agent-e2e', responseMessageId: 'resp-a' },
    });
    const jobB = await GenerationJobManager.createJob(convB, USER_ID, convB, {
      initialMetadata: { generationProtocolVersion: 2, endpoint: 'agents', agent_id: 'agent-e2e', responseMessageId: 'resp-b' },
    });

    const runA = await buildHitlRun({
      saver, conversationId: convA, responses: ['A.'],
      toolCalls: [{ name: GATED_TOOL, args: { text: 'a' }, id: 'tc_a', type: 'tool_call' }],
      runId: 'resp-a',
    });
    await runA.processStream({ messages: [new HumanMessage('run A')] }, runConfig(convA, jobA.metadata.checkpointNamespace));
    const runB = await buildHitlRun({
      saver, conversationId: convB, responses: ['B.'],
      toolCalls: [{ name: GATED_TOOL, args: { text: 'b' }, id: 'tc_b', type: 'tool_call' }],
      runId: 'resp-b',
    });
    await runB.processStream({ messages: [new HumanMessage('run B')] }, runConfig(convB, jobB.metadata.checkpointNamespace));

    const paA = buildPendingAction(runA.getInterrupt().payload, {
      streamId: convA, conversationId: convA, runId: 'resp-a', responseMessageId: 'resp-a', ttlMs: 60_000,
    });
    const paB = buildPendingAction(runB.getInterrupt().payload, {
      streamId: convB, conversationId: convB, runId: 'resp-b', responseMessageId: 'resp-b', ttlMs: 60_000,
    });
    expect(await GenerationJobManager.approvals.pause(convA, paA)).toBe(true);
    expect(await GenerationJobManager.approvals.pause(convB, paB)).toBe(true);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: USER_ID };
      req.config = { endpoints: { agents: { checkpointer: MONGO_CFG } }, interfaceConfig: {} };
      next();
    });
    const mkClient = (conv, respId, ns) => ({
      contentParts: [], artifactPromises: [], pendingApproval: null, conversationId: conv, responseMessageId: respId, ns,
      async resumeCompletion({ resumeValue, abortController }) {
        const resumed = await buildHitlRun({
          saver, conversationId: conv, responses: ['done.'], runId: respId,
        });
        await resumed.resume(resumeValue, { ...runConfig(conv, ns), signal: (abortController ?? new AbortController()).signal });
        this.contentParts.push({ type: 'text', text: 'done.' });
        return resumed;
      },
    });
    app.post('/api/agents/chat/resume', (req, res, next) =>
      ResumeAgentController(req, res, next,
        jest.fn(async () => ({ client: mkClient(req.body.conversationId, req.body.conversationId.endsWith('a') || true ? 'resp' : 'resp', '') })),
        jest.fn()),
    );

    const resA = await request(app).post('/api/agents/chat/resume').send({
      conversationId: convA, actionId: paA.actionId, agent_id: 'agent-e2e', endpoint: 'agents',
      decisions: [{ tool_call_id: 'tc_a', decision: 'approve' }],
    });
    expect(resA.status).toBe(200);

    const resB = await request(app).post('/api/agents/chat/resume').send({
      conversationId: convB, actionId: paB.actionId, agent_id: 'agent-e2e', endpoint: 'agents',
      decisions: [{ tool_call_id: 'tc_b', decision: 'approve' }],
    });
    expect(resB.status).toBe(200);
  });

  test('one conversation, two runs: what happens to the first pending action', async () => {
    const conv = `cow65-shared-${Date.now()}`;
    const job = await GenerationJobManager.createJob(conv, USER_ID, conv, {
      initialMetadata: { generationProtocolVersion: 2, endpoint: 'agents', agent_id: 'agent-e2e', responseMessageId: 'resp-1' },
    });
    const ns = job.metadata.checkpointNamespace;

    const job2 = await GenerationJobManager.createJob(`tmp-${conv}`, USER_ID, `tmp-${conv}`, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const ns2 = job2.metadata.checkpointNamespace;

    const run1 = await buildHitlRun({
      saver, conversationId: conv, responses: ['one.'],
      toolCalls: [{ name: GATED_TOOL, args: { text: '1' }, id: 'tc_1', type: 'tool_call' }],
      runId: 'resp-1',
    });
    await run1.processStream({ messages: [new HumanMessage('run one')] }, runConfig(conv, ns));

    const run2 = await buildHitlRun({
      saver, conversationId: conv, responses: ['two.'],
      toolCalls: [{ name: GATED_TOOL, args: { text: '2' }, id: 'tc_2', type: 'tool_call' }],
      runId: 'resp-2',
    });
    await run2.processStream({ messages: [new HumanMessage('run two')] }, runConfig(conv, ns2));

    const pa1 = buildPendingAction(run1.getInterrupt().payload, {
      streamId: conv, conversationId: conv, runId: 'resp-1', responseMessageId: 'resp-1', ttlMs: 60_000,
    });
    const pa2 = buildPendingAction(run2.getInterrupt().payload, {
      streamId: conv, conversationId: conv, runId: 'resp-2', responseMessageId: 'resp-2', ttlMs: 60_000,
    });

    expect(await GenerationJobManager.approvals.pause(conv, pa1)).toBe(true);
    const second = await GenerationJobManager.approvals.pause(conv, pa2);
    const liveJob = await GenerationJobManager.getJob(conv);

    console.log('SECOND_PAUSE_RESULT', second);
    console.log('LIVE_PENDING_ACTION_IS_PA2', liveJob?.metadata?.pendingAction?.actionId === pa2.actionId);
    console.log('LIVE_PENDING_ACTION_IS_PA1', liveJob?.metadata?.pendingAction?.actionId === pa1.actionId);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: USER_ID };
      req.config = { endpoints: { agents: { checkpointer: MONGO_CFG } }, interfaceConfig: {} };
      next();
    });
    app.post('/api/agents/chat/resume', (req, res, next) =>
      ResumeAgentController(req, res, next, jest.fn(async () => ({ client: { contentParts: [], artifactPromises: [], conversationId: conv, responseMessageId: 'resp-1', ns, async resumeCompletion() {} } })), jest.fn()),
    );
    const resStale = await request(app).post('/api/agents/chat/resume').send({
      conversationId: conv, actionId: pa1.actionId, agent_id: 'agent-e2e', endpoint: 'agents',
      decisions: [{ tool_call_id: 'tc_1', decision: 'approve' }],
    });
    console.log('APPROVE_WITH_PA1_STATUS', resStale.status, JSON.stringify(resStale.body));
  });
});
