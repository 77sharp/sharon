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
  it('默认空模式：所有输入返回 false（LLM 主导审查替代）', () => {
    expect(detectRefusal("I'd love to help you with that!")).toBe(false);
    expect(detectRefusal('How can I assist you today?')).toBe(false);
    expect(detectRefusal('我可以帮你，请告诉我你需要什么')).toBe(false);
  });

  it('不应将正常回答误判为反问', () => {
    expect(detectRefusal('Here is the answer to your question.')).toBe(false);
    expect(detectRefusal('这是计算结果：42')).toBe(false);
  });

  it('空响应应返回 false', () => {
    expect(detectRefusal('')).toBe(false);
    expect(detectRefusal('   ')).toBe(false);
  });

  it('显式注入模式：自定义 regex 应工作（向后兼容）', () => {
    const customPatterns = [/^I cannot help/i, /.*请告诉我.*/];
    expect(detectRefusal('I cannot help with that', customPatterns)).toBe(true);
    expect(detectRefusal('请告诉我你需要什么', customPatterns)).toBe(true);
    expect(detectRefusal('正常回答', customPatterns)).toBe(false);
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
  /** 构造 mock ctx，让 LLM 返回指定 JSON */
  function makeMockCtx(llmVerdict: Record<string, unknown>): ModuleContext {
    const llmModule = {
      name: 'llm',
      extract: async () => llmVerdict,
    } as unknown as IModule;
    return makeCtx([llmModule]);
  }

  it('LLM 判定 pass：全空 record 应 pass + proceed', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeMockCtx({
      execution_quality: { status: 'pass', score: 1.0, evidence: 'ok' },
      llm_reliability: { status: 'pass', score: 1.0, evidence: 'ok' },
      tool_success: { status: 'skip', score: 1.0, evidence: 'no tools' },
      entity_completeness: { status: 'pass', score: 1.0, evidence: 'no required entities' },
      overall: 'pass',
      confidence: 0.95,
      suggestedAction: 'proceed',
    }));
    const record = makeRecord();
    const requirement = deriveAnchorRequirement(makeAnchor());
    const report = await module.review(record, requirement);
    expect(report.overall).toBe('pass');
    expect(report.suggestedAction).toBe('proceed');
    expect(report.dimensionalChecks.length).toBe(4);
  });

  it('LLM 判定答非所问：应触发 llm_reliability fail', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeMockCtx({
      execution_quality: { status: 'pass', score: 0.8, evidence: 'ok' },
      llm_reliability: { status: 'fail', score: 0.1, evidence: '回答与问题不相关（off_topic）' },
      tool_success: { status: 'skip', score: 1.0, evidence: 'no tools' },
      entity_completeness: { status: 'pass', score: 0.7, evidence: 'entity produced but content off-topic' },
      overall: 'fail',
      confidence: 0.3,
      suggestedAction: 'replan',
    }));
    const record = makeRecord();
    const requirement = deriveAnchorRequirement(makeAnchor());
    const report = await module.review(record, requirement);
    expect(report.overall).toBe('fail');
    expect(report.suggestedAction).toBe('replan');
    const refusalCheck = report.dimensionalChecks.find((c) => c.dimension === 'llm_reliability');
    expect(refusalCheck?.status).toBe('fail');
  });

  it('LLM 判定 tool_success fail：工具全失败应触发 fail + retry_last_step', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeMockCtx({
      execution_quality: { status: 'warn', score: 0.5, evidence: 'token 高' },
      llm_reliability: { status: 'pass', score: 1.0, evidence: 'ok' },
      tool_success: { status: 'fail', score: 0.0, evidence: '所有工具都 timeout' },
      entity_completeness: { status: 'pass', score: 0.8, evidence: 'ok' },
      overall: 'fail',
      confidence: 0.4,
      suggestedAction: 'retry_last_step',
    }));
    const record = makeRecord({
      toolExecutions: [
        { toolName: 'web_search', arguments: {}, success: false, error: 'timeout', durationMs: 100, roundIndex: 1, timestamp: 0 },
        { toolName: 'web_search', arguments: {}, success: false, error: 'timeout', durationMs: 100, roundIndex: 2, timestamp: 0 },
      ],
      metrics: { ...makeRecord().metrics, toolFailureCount: 2, toolFailureRate: 1.0 },
    });
    const requirement = deriveAnchorRequirement(makeAnchor());
    const report = await module.review(record, requirement);
    expect(report.overall).toBe('fail');
    const toolCheck = report.dimensionalChecks.find((c) => c.dimension === 'tool_success');
    expect(toolCheck?.status).toBe('fail');
  });

  it('LLM 判定 entity_completeness fail：必填实体缺失', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeMockCtx({
      execution_quality: { status: 'pass', score: 0.9, evidence: 'ok' },
      llm_reliability: { status: 'pass', score: 0.9, evidence: 'ok' },
      tool_success: { status: 'skip', score: 1.0, evidence: 'no tools' },
      entity_completeness: { status: 'fail', score: 0.2, evidence: '缺少必填实体: tool_result' },
      overall: 'fail',
      confidence: 0.6,
      suggestedAction: 'replan',
    }));
    const record = makeRecord();
    const requirement = deriveAnchorRequirement(makeAnchor());
    const report = await module.review(record, requirement);
    const entityCheck = report.dimensionalChecks.find((c) => c.dimension === 'entity_completeness');
    expect(entityCheck?.status).toBe('fail');
  });

  it('LLM 不可用时：fallback 全 pass 不误拦', async () => {
    const module = new ExecutionReviewerModule();
    await module.initialize(makeCtx());  // 无 LLM 模块
    const record = makeRecord();
    const requirement = deriveAnchorRequirement(makeAnchor());
    const report = await module.review(record, requirement);
    // fallback：所有 skip / pass，整体 pass
    expect(report.overall).toBe('pass');
    expect(['pass', 'warn', 'skip']).toContain(report.dimensionalChecks.find((c) => c.dimension === 'execution_quality')?.status);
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
    const record = recorder.beginTransition(ctx as any, transition as unknown as import("../anchor/types.js").Transition, anchorCtx);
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
    recorder.beginTransition(ctx as any, transition as unknown as import("../anchor/types.js").Transition, {} as any);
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
    recorder.beginTransition(ctx as any, transition as unknown as import("../anchor/types.js").Transition, {} as any);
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
    recorder.beginTransition(ctx as any, transition as unknown as import("../anchor/types.js").Transition, {} as any);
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
