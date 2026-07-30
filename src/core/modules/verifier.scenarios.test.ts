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
  userEntity?: DataEntity;
  previousUserEntity?: DataEntity;
}): AnchorContext {
  const intermediate = opts.intermediate ?? [];
  const inputs = opts.inputs ?? [];
  const output = opts.output;
  // preStanceOutput 显式控制：如果传入 undefined 则 getPreStanceOutput 返回 undefined
  // 如果未传入（key 不存在），则回退到 output
  const hasPreStanceKey = 'preStanceOutput' in opts;
  const preStanceOutput = opts.preStanceOutput;
  // userEntity：显式传入时使用传入值；否则使用默认 user_entity 占位
  const userEntity = opts.userEntity ?? makeEntity({ type: 'user_entity' });

  const ctx: Partial<AnchorContext> = {
    anchor: opts.anchor ?? { id: 'a-1', name: 'test', inputEntities: [] },
    sessionId: 's-1',
    entities: [...inputs, ...intermediate],
    inputs,
    intermediate,
    output,
    preStanceOutput: hasPreStanceKey ? preStanceOutput : output,
    userEntity,
    previousUserEntity: opts.previousUserEntity,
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

  // user_entity_diff：LLM 验证锚点执行前后 user_entity 状态差异
  // 理念 10：自然语言任务成功 = 用户实体前后状态差异推进
  describe('user_entity_diff (理念 10)', () => {
    it('S39: 无 previousUserEntity 时跳过验证（首次任务/快照关闭）', async () => {
      const userEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'hi', inputHistory: [], currentIntent: 'hi' },
      });
      const ctx = makeMockCtx({
        userEntity,
        // previousUserEntity 缺省
      });

      const result = await verifier.verify(['user_entity_diff'], ctx);
      expect(result.valid).toBe(true);
    });

    it('S40: userEntity.type !== user_entity 时跳过（非自然语言任务）', async () => {
      const notUserEntity = makeEntity({ type: 'system_stance' });
      const prevUserEntity = makeEntity({ type: 'user_entity' });
      const ctx = makeMockCtx({
        userEntity: notUserEntity,
        previousUserEntity: prevUserEntity,
      });

      const result = await verifier.verify(['user_entity_diff'], ctx);
      expect(result.valid).toBe(true);
    });

    it('S41: LLM 不可用时静默跳过', async () => {
      const userEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'hi', inputHistory: [{ text: 'hi', at: 1 }], currentIntent: 'hi' },
      });
      const prevUserEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'old', inputHistory: [], currentIntent: 'old' },
      });
      // 没有注入 LLM module（verifier module 的 ctx.getModule 返回 undefined）
      const ctx = makeMockCtx({
        userEntity,
        previousUserEntity: prevUserEntity,
      });

      const result = await verifier.verify(['user_entity_diff'], ctx);
      expect(result.valid).toBe(true);
    });

    it('S42: LLM 返回 valid=true 时通过', async () => {
      // 注入 LLM module mock
      const llmExtract = vi.fn().mockResolvedValue({ valid: true });
      // 重新初始化 verifier module 并注入 LLM
      verifier = new VerifierModule();
      await verifier.initialize({
        config: {},
        getModule: (name: string) => {
          if (name === 'llm') return { extract: llmExtract } as unknown;
          return undefined;
        },
      } as unknown as Parameters<typeof verifier.initialize>[0]);

      const userEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'new', inputHistory: [{ text: 'new', at: 2 }], currentIntent: 'new' },
      });
      const prevUserEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'old', inputHistory: [], currentIntent: 'old' },
      });
      const ctx = makeMockCtx({
        userEntity,
        previousUserEntity: prevUserEntity,
      });

      const result = await verifier.verify(['user_entity_diff'], ctx);
      expect(result.valid).toBe(true);
      expect(llmExtract).toHaveBeenCalledTimes(1);
    });

    it('S43: LLM 返回 valid=false 时验证失败并附带原因', async () => {
      const llmExtract = vi.fn().mockResolvedValue({ valid: false, reason: 'user entity unchanged' });
      verifier = new VerifierModule();
      await verifier.initialize({
        config: {},
        getModule: (name: string) => {
          if (name === 'llm') return { extract: llmExtract } as unknown;
          return undefined;
        },
      } as unknown as Parameters<typeof verifier.initialize>[0]);

      const userEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'same', inputHistory: [], currentIntent: 'same' },
      });
      const prevUserEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'same', inputHistory: [], currentIntent: 'same' },
      });
      const ctx = makeMockCtx({
        userEntity,
        previousUserEntity: prevUserEntity,
      });

      const result = await verifier.verify(['user_entity_diff'], ctx);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('用户实体前后状态未推进');
      expect(result.reason).toContain('user entity unchanged');
    });

    it('S44: LLM 抛出异常时不阻断流程（valid=true）', async () => {
      const llmExtract = vi.fn().mockRejectedValue(new Error('network down'));
      verifier = new VerifierModule();
      await verifier.initialize({
        config: {},
        getModule: (name: string) => {
          if (name === 'llm') return { extract: llmExtract } as unknown;
          return undefined;
        },
      } as unknown as Parameters<typeof verifier.initialize>[0]);

      const userEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'a', inputHistory: [{ text: 'a', at: 1 }], currentIntent: 'a' },
      });
      const prevUserEntity = makeEntity({
        type: 'user_entity',
        content: { profile: {}, lastInput: 'b', inputHistory: [], currentIntent: 'b' },
      });
      const ctx = makeMockCtx({
        userEntity,
        previousUserEntity: prevUserEntity,
      });

      const result = await verifier.verify(['user_entity_diff'], ctx);
      expect(result.valid).toBe(true);
    });
  });
});

