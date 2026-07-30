/**
 * WorkflowEngine 场景测试（S44-S47）
 *
 * 覆盖：
 * - S44: lastSystemState 跨任务恢复
 * - S45: stateStack push/pop
 * - S46: execute-tools 步骤创建 checkpoint
 * - S47: 4 步流程 executionLog 记录
 *
 * Mock 策略：
 * - S44/S45：直接使用 WorkflowEngine（不调用 initialize），测试 pushState/popState/setLastSystemState
 * - S46：直接运行 executeTools 步骤，mock ToolModule + SessionModule
 * - S47：通过 StepExecutor 运行 anchorInnerLoop 4 步流程，mock 全部所需模块
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { WorkflowEngine } from './workflow-engine.js';
import { EntityRepositoryImpl } from './anchor/entity-repository.js';
import type {
  SystemState,
  DataEntity,
  AnchorContext,
  Anchor,
} from './anchor/types.js';
import { executeTools } from '../../workflow/steps/execute-tools.js';
import { anchorInnerLoop } from '../../workflow/workflows/anchor-inner-loop.js';
import { StepExecutor } from '../../workflow/index.js';
import type { WorkflowContext } from '../../workflow/types.js';

// === 辅助构造函数 ===

function makeEntity(
  partial: Partial<DataEntity> & { type: DataEntity['type'] },
): DataEntity {
  return {
    id: `e-${partial.type}-${Math.random().toString(36).slice(2, 8)}`,
    content: '',
    provenance: { anchorId: 'test' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

function makeSystemState(
  overrides?: Partial<SystemState>,
): SystemState {
  const user = makeEntity({ id: 'u1', type: 'user_entity', content: { profile: {}, lastInput: 'hi', inputHistory: [], currentIntent: 'hi' } });
  const stance = makeEntity({
    id: 's1',
    type: 'system_stance',
    content: { tone: 'neutral' },
  });
  const fo = makeEntity({
    id: 'fo1',
    type: 'final_output',
    content: 'result',
  });
  return {
    stateId: 'state-1',
    capturedAt: Date.now(),
    entities: [user, stance, fo],
    workspace: {
      workspaceDir: '',
      files: new Map(),
      capturedAt: Date.now(),
    },
    stance,
    user,
    ...overrides,
  };
}

function createMockAnchorContext(): AnchorContext {
  const user = makeEntity({ type: 'user_entity', content: { profile: {}, lastInput: 'hello', inputHistory: [], currentIntent: 'hello' } });
  const stance = makeEntity({
    type: 'system_stance',
    content: { tone: 'neutral' },
  });
  const anchor: Anchor = {
    id: 'a-1',
    name: 'TestAnchor',
    inputEntities: [],
  };
  const intermediate: DataEntity[] = [];
  const inputs: DataEntity[] = [];

  const ctx: any = {
    anchor,
    sessionId: 's-1',
    entities: [],
    inputs,
    intermediate,
    userEntity: user,
    systemStanceEntity: stance,
    roundCount: 0,
    addIntermediate: (e: DataEntity) => {
      intermediate.push(e);
    },
    setOutput: (e: DataEntity) => {
      ctx.output = e;
    },
    getInputEntities: () => inputs,
    getIntermediateEntities: () => intermediate,
    getOutput: () => ctx.output,
    getPreStanceOutput: () => ctx.preStanceOutput ?? ctx.output,
    incrementRound: () => {
      ctx.roundCount++;
    },
    resetOutput: () => {
      ctx.output = undefined;
    },
    addEntity: (e: DataEntity) => {
      intermediate.push(e);
    },
  };
  return ctx as AnchorContext;
}

function createMockWorkflowContext(opts: {
  withTools?: boolean;
  withApi?: boolean;
  apiResponses?: Array<{
    content?: string;
    toolCalls?: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
    finishReason?: string;
  }>;
} = {}): WorkflowContext {
  const modules = new Map<string, unknown>();

  // Prompt module (just needs to exist)
  modules.set('prompt', { name: 'prompt' });

  // Context builder module
  const buildForAnchor = vi.fn().mockResolvedValue({
    system: 'built system prompt',
    messages: [{ role: 'user', content: 'hello' }],
  });
  modules.set('context', { name: 'context', buildForAnchor });

  // Compaction module (optional, skip)

  // API module
  if (opts.withApi !== false) {
    const responses = opts.apiResponses ?? [
      { content: 'assistant response', finishReason: 'stop' },
    ];
    let callIndex = 0;
    const chat = vi.fn().mockImplementation(() => {
      const resp = responses[Math.min(callIndex, responses.length - 1)];
      callIndex++;
      return Promise.resolve({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: resp.content ?? '',
              ...(resp.toolCalls
                ? { toolCalls: resp.toolCalls }
                : {}),
            },
            finishReason: resp.finishReason ?? 'stop',
          },
        ],
      });
    });
    modules.set('api', { name: 'api', getClient: () => ({ chat }) });
  }

  // Session module
  const messages: any[] = [];
  modules.set('session', {
    name: 'session',
    getManager: () => ({
      addMessage: (msg: any) => messages.push(msg),
      id: 'sess-1',
      getMessages: () => messages,
    }),
  });

  // Tools module — always present (execute-tools step requires it, even with no tools)
  modules.set('tools', {
    name: 'tools',
    getManager: () => ({
      execute: vi
        .fn()
        .mockResolvedValue({ success: true, data: 'tool result' }),
      toApiFormat: () => [],
      get: () => undefined,
      getAll: () => [],
    }),
  });

  // Stance module (optional - skip to let emit-and-stance work without it)

  const actx = createMockAnchorContext();

  // Entity repository mock (needed by execute-tools for shared history)
  const repo: any = {
    _sharedToolCallHistory: new Map(),
    _sharedToolCallCount: new Map(),
  };

  return {
    userInput: 'hello',
    messages: [],
    sessionMessages: [],
    finalResponse: null,
    roundCount: 0,
    maxRounds: 5,
    hasToolCalls: false,
    isStreaming: false,
    abortSignal: undefined,
    anchorContext: actx,
    transition: undefined,
    getModule: ((name: string) => modules.get(name)) as any,
    snapshots: [],
    entityRepository: repo,
    model: 'test-model',
    maxTokens: 4096,
    temperature: 0.7,
    basePrompt: 'base prompt',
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

// === 测试 ===

describe('WorkflowEngine 场景测试 (S44-S47)', () => {
  describe('S44: lastSystemState 恢复', () => {
    it('setLastSystemState 后 getLastSystemState 返回相同状态，含 user/stance 实体', () => {
      const engine = new WorkflowEngine();
      const state = makeSystemState();

      engine.setLastSystemState(state);

      const restored = engine.getLastSystemState();
      expect(restored).toBeDefined();
      expect(restored).toBe(state);
      expect(restored!.user.id).toBe('u1');
      expect(restored!.stance.id).toBe('s1');
      // entities 中应包含 final_output
      const fo = restored!.entities.find((e) => e.type === 'final_output');
      expect(fo).toBeDefined();
      expect(fo!.id).toBe('fo1');
    });

    it('清除 lastSystemState 后 getLastSystemState 返回 undefined', () => {
      const engine = new WorkflowEngine();
      engine.setLastSystemState(makeSystemState());
      expect(engine.getLastSystemState()).toBeDefined();

      engine.setLastSystemState(undefined);
      expect(engine.getLastSystemState()).toBeUndefined();
    });
  });

  describe('S45: stateStack push/pop', () => {
    it('pushState 后 stateStack.length=1，popState 后 length=0', () => {
      const engine = new WorkflowEngine({ enableStateSnapshot: true });
      const repo = new EntityRepositoryImpl();
      repo.add(makeEntity({ id: 'u1', type: 'user_entity', content: { profile: {}, lastInput: 'hi', inputHistory: [], currentIntent: 'hi' } }));
      repo.add(
        makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'neutral' } }),
      );

      // push
      const pushed = engine.pushState(repo);
      expect(pushed).toBe(true);
      expect(engine.getStateStack().length).toBe(1);

      // pop
      const popped = engine.popState(repo);
      expect(popped).toBe(true);
      expect(engine.getStateStack().length).toBe(0);
    });

    it('enableStateSnapshot=false 时 pushState/popState 返回 false', () => {
      const engine = new WorkflowEngine({ enableStateSnapshot: false });
      const repo = new EntityRepositoryImpl();

      expect(engine.pushState(repo)).toBe(false);
      expect(engine.popState(repo)).toBe(false);
      expect(engine.getStateStack().length).toBe(0);
    });
  });

  describe('S46: checkpoint 创建', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('execute-tools 步骤执行工具调用后 ctx.checkpoints 非空', async () => {
      const ctx = createMockWorkflowContext({ withTools: true });
      // 设置结构化工具调用
      ctx.toolCalls = [
        {
          id: 'tc-1',
          type: 'function',
          function: { name: 'echo', arguments: '{"x":1}' },
        },
      ];
      // hasToolCalls 需为 true 才会创建 checkpoint
      ctx.hasToolCalls = true;

      const result = await executeTools(ctx);

      expect(ctx.checkpoints.length).toBeGreaterThan(0);
      expect(ctx.checkpoints[0].stepName).toBe('execute-tools');
      expect(ctx.checkpoints[0].roundIndex).toBeDefined();
      expect(ctx.checkpoints[0].intermediateIds).toBeDefined();
      expect(ctx.checkpoints[0].contextHash).toBeDefined();
    });
  });

  describe('S47: executionLog 记录', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('4 步流程执行后 executionLog 包含 4+ 条 entry', async () => {
      const ctx = createMockWorkflowContext({});
      const executor = new StepExecutor();

      await executor.execute(anchorInnerLoop, ctx);

      // 4 步流程：capture-input(2) + build-and-call(2) + execute-tools(0) + emit-and-stance(2) = 6
      expect(ctx.executionLog.length).toBeGreaterThanOrEqual(4);

      // 验证包含多个步骤的 entry
      const steps = new Set(ctx.executionLog.map((e: any) => e.step));
      expect(steps.has('capture-input')).toBe(true);
      expect(steps.has('build-and-call')).toBe(true);
      expect(steps.has('emit-and-stance')).toBe(true);

      // finalResponse 应非空
      expect(ctx.finalResponse).toBeTruthy();
    });
  });
});
