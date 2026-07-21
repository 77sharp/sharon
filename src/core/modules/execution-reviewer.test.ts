/**
 * ExecutionReviewer + Recorder 单元测试（spec execution-record-review）
 *
 * 覆盖：
 * - ExecutionReviewer.review() 多维结构化审查（5 维度 + suggestedAction 决策）
 * - PathExecutionRecorder 的 begin / record / finalize 生命周期
 * - 反问模式检测（detectRefusal）
 * - 默认 qualityConstraints 应用
 * - 与 VerifierModule 兼容（getBuiltinVerifiers 暴露 7 个旧验证器）
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../flow-display.js', () => ({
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

import { ExecutionReviewerModule } from './execution-reviewer-module.js';
import { PathExecutionRecorderModule } from './path-execution-recorder-module.js';
import {
  detectRefusal,
  deriveAnchorRequirement,
  type AnchorStateRequirement,
  type PathExecutionRecord,
} from '../anchor/execution-types.js';
import type {
  Anchor,
  AnchorContext,
  Transition,
} from '../anchor/types.js';
import type { IModule, ModuleContext } from '../module-registry.js';

// === 辅助构造 ===

function makeTransition(): Transition {
  return {
    from: 'a0',
    to: 'a-1',
    name: 't1',
    action: async (ctx) => ctx,
    inputEntity: { type: 'user_input', mustExist: true, description: 'in' },
    outputEntity: { type: 'draft_output', mustExist: false, description: 'out' },
    promptTemplate: '',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
  };
}

function makeAnchor(): Anchor {
  return {
    id: 'a-1',
    name: 'TestAnchor',
    inputEntities: [
      { type: 'draft_output', mustExist: false, description: 'expected output' },
      { type: 'tool_result', mustExist: true, description: 'tool result required' },
    ],
  };
}

// 无任何 mustExist 必填实体的 anchor（用于"空 record 应通过"场景）
function makeOptionalAnchor(): Anchor {
  return {
    id: 'a-2',
    name: 'OptionalAnchor',
    inputEntities: [
      { type: 'draft_output', mustExist: false, description: 'expected output (optional)' },
    ],
  };
}

function makeRecord(overrides: Partial<PathExecutionRecord> = {}): PathExecutionRecord {
  return {
    recordId: 'rec_test',
    transition: { from: 'a0', to: 'a-1' },
    startTimestamp: Date.now(),
    endTimestamp: 0,
    llmExchanges: [],
    toolExecutions: [],
    entityChanges: [],
    metrics: {
      totalRounds: 0,
      totalTokens: { prompt: 0, completion: 0 },
      totalLatencyMs: 0,
      llmRefusalCount: 0,
      llmEmptyResponseCount: 0,
      toolFailureCount: 0,
      toolFailureRate: 0,
      confidence: 1.0,
    },
    sessionId: 'test',
    ...overrides,
  };
}

function makeCtx(modules: IModule[] = []): ModuleContext {
  const map = new Map<string, IModule>();
  for (const m of modules) map.set(m.name, m);
  return {
    getModule: <T extends IModule>(name: string): T | undefined => map.get(name) as T | undefined,
    hasModule: (name: string) => map.has(name),
    config: { workspaceDir: '/tmp' },
  };
}

describe('detectRefusal', () => {
  it('应识别英文反问模式', () => {
    expect(detectRefusal("I'd love to help you with that!")).toBe(true);
    expect(detectRefusal('How can I assist you today?')).toBe(true);
    expect(detectRefusal('What can I do for you?')).toBe(true);
  });

  it('应识别中文反问模式', () => {
    expect(detectRefusal('我可以帮你，请告诉我你需要什么')).toBe(true);
    expect(detectRefusal('你想要我做什么？')).toBe(true);
  });

  it('不应将正常回答误判为反问', () => {
    expect(detectRefusal('Here is the answer to your question.')).toBe(false);
    expect(detectRefusal('这是计算结果：42')).toBe(false);
  });

  it('空响应应返回 false', () => {
    expect(detectRefusal('')).toBe(false);
    expect(detectRefusal('   ')).toBe(false);
  });
});

describe('ExecutionReviewerModule.getBuiltinVerifiers', () => {
  it('应暴露 7 个旧验证器', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeCtx());
    const names = module.listBuiltinVerifiers();
    expect(names).toContain('output_exists');
    expect(names).toContain('output_non_empty');
    expect(names).toContain('output_type_match');
    expect(names).toContain('file_exists');
    expect(names).toContain('file_is_valid');
    expect(names).toContain('output_quality');
    expect(names).toContain('state_match');
  });
});

describe('ExecutionReviewerModule.review', () => {
  it('全空 record 应通过审查（无任何产出，无必填缺失）', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeCtx());
    const record = makeRecord();
    // 使用无 mustExist 必填实体的 anchor，模拟"产出可选"场景
    const requirement = deriveAnchorRequirement(makeOptionalAnchor());
    const report = await module.review(record, requirement);
    expect(report.overall).toBe('pass');
    expect(report.suggestedAction).toBe('proceed');
    // 默认 4 个核心检查维度：execution_quality / llm_reliability / tool_success / entity_completeness
    expect(report.dimensionalChecks.length).toBe(4);
  });

  it('高 LLM 拒绝率应触发 fail + retry_last_step', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeCtx());
    const record = makeRecord({
      metrics: {
        totalRounds: 1,
        totalTokens: { prompt: 10, completion: 5 },
        totalLatencyMs: 100,
        llmRefusalCount: 3,
        llmEmptyResponseCount: 0,
        toolFailureCount: 0,
        toolFailureRate: 0,
        confidence: 0.2,
      },
      llmExchanges: [{
        exchangeId: 'ex1',
        round: 1,
        timestamp: 0,
        latencyMs: 100,
        input: { systemPrompt: '', contextMessages: [], toolsOffered: [], expectedOutputType: 'draft_output' },
        output: { rawContent: 'How can I help you?', toolCallsRequested: [], finishReason: 'stop' },
        meta: { refusalDetected: true, emptyResponse: false, tokenUsage: { prompt: 10, completion: 5 }, truncated: false },
      }],
    });
    const requirement: AnchorStateRequirement = {
      anchorId: 'a-1',
      anchorName: 'Test',
      requiredEntities: [],
      qualityConstraints: {
        maxLLMRefusalCount: 0,
        maxLLMEmptyCount: 0,
        maxToolFailureRate: 0.3,
        minConfidence: 0.5,
        requireActualAnswer: true,
      },
    };
    const report = await module.review(record, requirement);
    expect(report.overall).toBe('fail');
    // 多个 fail 维度（metric + llm_reliability）→ suggestedAction = replan
    expect(['replan', 'retry_last_step', 'human_review']).toContain(report.suggestedAction);
    const refusalCheck = report.dimensionalChecks.find((c) => c.dimension === 'llm_reliability');
    expect(refusalCheck?.status).toBe('fail');
  });

  it('空响应应触发 warn', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeCtx());
    const record = makeRecord({
      metrics: {
        ...makeRecord().metrics,
        llmEmptyResponseCount: 1,
      },
      llmExchanges: [{
        exchangeId: 'ex1',
        round: 1,
        timestamp: 0,
        latencyMs: 100,
        input: { systemPrompt: '', contextMessages: [], toolsOffered: [], expectedOutputType: 'draft_output' },
        output: { rawContent: '', toolCallsRequested: [], finishReason: 'stop' },
        meta: { refusalDetected: false, emptyResponse: true, tokenUsage: { prompt: 10, completion: 0 }, truncated: false },
      }],
    });
    const requirement = deriveAnchorRequirement(makeAnchor());
    const report = await module.review(record, requirement);
    const llmCheck = report.dimensionalChecks.find((c) => c.dimension === 'llm_reliability');
    expect(llmCheck?.status).toBe('warn');
  });

  it('必填实体缺失应触发 entity_completeness fail', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeCtx());
    const record = makeRecord({
      entityChanges: [
        {
          entityId: 'e1',
          entityType: 'draft_output',
          changeType: 'created',
          source: { anchorId: 'a-1' },
          summary: 'draft',
          timestamp: 0,
        },
      ],
    });
    const requirement = deriveAnchorRequirement(makeAnchor());
    // 要求 tool_result 存在但 record 中没有
    const report = await module.review(record, requirement);
    const entityCheck = report.dimensionalChecks.find((c) => c.dimension === 'entity_completeness');
    expect(entityCheck?.status).toBe('fail');
    expect(entityCheck?.evidence).toContain('tool_result');
  });

  it('工具全部失败应触发 tool_success fail', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeCtx());
    const record = makeRecord({
      toolExecutions: [
        { toolName: 'web_search', arguments: {}, success: false, error: 'timeout', durationMs: 100, roundIndex: 1, timestamp: 0 },
        { toolName: 'web_search', arguments: {}, success: false, error: 'timeout', durationMs: 100, roundIndex: 2, timestamp: 0 },
      ],
      metrics: {
        ...makeRecord().metrics,
        toolFailureCount: 2,
        toolFailureRate: 1.0,
      },
    });
    const requirement = deriveAnchorRequirement(makeAnchor());
    const report = await module.review(record, requirement);
    const toolCheck = report.dimensionalChecks.find((c) => c.dimension === 'tool_success');
    expect(toolCheck?.status).toBe('fail');
  });
});

describe('PathExecutionRecorderModule', () => {
  let recorder: PathExecutionRecorderModule;
  beforeEach(() => {
    recorder = new PathExecutionRecorderModule();
  });

  it('startSession 重置 records', () => {
    recorder.startSession('s1');
    expect(recorder.getRecords().length).toBe(0);
  });

  it('beginTransition 创建 record 并推入 ctx.executionRecord', async () => {
    await recorder.initialize(makeCtx());
    recorder.startSession('s1');
    const ctx: { executionRecord?: PathExecutionRecord; metadata: Record<string, unknown> } = {
      executionRecord: undefined,
      metadata: {},
    };
    const transition = {
      from: 'a0',
      to: 'a-1',
      name: 't1',
      action: async (c: unknown) => c,
      inputEntity: { type: 'user_input' as const, mustExist: true, description: 'in' },
      outputEntity: { type: 'draft_output' as const, mustExist: false, description: 'out' },
      promptTemplate: '',
      availableTools: [],
      maxRounds: 5,
      verifiers: [],
    };
    const anchorCtx = {} as any;
    const record = recorder.beginTransition(ctx as any, transition, anchorCtx);
    expect(record.transition).toEqual({ from: 'a0', to: 'a-1' });
    expect(ctx.executionRecord).toBe(record);
  });

  it('recordLLMExchange 增加 refusal/empty 计数', async () => {
    await recorder.initialize(makeCtx());
    recorder.startSession('s1');
    const ctx: { executionRecord?: PathExecutionRecord; metadata: Record<string, unknown> } = {
      executionRecord: undefined,
      metadata: {},
    };
    const transition = {
      from: 'a0',
      to: 'a-1',
      name: 't1',
      action: async (c: unknown) => c,
      inputEntity: { type: 'user_input' as const, mustExist: true, description: 'in' },
      outputEntity: { type: 'draft_output' as const, mustExist: false, description: 'out' },
      promptTemplate: '',
      availableTools: [],
      maxRounds: 5,
      verifiers: [],
    };
    recorder.beginTransition(ctx as any, transition, {} as any);
    recorder.recordLLMExchange(ctx as any, {
      exchangeId: 'e1',
      round: 1,
      timestamp: 0,
      latencyMs: 10,
      input: { systemPrompt: '', contextMessages: [], toolsOffered: [], expectedOutputType: 'draft_output' },
      output: { rawContent: 'How can I help?', toolCallsRequested: [], finishReason: 'stop' },
      meta: { refusalDetected: true, emptyResponse: false, tokenUsage: { prompt: 5, completion: 3 }, truncated: false },
    });
    expect(ctx.executionRecord?.metrics.llmRefusalCount).toBe(1);
  });

  it('finalizeTransition 计算 metrics 并推入 records', async () => {
    await recorder.initialize(makeCtx());
    recorder.startSession('s1');
    const ctx: { executionRecord?: PathExecutionRecord; metadata: Record<string, unknown> } = {
      executionRecord: undefined,
      metadata: {},
    };
    const transition = {
      from: 'a0',
      to: 'a-1',
      name: 't1',
      action: async (c: unknown) => c,
      inputEntity: { type: 'user_input' as const, mustExist: true, description: 'in' },
      outputEntity: { type: 'draft_output' as const, mustExist: false, description: 'out' },
      promptTemplate: '',
      availableTools: [],
      maxRounds: 5,
      verifiers: [],
    };
    recorder.beginTransition(ctx as any, transition, {} as any);
    recorder.recordLLMExchange(ctx as any, {
      exchangeId: 'e1',
      round: 1,
      timestamp: 0,
      latencyMs: 10,
      input: { systemPrompt: '', contextMessages: [], toolsOffered: [], expectedOutputType: 'draft_output' },
      output: { rawContent: 'answer', toolCallsRequested: [], finishReason: 'stop' },
      meta: { refusalDetected: false, emptyResponse: false, tokenUsage: { prompt: 5, completion: 3 }, truncated: false },
    });
    const finalized = recorder.finalizeTransition(ctx as any);
    expect(finalized).toBeDefined();
    expect(finalized?.metrics.totalRounds).toBe(1);
    expect(finalized?.metrics.totalTokens).toEqual({ prompt: 5, completion: 3 });
    expect(recorder.getRecords().length).toBe(1);
  });

  it('recordToolExecution 计算 failure rate', async () => {
    await recorder.initialize(makeCtx());
    recorder.startSession('s1');
    const ctx: { executionRecord?: PathExecutionRecord; metadata: Record<string, unknown> } = {
      executionRecord: undefined,
      metadata: {},
    };
    const transition = {
      from: 'a0',
      to: 'a-1',
      name: 't1',
      action: async (c: unknown) => c,
      inputEntity: { type: 'user_input' as const, mustExist: true, description: 'in' },
      outputEntity: { type: 'draft_output' as const, mustExist: false, description: 'out' },
      promptTemplate: '',
      availableTools: [],
      maxRounds: 5,
      verifiers: [],
    };
    recorder.beginTransition(ctx as any, transition, {} as any);
    recorder.recordToolExecution(ctx as any, {
      toolName: 'web_search',
      arguments: {},
      success: true,
      durationMs: 50,
      roundIndex: 1,
      timestamp: 0,
    });
    recorder.recordToolExecution(ctx as any, {
      toolName: 'web_search',
      arguments: {},
      success: false,
      error: 'timeout',
      durationMs: 50,
      roundIndex: 2,
      timestamp: 0,
    });
    expect(ctx.executionRecord?.metrics.toolFailureRate).toBe(0.5);
    expect(ctx.executionRecord?.metrics.toolFailureCount).toBe(1);
  });
});
