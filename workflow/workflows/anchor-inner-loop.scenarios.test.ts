/**
 * anchorInnerLoop 锚点执行场景测试（S16–S30）
 *
 * 覆盖 15 个端到端执行场景，验证 4 步流程（capture-input → build-and-call →
 * execute-tools → emit-and-stance）在各种输入下的行为正确性。
 *
 * Mock 策略参考 build-and-call.test.ts：
 * - ApiModule：mock chat / chatStream，支持多轮响应队列
 * - SessionModule：mock addMessage / getMessages，跟踪消息
 * - ContextBuilderModule：mock buildForAnchor，返回构造的 system + messages
 * - ToolModule / SkillModule / CompactionModule / MemoryModule 等按需 mock
 *
 * 测试通过 StepExecutor 驱动完整 4 步工作流，验证 executionLog、finalResponse、
 * hasToolCalls、roundCount 等上下文字段。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StepExecutor } from '../index.js';
import { anchorInnerLoop } from './anchor-inner-loop.js';
import { executeTools } from '../steps/execute-tools.js';
import { buildAndCall } from '../steps/build-and-call.js';
import type { WorkflowContext } from '../types.js';
import type {
  AnchorContext,
  DataEntity,
  Anchor,
  Transition,
  EntityRepository,
} from '../../src/core/anchor/types.js';
import { VerifierModule } from '../../src/core/modules/verifier-module.js';
import type { ModuleContext } from '../../src/core/module-registry.js';

// ════════════════════════════════════════════════════════════════
// 辅助函数
// ════════════════════════════════════════════════════════════════

function createUserEntity(content = 'hello'): DataEntity {
  return {
    id: 'u-1',
    type: 'user_input',
    content,
    provenance: { anchorId: 'a-1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: `User input: ${content}`,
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

function createAnchorContext(opts?: {
  transition?: Transition;
  userEntity?: DataEntity;
  systemStanceEntity?: DataEntity;
}): AnchorContext {
  const user = opts?.userEntity ?? createUserEntity();
  const stance = opts?.systemStanceEntity ?? createStanceEntity();
  const anchor: Anchor = {
    id: 'a-1',
    name: 'TestAnchor',
    inputEntities: [],
  };
  const intermediate: DataEntity[] = [];
  const inputs: DataEntity[] = [];
  const state: { output?: DataEntity; preStanceOutput?: DataEntity } = {};

  const actx = {
    anchor,
    sessionId: 'sess-1',
    entities: [] as DataEntity[],
    userEntity: user,
    systemStanceEntity: stance,
    inputs,
    intermediate,
    roundCount: 0,
    transition: opts?.transition,
    addIntermediate: (e: DataEntity) => { intermediate.push(e); },
    setOutput: (e: DataEntity) => { state.output = e; },
    getInputEntities: () => inputs,
    getIntermediateEntities: () => intermediate,
    getOutput: () => state.output,
    getPreStanceOutput: () => state.preStanceOutput ?? state.output,
    incrementRound: () => { actx.roundCount++; },
    resetOutput: () => { state.output = undefined; state.preStanceOutput = undefined; },
    addEntity: (e: DataEntity) => {
      intermediate.push(e);
      actx.entities.push(e);
    },
    // 用于测试中直接设置 preStanceOutput
    _setPreStanceOutput: (e: DataEntity) => { state.preStanceOutput = e; },
  };
  return actx as unknown as AnchorContext;
}

/** 构造默认 transition */
function createTransition(overrides?: Partial<Transition>): Transition {
  return {
    from: '',
    to: 'a-1',
    name: '->a-1',
    action: async (ctx) => ctx,
    inputEntity: { type: 'user_input', mustExist: true, description: 'input' },
    outputEntity: { type: 'draft_output', mustExist: false, description: 'draft output' },
    promptTemplate: 'Transform input into draft_output.',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
    ...overrides,
  };
}

/** 构造 chat 响应（非流式，文本） */
function textResponse(text: string) {
  return {
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text },
      finishReason: 'stop',
    }],
  };
}

