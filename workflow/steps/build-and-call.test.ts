/**
 * build-and-call 步骤单元测试（Part II Task 19 旧 6 步文件清理后）
 *
 * 覆盖 build-and-call 内联的 3 个子阶段：
 * 1. buildPromptPhase — 通过 ContextBuilderModule 构造上下文
 * 2. checkCompactPhase — 估算 token、触发自动压缩
 * 3. callApiPhase — 调用 AI API（流式/非流式）
 *
 * 集成测试：
 * - 4 步主入口正确串联 3 个子阶段
 * - executionLog 记录步骤入口/出口 + durationMs
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildAndCall } from './build-and-call.js';
import type { WorkflowContext } from '../types.js';
import type { AnchorContext, DataEntity, Anchor } from '../../src/core/anchor/types.js';

function createUserEntity(): DataEntity {
  return {
    id: 'u-1',
    type: 'user_input',
    content: 'hello',
    provenance: { anchorId: 'a-1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: 'User input: hello',
  };
}

function createStanceEntity(): DataEntity {
  return {
    id: 's-1',
    type: 'system_stance',
    content: { tone: 'neutral' },
    provenance: { anchorId: 'a-1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: 'System stance: neutral',
  };
}

function createAnchorContext(): AnchorContext {
  const user = createUserEntity();
  const stance = createStanceEntity();
  const anchor: Anchor = {
    id: 'a-1',
    name: 'TestAnchor',
    inputEntities: [],
  };
  const intermediate: DataEntity[] = [];
  const inputs: DataEntity[] = [];

  const actx = {
    anchor,
    userEntity: user,
    systemStanceEntity: stance,
    inputs,
    intermediate,
    roundCount: 0,
    addIntermediate: (e: DataEntity) => { intermediate.push(e); },
    setOutput: (e: DataEntity) => { (actx as any).output = e; },
    getInputEntities: () => inputs,
    getIntermediateEntities: () => intermediate,
    getOutput: () => (actx as any).output,
    getPreStanceOutput: () => (actx as any).output,
    incrementRound: () => { actx.roundCount++; },
    resetOutput: () => { (actx as any).output = undefined; },
    // addEntity 在 build-and-call.ts 中用于工具调用场景，加入 intermediate 数组
    addEntity: (e: DataEntity) => { intermediate.push(e); },
  };
  return actx as unknown as AnchorContext;
}

function createContext(opts: {
  withContextBuilder?: boolean;
  withPrompt?: boolean;
  withCompaction?: boolean;
  withApi?: boolean;
  withSession?: boolean;
  withTools?: boolean;
  toolStream?: 'string' | 'object';
  model?: string;
} = {}): WorkflowContext {
  const modules = new Map<string, unknown>();

  if (opts.withPrompt !== false) {
    modules.set('prompt', { name: 'prompt' });
  }

  if (opts.withContextBuilder !== false) {
    const buildForAnchor = vi.fn().mockResolvedValue({
      system: 'built system',
      messages: [{ role: 'user', content: 'hello' }],
    });
    modules.set('context', { name: 'context', buildForAnchor });
  }

  if (opts.withCompaction) {
    const shouldAutoCompact = vi.fn().mockReturnValue(false);
    const autoCompact = vi.fn();
    modules.set('compaction', {
      name: 'compaction',
      getManager: () => ({ shouldAutoCompact, autoCompact }),
    });
  }

  if (opts.withApi !== false) {
    const chat = vi.fn().mockResolvedValue({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'assistant response' },
        finishReason: 'stop',
      }],
    });
    modules.set('api', { name: 'api', getClient: () => ({ chat }) });
  }

  if (opts.withSession !== false) {
    const addMessage = vi.fn();
    modules.set('session', {
      name: 'session',
      getManager: () => ({ addMessage, id: 'sess-1', getMessages: () => [] }),
    });
  }

  if (opts.withTools) {
    modules.set('tools', { name: 'tools', getManager: () => ({ toApiFormat: () => [] }) });
  }

  const actx = createAnchorContext();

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
    entityRepository: undefined as any,
    model: opts.model ?? 'test-model',
    maxTokens: 4096,
    temperature: 0.7,
    basePrompt: 'base',
    workspaceDir: '',
    toolTimeout: 30000,
    toolMaxRetries: 0,
    memoryEnabled: false,
    executionLog: [],
    checkpoints: [],
    efsmProgress: undefined,
    metadata: {},
  } as unknown as WorkflowContext;
}

describe('buildAndCall 步骤（4 步流程第 2 步）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('正常执行：3 个子阶段按顺序完成，executionLog 含入口/出口 entry', async () => {
    const ctx = createContext();
    const result = await buildAndCall(ctx);

    expect(result.action).toBe('continue');
    // executionLog 应至少有 2 条 entry（入口 + 出口）
    const buildEntries = ctx.executionLog.filter((e: any) => e.step === 'build-and-call');
    expect(buildEntries.length).toBeGreaterThanOrEqual(2);
    // 出口 entry 含 durationMs
    const lastEntry = buildEntries[buildEntries.length - 1];
    expect(lastEntry.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('buildPromptPhase：缺 PromptModule 时 action=break + data.error', async () => {
    const ctx = createContext({ withPrompt: false });
    const result = await buildAndCall(ctx);
    expect(result.action).toBe('break');
    if (result.action === 'break') {
      expect((result.data as any).error).toMatch(/PromptModule/);
    }
  });

  it('buildPromptPhase：缺 ContextBuilderModule 时 action=break + data.error', async () => {
    const ctx = createContext({ withContextBuilder: false });
    const result = await buildAndCall(ctx);
    expect(result.action).toBe('break');
    if (result.action === 'break') {
      expect((result.data as any).error).toMatch(/ContextBuilderModule/);
    }
  });

  it('buildPromptPhase：调用 ContextBuilderModule.buildForAnchor 并传入 efsmProgress', async () => {
    const ctx = createContext();
    ctx.efsmProgress = { currentIndex: 1, totalCount: 3, originalGoal: 'do something' };
    const buildForAnchor = (ctx.getModule as any)('context').buildForAnchor;
    await buildAndCall(ctx);
    expect(buildForAnchor).toHaveBeenCalledTimes(1);
    const callArg = buildForAnchor.mock.calls[0][0];
    expect(callArg.efsmProgress).toEqual({ currentIndex: 1, totalCount: 3, originalGoal: 'do something' });
    // 实体列表应含 userEntity
    expect(callArg.entities.some((e: DataEntity) => e.type === 'user_input')).toBe(true);
  });

  it('checkCompactPhase：无 CompactionModule 时跳过压缩继续', async () => {
    const ctx = createContext({ withCompaction: false });
    const result = await buildAndCall(ctx);
    expect(result.action).toBe('continue');
  });

  it('checkCompactPhase：shouldAutoCompact 返回 true 时调用 autoCompact', async () => {
    const ctx = createContext({ withCompaction: true });
    const manager = (ctx.getModule as any)('compaction').getManager();
    manager.shouldAutoCompact.mockReturnValue(true);
    manager.autoCompact.mockResolvedValue({ result: false });
    await buildAndCall(ctx);
    expect(manager.shouldAutoCompact).toHaveBeenCalled();
    // result.result=false 时不更新 messages
    expect(ctx.messages).toHaveLength(2); // system + user
  });

  it('callApiPhase：缺 ApiModule 或 SessionModule 时 action=break', async () => {
    const ctx = createContext({ withApi: false });
    const result = await buildAndCall(ctx);
    expect(result.action).toBe('break');
    if (result.action === 'break') {
      expect((result.data as any).error).toMatch(/Required modules/);
    }
  });

  it('callApiPhase：非流式正常文本回复写入 draft_output 实体', async () => {
    const ctx = createContext();
    await buildAndCall(ctx);
    const output = ctx.anchorContext!.getOutput();
    expect(output).toBeDefined();
    expect(output!.type).toBe('draft_output');
    expect(output!.content).toBe('assistant response');
    expect(ctx.hasToolCalls).toBe(false);
    expect(ctx.finalResponse).toBe('assistant response');
  });

  it('callApiPhase：模型返回 tool_calls 时 hasToolCalls=true 并记录 assistant 消息', async () => {
    const ctx = createContext();
    const api = (ctx.getModule as any)('api');
    api.getClient = () => ({
      chat: vi.fn().mockResolvedValue({
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: 'calling tool',
            toolCalls: [{
              id: 'tc-1',
              type: 'function',
              function: { name: 'echo', arguments: '{"x":1}' },
            }],
          },
          finishReason: 'tool_calls',
        }],
      }),
    });
    const result = await buildAndCall(ctx);
    expect(result.action).toBe('continue');
    expect(ctx.hasToolCalls).toBe(true);
    // 工具调用场景：anchorContext 不应直接 setOutput
    const output = ctx.anchorContext!.getOutput();
    expect(output).toBeUndefined();
    // 工具调用实体应被加入 intermediate
    const intermediate = ctx.anchorContext!.getIntermediateEntities();
    expect(intermediate.length).toBeGreaterThan(0);
    expect(intermediate[0].type).toBe('intermediate_data');
  });

  it('callApiPhase：transition.availableTools 过滤内禀能力 generate_final_output', async () => {
    const ctx = createContext({ withTools: true });
    // 注册一个真实工具
    (ctx.getModule as any)('tools').getManager = () => ({
      toApiFormat: () => [
        { type: 'function', function: { name: 'real_tool', description: 'real' } },
        { type: 'function', function: { name: 'other_tool', description: 'other' } },
      ],
    });
    // transition 指定 availableTools = ['generate_final_output']（仅内禀）
    ctx.transition = {
      from: 'a-1', to: 'a-2', name: 't',
      action: async (a) => a,
      inputEntity: { type: 'user_input', mustExist: true, description: 'in' },
      outputEntity: { type: 'draft_output', mustExist: false, description: 'out' },
      promptTemplate: '',
      availableTools: ['generate_final_output'],
      maxRounds: 0,
      verifiers: [],
    };
    await buildAndCall(ctx);
    // 验证传给 LLM 的 tools 包含 real_tool + other_tool（因为 generate_final_output 是内禀）
    const chatMock = (ctx.getModule as any)('api').getClient().chat;
    const callArg = chatMock.mock.calls[0][0];
    expect(callArg.tools).toBeDefined();
    expect(callArg.tools.length).toBe(2);
  });

  it('callApiPhase：transition.availableTools 指定真实工具时只传这些工具', async () => {
    const ctx = createContext({ withTools: true });
    (ctx.getModule as any)('tools').getManager = () => ({
      toApiFormat: () => [
        { type: 'function', function: { name: 'real_tool', description: 'real' } },
        { type: 'function', function: { name: 'other_tool', description: 'other' } },
      ],
    });
    ctx.transition = {
      from: 'a-1', to: 'a-2', name: 't',
      action: async (a) => a,
      inputEntity: { type: 'user_input', mustExist: true, description: 'in' },
      outputEntity: { type: 'draft_output', mustExist: false, description: 'out' },
      promptTemplate: '',
      availableTools: ['real_tool'],
      maxRounds: 0,
      verifiers: [],
    };
    await buildAndCall(ctx);
    const chatMock = (ctx.getModule as any)('api').getClient().chat;
    const callArg = chatMock.mock.calls[0][0];
    expect(callArg.tools).toBeDefined();
    expect(callArg.tools.length).toBe(1);
    expect(callArg.tools[0].function.name).toBe('real_tool');
  });

  it('executionLog 出口 entry 含 hasToolCalls + finalResponseLength 字段', async () => {
    const ctx = createContext();
    await buildAndCall(ctx);
    const buildEntries = ctx.executionLog.filter((e: any) => e.step === 'build-and-call');
    const lastEntry = buildEntries[buildEntries.length - 1];
    expect(lastEntry.output).toBeDefined();
    expect((lastEntry.output as any).hasToolCalls).toBe(false);
    expect((lastEntry.output as any).finalResponseLength).toBeGreaterThan(0);
  });

  it('流式模式：chunk 累加为 fullContent + 写入 draft_output', async () => {
    const ctx = createContext();
    ctx.isStreaming = true;
    // chatStream 必须是返回 async iterable 的函数
    (ctx.getModule as any)('api').getClient = () => ({
      chatStream: async function* () {
        yield 'Hello';
        yield ' ';
        yield 'world';
      },
    });
    const onStreamDelta = vi.fn();
    ctx.onStreamDelta = onStreamDelta;
    await buildAndCall(ctx);
    expect(ctx.fullContent).toBe('Hello world');
    expect(onStreamDelta).toHaveBeenCalledTimes(3);
    expect(ctx.finalResponse).toBe('Hello world');
    const output = ctx.anchorContext!.getOutput();
    expect(output).toBeDefined();
    expect(output!.content).toBe('Hello world');
  });
});
