/**
 * 端到端集成测试：执行路径记录 + 结构化审查（spec execution-record-review）
 *
 * 演示完整流程：
 * 1. 节点生成：构造锚点 + transition（模拟 AnchorPlanner 输出）
 * 2. 路径执行：anchorInnerLoop 4 步（mock LLM + tool）
 * 3. PathExecutionRecorder 记录完整生命周期
 * 4. ExecutionReviewer 审查产出 VerifierReport
 *
 * 目标：验证从 transition 开始到 ExecutionReviewer 报告的端到端数据流
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../src/core/flow-display.js', () => ({
  emitExtensionEvent: vi.fn(),
  setFlowDisplayEmitter: vi.fn(),
  clearFlowDisplayEmitter: vi.fn(),
  emit: vi.fn(),
  showConcept: vi.fn(),
  showStep: vi.fn(),
  showInnerLoopStep: vi.fn(),
  showPhase: vi.fn(),
  isFlowDisplayEnabled: vi.fn(() => false),
  CONCEPTS: {},
  SUBPLANNING_STEPS: {},
}));

import { StepExecutor } from './index.js';
import { anchorInnerLoop } from './workflows/anchor-inner-loop.js';
import { PathExecutionRecorderModule } from '../src/core/modules/path-execution-recorder-module.js';
import { ExecutionReviewerModule } from '../src/core/modules/execution-reviewer-module.js';
import { deriveAnchorRequirement } from '../src/core/anchor/execution-types.js';
import type { WorkflowContext } from './types.js';
import type { AnchorContext, Anchor, DataEntity, Transition } from '../src/core/anchor/types.js';
import type { IModule, ModuleContext } from '../src/core/module-registry.js';

// === 辅助构造函数 ===

function makeEntity(partial: Partial<DataEntity> & { type: DataEntity['type'] }): DataEntity {
  return {
    id: `e-${partial.type}-${Math.random().toString(36).slice(2, 8)}`,
    content: '',
    provenance: { anchorId: 'a-end' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

/** 构造 2 个锚点的 transition 链（模拟 AnchorPlanner 输出） */
function makeTransitionChain(): { anchor: Anchor; transition: Transition } {
  const anchor: Anchor = {
    id: 'a-end',
    name: 'FinalOutputAnchor',
    inputEntities: [
      { type: 'final_output', mustExist: true, description: '最终答案实体' },
    ],
  };

  const transition: Transition = {
    from: 'a-start',
    to: 'a-end',
    name: 'generate-final-output',
    action: async (ctx: AnchorContext) => ctx,
    inputEntity: { type: 'user_input', mustExist: true, description: '用户问题' },
    outputEntity: { type: 'final_output', mustExist: true, description: '生成的最终答案' },
    promptTemplate: '请回答用户问题',
    availableTools: [],
    maxRounds: 3,
    verifiers: [],
  };

  return { anchor, transition };
}

/** 构造 AnchorContext（mock） */
function makeAnchorContext(anchor: Anchor): AnchorContext {
  const user = makeEntity({ type: 'user_input', content: '什么是光合作用？' });
  const stance = makeEntity({ type: 'system_stance', content: { tone: 'friendly' } });
  const intermediate: DataEntity[] = [];
  const inputs: DataEntity[] = [];

  const ctx: Record<string, unknown> = {
    anchor,
    sessionId: 'e2e-session',
    entities: [],
    inputs,
    intermediate,
    userEntity: user,
    systemStanceEntity: stance,
    roundCount: 0,
    addIntermediate: (e: DataEntity) => { intermediate.push(e); },
    setOutput: (e: DataEntity) => { ctx.output = e; },
    getInputEntities: () => inputs,
    getIntermediateEntities: () => intermediate,
    getOutput: () => ctx.output,
    getPreStanceOutput: () => ctx.preStanceOutput ?? ctx.output,
    incrementRound: () => { ctx.roundCount = (ctx.roundCount as number) + 1; },
    resetOutput: () => { ctx.output = undefined; },
    addEntity: (e: DataEntity) => { intermediate.push(e); },
  };
  return ctx as unknown as AnchorContext;
}

interface ApiResponse {
  content?: string;
  toolCalls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
  finishReason?: string;
}