/** 构造 chat 响应（非流式，工具调用） */
function toolCallResponse(toolName: string, args: Record<string, unknown> = {}, content = '') {
  return {
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content,
        toolCalls: [{
          id: `tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'function',
          function: { name: toolName, arguments: JSON.stringify(args) },
        }],
      },
      finishReason: 'tool_calls',
    }],
  };
}

/** 构造空响应 */
function emptyResponse() {
  return { choices: [] };
}

/**
 * 创建场景测试上下文
 *
 * apiResponses：非流式模式下 LLM 响应队列（按调用顺序消费）
 * streamChunks：流式模式下每轮的 chunk 数组队列
 * toolResults：工具名 → 执行结果映射
 * skillResults：技能名 → 执行结果映射
 * extraModules：额外模块覆盖
 */
function createScenarioContext(opts: {
  apiResponses?: ReturnType<typeof textResponse>[];
  streamResponses?: string[][];
  toolResults?: Record<string, { success: boolean; data?: unknown; error?: string }>;
  skillResults?: Record<string, { success: boolean; output?: string; message?: string; error?: string }>;
  extraModules?: Record<string, unknown>;
  maxRounds?: number;
  isStreaming?: boolean;
  memoryEnabled?: boolean;
  memorySection?: string;
  tokenBudget?: number;
  transition?: Transition;
  abortSignal?: AbortSignal;
  registrarAccept?: boolean;
  contextBuilderImpl?: unknown;
  compactionConfig?: { shouldAutoCompact: boolean; autoCompactResult?: unknown };
}): { ctx: WorkflowContext; mocks: Record<string, unknown> } {
  const modules = new Map<string, unknown>();

  // --- SessionModule ---
  const sessionMessages: unknown[] = [];
  const sessionManager = {
    addMessage: vi.fn((msg: unknown) => sessionMessages.push(msg)),
    getMessages: vi.fn(() => sessionMessages),
    id: 'sess-1',
  };
  modules.set('session', { name: 'session', getManager: () => sessionManager });

  // --- PromptModule ---
  modules.set('prompt', { name: 'prompt' });

  // --- ContextBuilderModule ---
  if (opts.contextBuilderImpl) {
    modules.set('context', opts.contextBuilderImpl);
  } else {
    const buildForAnchor = vi.fn().mockResolvedValue({
      system: 'built system prompt',
      messages: [{ role: 'user', content: 'hello' }],
    });
    modules.set('context', { name: 'context', buildForAnchor });
  }

  // --- ApiModule ---
  let responseQueue = opts.apiResponses ? [...opts.apiResponses] : [textResponse('ok')];
  const chatMock = vi.fn(async () => {
    return responseQueue.length > 0 ? responseQueue.shift() : textResponse('(no more responses)');
  });

  const streamQueue = opts.streamResponses ? [...opts.streamResponses] : [];
  const chatStreamMock = vi.fn(async function* () {
    const chunks = streamQueue.length > 0 ? streamQueue.shift()! : ['fallback'];
    for (const chunk of chunks) {
      yield chunk;
    }
  });

  modules.set('api', {
    name: 'api',
    getClient: () => ({ chat: chatMock, chatStream: chatStreamMock }),
  });

  // --- ToolModule ---
  const toolExecute = vi.fn(async (name: string, _args: Record<string, unknown>) => {
    if (opts.toolResults && opts.toolResults[name]) {
      return opts.toolResults[name];
    }
    return { success: true, data: { result: `tool ${name} executed` } };
  });
  const toolManager = {
    execute: toolExecute,
    get: vi.fn(() => undefined),
    getAll: vi.fn(() => []),
    toApiFormat: vi.fn(() => []),
  };
  modules.set('tools', { name: 'tools', getManager: () => toolManager });

  // --- SkillModule ---
  const skillExecute = vi.fn(async (name: string, _args: string) => {
    if (opts.skillResults && opts.skillResults[name]) {
      return opts.skillResults[name];
    }
    return { success: true, output: `skill ${name} done`, message: 'completed' };
  });
  const skillManager = {
    execute: skillExecute,
    buildSkillsPrompt: vi.fn(() => ''),
  };
  modules.set('skill', { name: 'skill', getManager: () => skillManager });

  // --- CompactionModule ---
  if (opts.compactionConfig) {
    const shouldAutoCompact = vi.fn(() => opts.compactionConfig!.shouldAutoCompact);
    const autoCompact = vi.fn(async () => opts.compactionConfig!.autoCompactResult ?? { result: false });
    modules.set('compaction', {
      name: 'compaction',
      getManager: () => ({ shouldAutoCompact, autoCompact }),
    });
  }

  // --- MemoryModule ---
  if (opts.memoryEnabled) {
    const buildSystemPromptSection = vi.fn(async () => opts.memorySection ?? '## Memory\n- user likes TypeScript');
    modules.set('memory', {
      name: 'memory',
      getManager: () => ({ buildSystemPromptSection }),
    });
  }

  // --- ToolRegistrarModule ---
  if (opts.registrarAccept !== undefined) {
    const requestRegister = vi.fn(async () => ({
      accepted: opts.registrarAccept,
      toolName: opts.registrarAccept ? 'new_tool' : undefined,
      reason: opts.registrarAccept ? '' : 'validation failed',
    }));
    modules.set('tool-registrar', { name: 'tool-registrar', requestRegister });
  }

  // --- StanceModule (默认不注入，测试需要时再加) ---
  // extraModules 覆盖
  if (opts.extraModules) {
    for (const [k, v] of Object.entries(opts.extraModules)) {
      modules.set(k, v);
    }
  }

  // --- EntityRepository (需要 _sharedToolCallHistory / _sharedToolCallCount) ---
  const entityRepository: EntityRepository & {
    _sharedToolCallHistory?: Map<string, { result: string; toolName: string; count: number }>;
    _sharedToolCallCount?: Map<string, number>;
  } = {
    add: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(async () => {}),
    findByType: vi.fn(() => []),
    findById: vi.fn(() => undefined),
    findByDependency: vi.fn(() => []),
    getAll: vi.fn(() => []),
    restore: vi.fn(),
    _sharedToolCallHistory: new Map(),
    _sharedToolCallCount: new Map(),
  };

  const actx = createAnchorContext({
    transition: opts.transition ?? createTransition(),
  });

  const ctx: WorkflowContext = {
    userInput: 'hello',
    messages: [],
    sessionMessages: [],
    finalResponse: null,
    roundCount: 0,
    maxRounds: opts.maxRounds ?? 5,
    hasToolCalls: false,
    isStreaming: opts.isStreaming ?? false,
    abortSignal: opts.abortSignal,
    getModule: ((name: string) => modules.get(name)) as unknown as WorkflowContext['getModule'],
    anchorContext: actx,
    transition: opts.transition ?? createTransition(),
    snapshots: [],
    entityRepository,
    model: 'test-model',
    maxTokens: 4096,
    temperature: 0.7,
    basePrompt: 'base',
    workspaceDir: '',
    toolTimeout: 30000,
    toolMaxRetries: 0,
    memoryEnabled: opts.memoryEnabled ?? false,
    contextWindowSize: opts.tokenBudget ?? 2048,
    executionLog: [],
    checkpoints: [],
    efsmProgress: undefined,
    metadata: {},
  } as unknown as WorkflowContext;

  return {
    ctx,
    mocks: {
      chatMock,
      chatStreamMock,
      toolExecute,
      skillExecute,
      sessionManager,
      buildForAnchor: (modules.get('context') as { buildForAnchor?: unknown })?.buildForAnchor,
    },
  };
}

/** 运行完整 4 步工作流 */
async function runWorkflow(ctx: WorkflowContext): Promise<void> {
  const executor = new StepExecutor({ maxSteps: 200 });
  await executor.execute(anchorInnerLoop, ctx);
}

/** 创建已初始化的 VerifierModule（用于 S25/S26） */
async function createVerifierModule(): Promise<VerifierModule> {
  const mod = new VerifierModule();
  const moduleCtx: ModuleContext = {
    config: {},
    getModule: () => undefined,
  } as unknown as ModuleContext;
  await mod.initialize(moduleCtx);
  return mod;
}

// ════════════════════════════════════════════════════════════════
// 测试场景
// ════════════════════════════════════════════════════════════════

describe('anchorInnerLoop 锚点执行场景测试（S16–S30）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── S16: 简单文本回复 ──────────────────────────────────────────
  it('S16: 简单文本回复 — LLM 返回纯文本，3 步有效完成（capture→build→emit）', async () => {
    const { ctx } = createScenarioContext({
      apiResponses: [textResponse('Hello from LLM')],
    });

    await runWorkflow(ctx);

    // finalResponse 正确
    expect(ctx.finalResponse).toBe('Hello from LLM');
    // hasToolCalls 为 false（无工具调用）
    expect(ctx.hasToolCalls).toBe(false);
    // executionLog 包含 capture-input / build-and-call / execute-tools / emit-and-stance
    const stepNames = new Set(ctx.executionLog.map((e: { step: string }) => e.step));
    expect(stepNames.has('capture-input')).toBe(true);
    expect(stepNames.has('build-and-call')).toBe(true);
    expect(stepNames.has('emit-and-stance')).toBe(true);
    // execute-tools 也运行了但无工具调用（executionLog 无 toolName entry）
    const toolEntries = ctx.executionLog.filter((e: { toolName?: string }) => e.toolName);
    expect(toolEntries.length).toBe(0);
    // 产出 draft_output → emit-and-stance 后 output 存在
    const output = ctx.anchorContext!.getOutput();
    expect(output).toBeDefined();
  });

  // ── S17: 单次工具调用 ──────────────────────────────────────────
  it('S17: 单次工具调用 — LLM 返回 tool_calls，工具执行后 LLM 返回文本', async () => {
    const { ctx, mocks } = createScenarioContext({
      apiResponses: [
        toolCallResponse('echo', { text: 'hi' }, 'calling echo'),
        textResponse('Final answer after tool'),
      ],
      toolResults: {
        echo: { success: true, data: { echoed: 'hi' } },
      },
    });

    // 第一轮：build-and-call 返回 tool_calls
    await buildAndCall(ctx);
    expect(ctx.hasToolCalls).toBe(true);
    expect(ctx.toolCalls).toBeDefined();
    expect(ctx.toolCalls!.length).toBe(1);

    // 执行工具
    await executeTools(ctx);
    expect(mocks.toolExecute).toHaveBeenCalledWith('echo', { text: 'hi' }, expect.any(Object));
    // execute-tools 返回 loop（有工具调用）
    // 第二轮 build-and-call：LLM 返回文本
    ctx.toolCalls = undefined;
    await buildAndCall(ctx);
    expect(ctx.hasToolCalls).toBe(false);
    expect(ctx.finalResponse).toBe('Final answer after tool');
  });

  // ── S18: 连续两次工具调用 ─────────────────────────────────────
  it('S18: 连续两次工具调用 — tool A → tool B → 文本', async () => {
    const { ctx, mocks } = createScenarioContext({
      apiResponses: [
        toolCallResponse('tool_a', { x: 1 }),
        toolCallResponse('tool_b', { y: 2 }),
        textResponse('Done after two tools'),
      ],
      toolResults: {
        tool_a: { success: true, data: { a: 1 } },
        tool_b: { success: true, data: { b: 2 } },
      },
    });

    await runWorkflow(ctx);

    // 两次工具都被执行
    expect(mocks.toolExecute).toHaveBeenCalledTimes(2);
    // finalResponse 是最终文本
    expect(ctx.finalResponse).toBe('Done after two tools');
    // intermediate 中有 2 个 tool_result 实体
    const toolResults = ctx.anchorContext!.getIntermediateEntities()
      .filter((e) => e.type === 'tool_result');
    expect(toolResults.length).toBe(2);
  });

  // ── S19: 工具循环 ─────────────────────────────────────────────
  it('S19: 工具循环 — execute-tools 返回 action=loop targetStep=build-and-call', async () => {
    const { ctx } = createScenarioContext({
      apiResponses: [
        toolCallResponse('search', { q: 'test' }),
        textResponse('Result after loop'),
      ],
      toolResults: {
        search: { success: true, data: { found: true } },
      },
    });

    // 第一轮 build-and-call → 工具调用
    await buildAndCall(ctx);
    expect(ctx.hasToolCalls).toBe(true);

    // execute-tools 应返回 loop
    const result = await executeTools(ctx);
    expect(result.action).toBe('loop');
    if (result.action === 'loop') {
      expect(result.targetStep).toBe('build-and-call');
    }

    // 第二轮 build-and-call → 文本
    ctx.toolCalls = undefined;
    ctx.hasToolCalls = false;
    await buildAndCall(ctx);
    expect(ctx.hasToolCalls).toBe(false);

    // execute-tools 第二次应返回 continue
    const result2 = await executeTools(ctx);
    expect(result2.action).toBe('continue');
  });

  // ── S20: maxRounds 超限 ───────────────────────────────────────
  it('S20: maxRounds 超限 — 工具调用达到 maxRounds 后强制停止', async () => {
    const { ctx, mocks } = createScenarioContext({
      apiResponses: [
        // LLM 一直返回工具调用（maxRounds=3 时需要 3 轮）
        toolCallResponse('loop_tool', { n: 1 }),
        toolCallResponse('loop_tool', { n: 2 }),
        toolCallResponse('loop_tool', { n: 3 }),
        // 第 4 轮不会再调用 LLM（maxRounds=3 已到上限）
      ],
      toolResults: {
        loop_tool: { success: true, data: { n: 0 } },
      },
      maxRounds: 3,
    });

    await runWorkflow(ctx);

    // roundCount 达到 maxRounds
    expect(ctx.roundCount).toBe(3);
    // LLM 最多被调用 3 次（第 4 轮不再调用）
    expect(mocks.chatMock).toHaveBeenCalledTimes(3);
    // 工具被调用 3 次
    expect(mocks.toolExecute).toHaveBeenCalledTimes(3);
    // 最终走到 emit-and-stance（有 finalResponse，可能是 fallback）
    expect(ctx.finalResponse).toBeDefined();
    // executionLog 中有 emit-and-stance
    const hasEmit = ctx.executionLog.some((e: { step: string }) => e.step === 'emit-and-stance');
    expect(hasEmit).toBe(true);
  });

  // ── S21: 流式响应 ─────────────────────────────────────────────
  it('S21: 流式响应 — chatStream 返回多个 chunk，fullContent 累加正确', async () => {
    const onStreamDelta = vi.fn();
    const { ctx } = createScenarioContext({
      isStreaming: true,
      streamResponses: [['Hello', ' ', 'World', '!']],
    });
    ctx.onStreamDelta = onStreamDelta;

    await buildAndCall(ctx);

    expect(ctx.fullContent).toBe('Hello World!');
    expect(ctx.lastFinishReason).toBe('');
    expect(onStreamDelta).toHaveBeenCalledTimes(4);
    expect(onStreamDelta).toHaveBeenNthCalledWith(1, 'Hello');
    expect(onStreamDelta).toHaveBeenNthCalledWith(4, '!');
    expect(ctx.finalResponse).toBe('Hello World!');
  });

  // ── S22: 压缩触发 ─────────────────────────────────────────────
  it('S22: 压缩触发 — shouldAutoCompact 返回 true 时 autoCompact 被调用', async () => {
    const compactedMessages = [{ role: 'system', content: 'compacted' }];
    const { ctx } = createScenarioContext({
      apiResponses: [textResponse('after compaction')],
      compactionConfig: {
        shouldAutoCompact: true,
        autoCompactResult: {
          result: true,
          apiMessages: compactedMessages,
          sessionMessages: [],
        },
      },
    });

    await buildAndCall(ctx);

    // messages 被替换为压缩后的
    expect(ctx.messages.length).toBe(1);
    expect(ctx.messages[0].content).toBe('compacted');
  });

  // ── S23: API 空响应 ───────────────────────────────────────────
  it('S23: API 空响应 — chat 返回 choices=[] 时抛出错误', async () => {
    const { ctx } = createScenarioContext({
      apiResponses: [emptyResponse()],
    });

    // build-and-call 应抛出 "No response from model"
    await expect(buildAndCall(ctx)).rejects.toThrow('No response from model');
  });

  // ── S24: 工具注册请求 ─────────────────────────────────────────
  it('S24: 工具注册请求 — LLM 返回 request_register_tool 时触发注册流程', async () => {
    const regRequest = {
      name: 'custom_tool',
      description: 'A custom tool',
      parameters: {},
      execute_code: 'return { success: true }',
      source: 'llm',
      signature: 'llm:auto:test',
      produces: ['tool_result'],
    };
    const { ctx } = createScenarioContext({
      apiResponses: [
        toolCallResponse('request_register_tool', regRequest, 'registering tool'),
        textResponse('Tool registered, proceeding'),
      ],
      registrarAccept: true,
    });

    await runWorkflow(ctx);

    // requestRegister 被调用
    const registrar = ctx.getModule('tool-registrar') as { requestRegister: ReturnType<typeof vi.fn> };
    expect(registrar.requestRegister).toHaveBeenCalledTimes(1);
    const callArg = registrar.requestRegister.mock.calls[0][0];
    expect(callArg.name).toBe('custom_tool');
    // intermediate 中有 tool_registered 实体
    const regEntities = ctx.anchorContext!.getIntermediateEntities()
      .filter((e) => e.type === 'tool_registered');
    expect(regEntities.length).toBe(1);
  });

  // ── S25: 验证器拒绝后重试 ─────────────────────────────────────
  it('S25: 验证器拒绝后重试 — output_type_match 返回 valid=false 后 resetOutput 重试', async () => {
    const verifier = await createVerifierModule();
    const transition = createTransition({
      outputEntity: { type: 'file', mustExist: true, description: 'expect file entity' },
    });

    // 第一轮：LLM 返回文本（产生 draft_output，不是 file 类型）
    const { ctx } = createScenarioContext({
      apiResponses: [
        textResponse('first attempt draft'),
        textResponse('second attempt with file'),
      ],
      transition,
    });

    // 运行 inner loop
    await runWorkflow(ctx);

    // 产出 draft_output
    const output = ctx.anchorContext!.getOutput();
    expect(output).toBeDefined();

    // 验证器检查：期望 file 类型，intermediate 无 file，preStanceOutput 是 draft_output
    // → draft_output 视为通用通过，所以 output_type_match 实际会通过
    // 这里测试验证器确实检查了 preStanceOutput
    const verifyResult = await verifier.verify(['output_type_match'], ctx.anchorContext!);
    // draft_output 始终通过（通用类型）
    expect(verifyResult.valid).toBe(true);

    // 模拟验证失败场景：手动修改 preStanceOutput 为不匹配的类型
    const actx = ctx.anchorContext as unknown as { _setPreStanceOutput: (e: DataEntity) => void };
    actx._setPreStanceOutput({
      id: 'mismatch',
      type: 'intermediate_data',
      content: 'wrong type',
      provenance: { anchorId: 'a-1' },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: 'mismatched type',
    });

    // 验证器现在应返回 valid=false
    const failResult = await verifier.verify(['output_type_match'], ctx.anchorContext!);
    expect(failResult.valid).toBe(false);
    expect(failResult.reason).toContain('file');

    // 重试：resetOutput 后重新运行
    ctx.anchorContext!.resetOutput();
    ctx.roundCount = 0;
    ctx.hasToolCalls = false;
    ctx.toolCalls = undefined;
    ctx.messages = [];
    ctx.finalResponse = null;

    await runWorkflow(ctx);

    // 重新产出了 output
    const newOutput = ctx.anchorContext!.getOutput();
    expect(newOutput).toBeDefined();
  });

  // ── S26: preStanceOutput 路径 ─────────────────────────────────
  it('S26: preStanceOutput 路径 — 验证器通过 preStanceOutput 命中', async () => {
    const verifier = await createVerifierModule();
    const transition = createTransition({
      outputEntity: { type: 'draft_output', mustExist: false, description: 'draft' },
    });

    const { ctx } = createScenarioContext({
      apiResponses: [textResponse('draft response')],
      transition,
    });

    await runWorkflow(ctx);

    // emit-and-stance 设置了 preStanceOutput
    expect(ctx.anchorContext!.getPreStanceOutput()).toBeDefined();
    const preStance = ctx.anchorContext!.getPreStanceOutput();
    expect(preStance!.type).toBe('draft_output');

    // 验证器检查：期望 draft_output，preStanceOutput 是 draft_output → 通过
    const result = await verifier.verify(['output_type_match'], ctx.anchorContext!);
    expect(result.valid).toBe(true);
  });

  // ── S27: memory 启用 ──────────────────────────────────────────
  it('S27: memory 启用 — buildPromptPhase 构建的 system prompt 包含 memory section', async () => {
    const memorySection = '## Memory\n- User prefers TypeScript';
    const buildForAnchor = vi.fn().mockResolvedValue({
      system: 'base system prompt',
      messages: [{ role: 'user', content: 'hello' }],
    });

    const { ctx } = createScenarioContext({
      memoryEnabled: true,
      memorySection,
      contextBuilderImpl: { name: 'context', buildForAnchor },
    });

    await buildAndCall(ctx);

    // messages[0] 是 system prompt，应包含 memory section
    expect(ctx.messages[0].role).toBe('system');
    expect(ctx.messages[0].content).toContain('base system prompt');
    expect(ctx.messages[0].content).toContain(memorySection);
    // memory 的 buildSystemPromptSection 被调用
    const memory = ctx.getModule('memory') as { getManager: () => { buildSystemPromptSection: ReturnType<typeof vi.fn> } };
    expect(memory.getManager().buildSystemPromptSection).toHaveBeenCalled();
  });

  // ── S28: skill 执行 ───────────────────────────────────────────
  it('S28: skill 执行 — LLM 返回 <skill=...> 格式调用，SkillManager.execute 被调用', async () => {
    const { ctx, mocks } = createScenarioContext({
      apiResponses: [
        // 第一轮：LLM 返回包含 skill 调用的文本
        { choices: [{ index: 0, message: { role: 'assistant', content: '<skill=code-review>src/index.ts</skill>' }, finishReason: 'stop' }] },
        // 第二轮：LLM 返回最终文本
        textResponse('Skill completed, here is the final answer'),
      ],
      skillResults: {
        'code-review': { success: true, output: 'Code review results', message: 'reviewed' },
      },
    });

    await runWorkflow(ctx);

    // SkillManager.execute 被调用
    expect(mocks.skillExecute).toHaveBeenCalledTimes(1);
    expect(mocks.skillExecute).toHaveBeenCalledWith(
      'code-review',
      'src/index.ts',
      expect.objectContaining({ workspaceDir: expect.any(String) }),
    );
    // intermediate 中有 tool_result（skill 结果）
    const skillResults = ctx.anchorContext!.getIntermediateEntities()
      .filter((e) => e.provenance.tool === 'skill:code-review');
    expect(skillResults.length).toBe(1);
    // finalResponse 是最终文本
    expect(ctx.finalResponse).toBe('Skill completed, here is the final answer');
  });

  // ── S29: abort 信号 ───────────────────────────────────────────
  it('S29: abort 信号 — abortSignal 在工具执行中途触发，执行正确停止', async () => {
    const controller = new AbortController();
    const { ctx, mocks } = createScenarioContext({
      apiResponses: [
        toolCallResponse('slow_tool', { delay: 100 }),
      ],
      toolResults: {
        slow_tool: { success: true, data: { done: true } },
      },
      abortSignal: controller.signal,
    });

    // 第一轮 build-and-call → 工具调用
    await buildAndCall(ctx);
    expect(ctx.hasToolCalls).toBe(true);

    // 在工具执行前触发 abort
    controller.abort();
    expect(ctx.abortSignal?.aborted).toBe(true);

    // 运行完整工作流 — StepExecutor 应在检测到 abort 后停止
    // 先执行 execute-tools（工具仍会执行，因为 execute-tools 本身不检查 abort）
    await executeTools(ctx);

    // 工具仍然被执行了（execute-tools 不检查 abortSignal，只传递给工具）
    expect(mocks.toolExecute).toHaveBeenCalledTimes(1);

    // StepExecutor 会在下一个步骤开始前检查 abort
    const executor = new StepExecutor({ maxSteps: 100 });
    // 重新运行完整工作流（abort 已触发，应在第一个步骤就停止）
    ctx.messages = [];
    ctx.executionLog = [];
    ctx.finalResponse = null;
    ctx.hasToolCalls = false;
    ctx.toolCalls = undefined;
    await executor.execute(anchorInnerLoop, ctx);

    // 由于 abort 已触发，capture-input 后应立即停止
    // StepExecutor 在步骤开始前检查 abort，所以 capture-input 可能不会执行
    // （取决于 abort 何时被检测到）
    // 关键验证：finalResponse 没有被设置（流程未完成）
    expect(ctx.finalResponse).toBeNull();
  });

  // ── S30: context 窗口溢出 ────────────────────────────────────
  it('S30: context 窗口溢出 — tokenBudget 很小时只保留高 importance 实体', async () => {
    // 创建多个实体，importance 不同
    const entities: DataEntity[] = [
      { id: 'e1', type: 'user_input', content: 'short', provenance: { anchorId: 'a-1' }, verified: false, dependencies: [], createdAt: 0, summary: 'e1', importance: 0.9 },
      { id: 'e2', type: 'document', content: 'A'.repeat(200), provenance: { anchorId: 'a-1' }, verified: false, dependencies: [], createdAt: 0, summary: 'e2 long', importance: 0.3 },
      { id: 'e3', type: 'tool_result', content: 'B'.repeat(100), provenance: { anchorId: 'a-1' }, verified: false, dependencies: [], createdAt: 0, summary: 'e3 medium', importance: 0.7 },
    ];

    // 模拟 ContextBuilderModule 的裁剪逻辑
    const buildForAnchor = vi.fn(async (params: {
      entities: DataEntity[];
      tokenBudget: number;
    }) => {
      // 按 importance 降序排序
      const sorted = [...params.entities].sort(
        (a, b) => (b.importance ?? 0) - (a.importance ?? 0)
      );
      // 在 token 预算内选择实体
      const messages: { role: string; content: string }[] = [];
      let used = 0;
      for (const entity of sorted) {
        const content = typeof entity.content === 'string'
          ? entity.content
          : JSON.stringify(entity.content);
        const tokens = Math.ceil(content.length / 4);
        if (used + tokens > params.tokenBudget) continue;
        messages.push({ role: 'user', content });
        used += tokens;
      }
      return { system: 'system', messages };
    });

    // 自定义 anchorContext，包含 importance 不同的实体
    const actx = createAnchorContext();
    // 将实体加入 intermediate
    for (const e of entities) {
      actx.addEntity(e);
    }

    const { ctx } = createScenarioContext({
      apiResponses: [textResponse('response')],
      tokenBudget: 30, // 很小的预算：e1(2)+e3(25)=27 可装下，e2(50) 超出
      contextBuilderImpl: { name: 'context', buildForAnchor },
    });
    ctx.anchorContext = actx;

    await buildAndCall(ctx);

    // buildForAnchor 被调用，传入了 tokenBudget=30
    expect(buildForAnchor).toHaveBeenCalledTimes(1);
    const callArg = buildForAnchor.mock.calls[0][0];
    expect(callArg.tokenBudget).toBe(30);

    // 验证裁剪：messages 中应优先包含高 importance 的实体
    // e1 (importance=0.9, ~2 tokens) 和 e3 (importance=0.7, ~25 tokens) 应被包含
    // e2 (importance=0.3, ~50 tokens) 应被跳过（超出预算）
    const messageContents = ctx.messages.map((m) => m.content ?? '');
    // system prompt 应存在
    expect(messageContents.some((c) => c.includes('system') || c === 'system')).toBe(true);
    // 高 importance 的 'short' 应被包含
    expect(messageContents.some((c) => c === 'short')).toBe(true);
    // 低 importance 的长内容应被排除
    expect(messageContents.some((c) => c.includes('A'.repeat(50)))).toBe(false);
  });
});