describe('VerifierModule state_diff 验证器（基于 StateDiffCalculator）', () => {
  let verifier: VerifierModule;

  beforeEach(() => {
    vi.clearAllMocks();
    verifier = new VerifierModule();
    verifier.initialize(makeMockModuleCtx() as any);
  });

  it('无 previousStates 时跳过验证（向后兼容）', async () => {
    const ctx = makeMockCtx({
      inputs: [makeEntity({ type: 'user_input', content: 'hi' })],
    });
    const result = await verifier.verify(['state_diff'], ctx);
    expect(result.valid).toBe(true);
  });

  it('previousStates 与当前状态完全相同：valid=false（无推进）', async () => {
    const entity = makeEntity({ type: 'user_input', content: 'hi' });
    const ctx = makeMockCtx({
      inputs: [entity],
    }) as AnchorContext & { previousStates: DataEntity[] };
    ctx.previousStates = [entity]; // 完全相同
    const result = await verifier.verify(['state_diff'], ctx);
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('无推进');
  });

  it('modification 推进：currentIntent 从 ask → answered，valid=true', async () => {
    const previousUser = makeEntity({
      type: 'user_entity',
      content: { currentIntent: 'ask weather' },
    });
    const currentUser = makeEntity({
      type: 'user_entity',
      content: { currentIntent: 'weather answered' },
    });
    const previousStates = [previousUser];
    const ctx = makeMockCtx({
      inputs: [currentUser],
    }) as AnchorContext & { previousStates: DataEntity[] };
    ctx.previousStates = previousStates;
    const result = await verifier.verify(['state_diff'], ctx);
    expect(result.valid).toBe(true);
  });

  it('addition 推进：新增 draft_output 实体，valid=true', async () => {
    const previousUser = makeEntity({
      type: 'user_input',
      content: 'hi',
    });
    const currentDraft = makeEntity({
      type: 'draft_output',
      content: 'reply text',
    });
    const ctx = makeMockCtx({
      inputs: [previousUser],
      intermediate: [currentDraft],
    }) as AnchorContext & { previousStates: DataEntity[] };
    ctx.previousStates = [previousUser];
    const result = await verifier.verify(['state_diff'], ctx);
    expect(result.valid).toBe(true);
  });

  it('多维推进：modification + addition 都发生，valid=true', async () => {
    const previousUser = makeEntity({
      type: 'user_entity',
      content: { currentIntent: 'ask' },
    });
    const currentUser = makeEntity({
      type: 'user_entity',
      content: { currentIntent: 'done' },
    });
    const currentDraft = makeEntity({
      type: 'draft_output',
      content: 'reply',
    });
    const ctx = makeMockCtx({
      inputs: [currentUser],
      intermediate: [currentDraft],
    }) as AnchorContext & { previousStates: DataEntity[] };
    ctx.previousStates = [previousUser];
    const result = await verifier.verify(['state_diff'], ctx);
    expect(result.valid).toBe(true);
  });
});
