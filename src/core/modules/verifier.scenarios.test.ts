/**
 * VerifierModule 场景测试（S31-S38）
 *
 * 覆盖 output_type_match 验证器的三层命中逻辑（intermediate / preStanceOutput / output）、
 * state_match 验证器、多验证器短路、空验证器列表。
 *
 * Mock 策略：
 * - mock '../flow-display.js' 的 emitExtensionEvent 以捕获 hitSource
 * - 构造内存 AnchorContext mock，可控 getIntermediateEntities/getPreStanceOutput/getOutput
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock flow-display 以捕获 emitExtensionEvent 调用（含 hitSource）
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

import { emitExtensionEvent } from '../flow-display.js';
import { VerifierModule } from './verifier-module.js';
import type {
  AnchorContext,
  DataEntity,
  Anchor,
  Transition,
} from '../anchor/types.js';

// === 辅助构造函数 ===

function makeEntity(
  partial: Partial<DataEntity> & { type: DataEntity['type'] },
): DataEntity {
  return {
    id: `e-${partial.type}-${Math.random().toString(36).slice(2, 8)}`,
    content: '',
    provenance: { anchorId: 'test-anchor' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

function makeMockCtx(opts: {
  intermediate?: DataEntity[];
  output?: DataEntity;
  preStanceOutput?: DataEntity;
  inputs?: DataEntity[];
  anchor?: Anchor;
  transition?: Transition;
}): AnchorContext {
  const intermediate = opts.intermediate ?? [];
  const inputs = opts.inputs ?? [];
  const output = opts.output;
  // preStanceOutput 显式控制：如果传入 undefined 则 getPreStanceOutput 返回 undefined
  // 如果未传入（key 不存在），则回退到 output
  const hasPreStanceKey = 'preStanceOutput' in opts;
  const preStanceOutput = opts.preStanceOutput;

  const ctx: Partial<AnchorContext> = {
    anchor: opts.anchor ?? { id: 'a-1', name: 'test', inputEntities: [] },
    sessionId: 's-1',
    entities: [...inputs, ...intermediate],
    inputs,
    intermediate,
    output,
    preStanceOutput: hasPreStanceKey ? preStanceOutput : output,
    userEntity: makeEntity({ type: 'user_input' }),
    systemStanceEntity: makeEntity({ type: 'system_stance' }),
    roundCount: 0,
    transition: opts.transition,
    addIntermediate: vi.fn(),
    setOutput: vi.fn(),
    getInputEntities: vi.fn(() => inputs),
    getIntermediateEntities: vi.fn(() => intermediate),
    getOutput: vi.fn(() => output),
    getPreStanceOutput: vi.fn(() =>
      hasPreStanceKey ? preStanceOutput : output,
    ),
    incrementRound: vi.fn(),
    resetOutput: vi.fn(),
    addEntity: vi.fn(),
  };
  return ctx as AnchorContext;
}

function makeMockModuleCtx(): {
  getModule: ReturnType<typeof vi.fn>;
  hasModule: ReturnType<typeof vi.fn>;
  config: Record<string, unknown>;
} {
  return {
    getModule: vi.fn(() => undefined),
    hasModule: vi.fn(() => false),
    config: { workspaceDir: '' },
  };
}

function makeTransition(outputType: string): Transition {
  return {
    from: 'a-1',
    to: 'a-2',
    name: 't-1',
    action: async (ctx) => ctx,
    inputEntity: { type: 'user_input', mustExist: true, description: 'input' },
    outputEntity: {
      type: outputType as DataEntity['type'],
      mustExist: false,
      description: 'output',
    },
    promptTemplate: '',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
  };
}

// === 测试 ===

describe('VerifierModule 场景测试 (S31-S38)', () => {
  let verifier: VerifierModule;

  beforeEach(() => {
    vi.clearAllMocks();
    verifier = new VerifierModule();
    verifier.initialize(makeMockModuleCtx() as any);
  });

  it('S31: output_type_match 通过（intermediate 命中）', async () => {
    const draftEntity = makeEntity({ type: 'draft_output', content: 'draft' });
    const ctx = makeMockCtx({
      intermediate: [draftEntity],
      // output 和 preStanceOutput 都不存在
      transition: makeTransition('draft_output'),
    });

    const result = await verifier.verify(['output_type_match'], ctx);

    expect(result.valid).toBe(true);
    // 检查 emitExtensionEvent 调用中的 hitSource
    const calls = vi.mocked(emitExtensionEvent).mock.calls;
    const verifierCall = calls.find(
      ([type]) => type === 'verifier_decision',
    );
    expect(verifierCall).toBeDefined();
    expect((verifierCall![1] as any).hitSource).toBe('intermediate');
  });

  it('S32: output_type_match 通过（preStanceOutput 命中）', async () => {
    const preStance = makeEntity({ type: 'draft_output', content: 'pre' });
    const ctx = makeMockCtx({
      intermediate: [],
      preStanceOutput: preStance,
      output: makeEntity({ type: 'final_output', content: 'final' }),
      transition: makeTransition('draft_output'),
    });

    const result = await verifier.verify(['output_type_match'], ctx);

    expect(result.valid).toBe(true);
    const calls = vi.mocked(emitExtensionEvent).mock.calls;
    const verifierCall = calls.find(
      ([type]) => type === 'verifier_decision',
    );
    expect(verifierCall).toBeDefined();
    expect((verifierCall![1] as any).hitSource).toBe('preStanceOutput');
  });

  it('S33: output_type_match 通过（output 命中）', async () => {
    // preStanceOutput 显式为 undefined，让 emitVerifierDecision 走 output 兜底
    const ctx = makeMockCtx({
      intermediate: [],
      preStanceOutput: undefined,
      output: makeEntity({ type: 'draft_output', content: 'out' }),
      transition: makeTransition('draft_output'),
    });

    const result = await verifier.verify(['output_type_match'], ctx);

    expect(result.valid).toBe(true);
    const calls = vi.mocked(emitExtensionEvent).mock.calls;
    const verifierCall = calls.find(
      ([type]) => type === 'verifier_decision',
    );
    expect(verifierCall).toBeDefined();
    expect((verifierCall![1] as any).hitSource).toBe('output');
  });

  it('S34: output_type_match 失败', async () => {
    // 三层都无匹配：intermediate 空，preStanceOutput 类型不匹配
    const ctx = makeMockCtx({
      intermediate: [],
      preStanceOutput: makeEntity({ type: 'tool_result', content: 'tool' }),
      output: makeEntity({ type: 'tool_result', content: 'tool' }),
      transition: makeTransition('draft_output'),
    });

    const result = await verifier.verify(['output_type_match'], ctx);

    expect(result.valid).toBe(false);
    expect(result.reason).toBeDefined();
    // reason 包含类型信息
    expect(result.reason).toContain('draft_output');
  });

  it('S35: state_match 通过', async () => {
    const userEntity = makeEntity({ type: 'user_input', content: 'hi' });
    const anchor: Anchor = {
      id: 'a-1',
      name: 'test',
      inputEntities: [
        { type: 'user_input', mustExist: true, description: 'user input' },
      ],
    };
    const ctx = makeMockCtx({
      inputs: [userEntity],
      intermediate: [],
      anchor,
    });

    const result = await verifier.verify(['state_match'], ctx);

    expect(result.valid).toBe(true);
  });

  it('S36: state_match 失败（缺少 mustExist 实体）', async () => {
    const userEntity = makeEntity({ type: 'user_input', content: 'hi' });
    const anchor: Anchor = {
      id: 'a-1',
      name: 'test',
      inputEntities: [
        { type: 'user_input', mustExist: true, description: 'user input' },
        { type: 'file', mustExist: true, description: 'required file' },
      ],
    };
    const ctx = makeMockCtx({
      inputs: [userEntity],
      intermediate: [],
      anchor,
    });

    const result = await verifier.verify(['state_match'], ctx);

    expect(result.valid).toBe(false);
    expect(result.reason).toContain('file');
  });

  it('S37: 多验证器第一个失败时短路返回', async () => {
    // output_type_match 会失败（无匹配实体）
    // state_match 会通过（有 user_input）
    // 但 state_match 不应被执行
    const userEntity = makeEntity({ type: 'user_input', content: 'hi' });
    const anchor: Anchor = {
      id: 'a-1',
      name: 'test',
      inputEntities: [
        { type: 'user_input', mustExist: true, description: 'user input' },
      ],
    };

    // 用 spy 覆盖 state_match 验证器
    const stateMatchSpy = vi.fn().mockReturnValue({ valid: true });
    verifier.register({
      name: 'state_match',
      description: 'spy',
      verify: stateMatchSpy,
    });

    const ctx = makeMockCtx({
      inputs: [userEntity],
      intermediate: [],
      anchor,
      transition: makeTransition('draft_output'),
    });

    const result = await verifier.verify(
      ['output_type_match', 'state_match'],
      ctx,
    );

    // output_type_match 失败（无 draft_output 实体）
    expect(result.valid).toBe(false);
    // state_match 未被执行（短路）
    expect(stateMatchSpy).not.toHaveBeenCalled();
  });

  it('S38: 空验证器列表直接返回 valid=true', async () => {
    const ctx = makeMockCtx({});

    const result = await verifier.verify([], ctx);

    expect(result.valid).toBe(true);
  });
});