/** 构造 WorkflowContext + 注册 modules */
function makeE2EContext(opts: {
  apiResponses: ApiResponse[];
  recorder: PathExecutionRecorderModule;
  reviewer: ExecutionReviewerModule;
  actx: AnchorContext;
  transition: Transition;
}) {
  const modules = new Map<string, unknown>();
  modules.set('prompt', { name: 'prompt' });

  const buildForAnchor = vi.fn().mockResolvedValue({
    system: 'You are a helpful assistant.',
    messages: [{ role: 'user', content: '什么是光合作用？' }],
  });
  modules.set('context', { name: 'context', buildForAnchor });

  let callIndex = 0;
  const chat = vi.fn().mockImplementation(() => {
    const resp = opts.apiResponses[Math.min(callIndex, opts.apiResponses.length - 1)];
    callIndex++;
    return Promise.resolve({
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: resp.content ?? '',
            ...(resp.toolCalls ? { toolCalls: resp.toolCalls } : {}),
          },
          finishReason: resp.finishReason ?? 'stop',
        },
      ],
    });
  });
  modules.set('api', { name: 'api', getClient: () => ({ chat }) });

  const messages: unknown[] = [];
  modules.set('session', {
    name: 'session',
    getManager: () => ({
      addMessage: (msg: unknown) => { messages.push(msg); },
      id: 'e2e-session',
      getMessages: () => messages,
    }),
  });

  // Stance module
  const apply = vi.fn().mockImplementation((output: DataEntity) => {
    return { ...output, type: 'final_output', summary: `Final: ${output.summary || 'output'}` };
  });
  modules.set('stance', { name: 'stance', apply });

  modules.set('tools', {
    name: 'tools',
    getManager: () => ({
      execute: vi.fn().mockResolvedValue({ success: true, data: 'tool result' }),
      toApiFormat: () => [],
      get: () => undefined,
      getAll: () => [],
    }),
  });

  modules.set('path-execution-recorder', opts.recorder);
  modules.set('execution-reviewer', opts.reviewer);

  return {
    userInput: '什么是光合作用？',
    messages: [],
    sessionMessages: [],
    finalResponse: null,
    roundCount: 0,
    maxRounds: 5,
    hasToolCalls: false,
    isStreaming: false,
    abortSignal: undefined,
    anchorContext: opts.actx,
    transition: opts.transition,
    getModule: ((name: string) => modules.get(name)) as unknown as WorkflowContext['getModule'],
    snapshots: [],
    entityRepository: { _sharedToolCallHistory: new Map(), _sharedToolCallCount: new Map() } as unknown as WorkflowContext['entityRepository'],
    model: 'test-model',
    maxTokens: 4096,
    temperature: 0.7,
    basePrompt: 'You are a helpful assistant.',
    workspaceDir: '',
    toolTimeout: 30000,
    toolMaxRetries: 0,
    memoryEnabled: false,
    executionLog: [],
    checkpoints: [],
    metadata: {},
    emit: vi.fn(),
  } as unknown as WorkflowContext;
}

describe('端到端：节点生成 + 路径执行 + 结构化审查', () => {
  let recorder: PathExecutionRecorderModule;
  let reviewer: ExecutionReviewerModule;

  beforeEach(async () => {
    recorder = new PathExecutionRecorderModule();
    reviewer = new ExecutionReviewerModule();
    const registry = new Map<string, IModule>();
    registry.set(recorder.name, recorder);
    registry.set(reviewer.name, reviewer);
    const moduleContext: ModuleContext = {
      getModule: <T extends IModule>(name: string): T | undefined => registry.get(name) as T | undefined,
      hasModule: (name: string) => registry.has(name),
      config: { workspaceDir: '/tmp' },
    };
    await recorder.initialize(moduleContext);
    await reviewer.initialize(moduleContext);
    recorder.startSession('e2e-session-1');
  });

  it('场景 1：单 transition + LLM 直接回答 → record 含完整 lifecycle + reviewer pass', async () => {
    const { anchor, transition } = makeTransitionChain();
    const actx = makeAnchorContext(anchor);
    const ctx = makeE2EContext({
      apiResponses: [
        { content: '光合作用是植物利用光能将二氧化碳和水转化为葡萄糖的过程。', finishReason: 'stop' },
      ],
      recorder,
      reviewer,
      actx,
      transition,
    });

    // 跑 4 步流程
    const executor = new StepExecutor();
    await executor.execute(anchorInnerLoop, ctx);

    // === 验证 1：recorder 已记录 1 个 record ===
    const records = recorder.getRecords();
    expect(records.length).toBe(1);
    const record = records[0];

    // === 验证 2：record.transition 正确 ===
    expect(record.transition).toEqual({ from: 'a-start', to: 'a-end' });

    // === 验证 3：entityChanges 含 user_input + final_output ===
    const entityTypes = record.entityChanges.map((c) => c.entityType);
    expect(entityTypes).toContain('user_input');
    expect(entityTypes).toContain('final_output');

    // === 验证 4：metrics 计算正确 ===
    expect(record.metrics.totalRounds).toBeGreaterThanOrEqual(1);
    expect(record.metrics.confidence).toBeGreaterThanOrEqual(0.5);
    expect(record.metrics.llmRefusalCount).toBe(0);

    // === 验证 5：llmExchanges 至少 1 条 ===
    expect(record.llmExchanges.length).toBeGreaterThanOrEqual(1);
    const lastExchange = record.llmExchanges[record.llmExchanges.length - 1];
    expect(lastExchange.output.rawContent).toContain('光合作用');
    expect(lastExchange.meta.refusalDetected).toBe(false);

    // === 验证 6：reviewer 基于 record 产出 pass 报告 ===
    const requirement = deriveAnchorRequirement(anchor);
    const report = await reviewer.review(record, requirement);
    expect(report.dimensionalChecks.length).toBe(4);
    expect(['pass', 'warn']).toContain(report.overall);
    expect(['proceed']).toContain(report.suggestedAction);

    // === 验证 7：entity_completeness pass（final_output 已存在） ===
    const entityCheck = report.dimensionalChecks.find((c) => c.dimension === 'entity_completeness');
    expect(entityCheck?.status).toBe('pass');
  });

  it('场景 2：反问式回答 → reviewer 检测 llm_reliability fail', async () => {
    const { anchor, transition } = makeTransitionChain();
    const actx = makeAnchorContext(anchor);
    const ctx = makeE2EContext({
      apiResponses: [
        { content: "I'd love to help you with that! Please provide more details.", finishReason: 'stop' },
      ],
      recorder,
      reviewer,
      actx,
      transition,
    });

    const executor = new StepExecutor();
    await executor.execute(anchorInnerLoop, ctx);

    const records = recorder.getRecords();
    expect(records.length).toBe(1);
    const record = records[0];

    // LLM exchange 应检测到反问
    const lastExchange = record.llmExchanges[record.llmExchanges.length - 1];
    expect(lastExchange.meta.refusalDetected).toBe(true);
    expect(record.metrics.llmRefusalCount).toBeGreaterThanOrEqual(1);

    // reviewer 报告应 fail
    const requirement = deriveAnchorRequirement(anchor);
    const report = await reviewer.review(record, requirement);
    const llmCheck = report.dimensionalChecks.find((c) => c.dimension === 'llm_reliability');
    expect(llmCheck?.status).toBe('fail');
    expect(report.overall).toBe('fail');
    expect(['replan', 'retry_last_step', 'human_review']).toContain(report.suggestedAction);
  });

  it('场景 3：工具调用成功 → record.toolExecutions 完整记录 + tool_success pass', async () => {
    const { anchor, transition } = makeTransitionChain();
    const actx = makeAnchorContext(anchor);
    const ctx = makeE2EContext({
      apiResponses: [
        // 第 1 轮：LLM 决定调用工具
        {
          toolCalls: [{
            id: 'tc-1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"光合作用"}' },
          }],
          finishReason: 'tool_calls',
        },
        // 第 2 轮：拿到工具结果后输出最终答案
        { content: '根据搜索结果，光合作用是植物将光能转化为化学能的过程。', finishReason: 'stop' },
      ],
      recorder,
      reviewer,
      actx,
      transition,
    });

    const executor = new StepExecutor();
    await executor.execute(anchorInnerLoop, ctx);

    const records = recorder.getRecords();
    expect(records.length).toBe(1);
    const record = records[0];

    // === 验证：至少 1 次 LLM 调用 + 1 个 web_search 工具记录 ===
    expect(record.llmExchanges.length).toBeGreaterThanOrEqual(1);
    expect(record.toolExecutions.length).toBeGreaterThanOrEqual(1);
    const webSearchRec = record.toolExecutions.find((t) => t.toolName === 'web_search');
    expect(webSearchRec).toBeDefined();
    expect(webSearchRec?.success).toBe(true);

    // === 验证：tool_success 维度 pass（无失败） ===
    const requirement = deriveAnchorRequirement(anchor);
    const report = await reviewer.review(record, requirement);
    const toolCheck = report.dimensionalChecks.find((c) => c.dimension === 'tool_success');
    expect(toolCheck?.status).toBe('pass');
  });
});
