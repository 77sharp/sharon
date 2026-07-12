/**
 * 工作流集成场景测试（S48-S50）
 *
 * 通过 mock LLM API + ToolModule，运行 anchorInnerLoop 4 步流程，
 * 验证简单对话、工具任务、文件操作三种端到端场景。
 *
 * Mock 策略：
 * - mock ApiModule.getClient().chat() 返回预设 LLM 响应序列
 * - mock ToolModule.getManager().execute() 返回工具执行结果
 * - 使用 StepExecutor 驱动 anchorInnerLoop 4 步流程
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { anchorInnerLoop } from './workflows/anchor-inner-loop.js';
import { StepExecutor } from './index.js';
import type { WorkflowContext } from './types.js';
import type {
  AnchorContext,
  Anchor,
  DataEntity,
} from '../src/core/anchor/types.js';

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

function createMockAnchorContext(): AnchorContext {
  const user = makeEntity({ type: 'user_input', content: 'hello' });
  const stance = makeEntity({
    type: 'system_stance',
    content: { tone: 'friendly' },
  });
  const anchor: Anchor = {
    id: 'a-1',
    name: 'IntegrationAnchor',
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

interface ApiResponse {
  content?: string;
  toolCalls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
  finishReason?: string;
}

function createIntegrationContext(opts: {
  apiResponses: ApiResponse[];
  toolExecuteResult?: (name: string, args: Record<string, unknown>) => { success: boolean; data: unknown };
} = { apiResponses: [{ content: 'ok', finishReason: 'stop' }] }): WorkflowContext {
  const modules = new Map<string, unknown>();

  // Prompt module
  modules.set('prompt', { name: 'prompt' });

  // Context builder module
  const buildForAnchor = vi.fn().mockResolvedValue({
    system: 'You are a helpful assistant.',
    messages: [{ role: 'user', content: 'hello' }],
  });
  modules.set('context', { name: 'context', buildForAnchor });

  // API module with response sequence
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

  // Tools module
  const defaultToolResult = (name: string) => ({
    success: true,
    data: `result from ${name}`,
  });
  modules.set('tools', {
    name: 'tools',
    getManager: () => ({
      execute: vi.fn().mockImplementation((name: string, args: Record<string, unknown>) => {
        return Promise.resolve(
          opts.toolExecuteResult
            ? opts.toolExecuteResult(name, args)
            : defaultToolResult(name),
        );
      }),
      toApiFormat: () => [],
      get: () => undefined,
      getAll: () => [],
    }),
  });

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

// === 测试 ===

describe('工作流集成场景测试 (S48-S50)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('S48: 简单对话 — LLM 返回纯文本，4 步流程执行，finalResponse 非空', async () => {
    const ctx = createIntegrationContext({
      apiResponses: [
        { content: '你好！我是助手，有什么可以帮你的吗？', finishReason: 'stop' },
      ],
    });

    const executor = new StepExecutor();
    await executor.execute(anchorInnerLoop, ctx);

    // finalResponse 非空
    expect(ctx.finalResponse).toBeTruthy();
    expect(ctx.finalResponse).toContain('你好');

    // 无工具调用
    expect(ctx.hasToolCalls).toBe(false);

    // executionLog 包含 4+ 条 entry（4 步流程）
    expect(ctx.executionLog.length).toBeGreaterThanOrEqual(4);

    // 验证 4 步都执行了
    const steps = new Set(ctx.executionLog.map((e: any) => e.step));
    expect(steps.has('capture-input')).toBe(true);
    expect(steps.has('build-and-call')).toBe(true);
    expect(steps.has('emit-and-stance')).toBe(true);
  });

  it('S49: 工具任务 — LLM 先返回 tool_call，工具返回结果后 LLM 返回文本', async () => {
    const ctx = createIntegrationContext({
      apiResponses: [
        {
          content: '正在搜索...',
          toolCalls: [
            {
              id: 'tc-1',
              type: 'function',
              function: {
                name: 'web_search',
                arguments: '{"query":"X"}',
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '根据搜索结果，X 的总结如下：...',
          finishReason: 'stop',
        },
      ],
      toolExecuteResult: (name) => ({
        success: true,
        data: `搜索结果: 关于 X 的详细信息`,
      }),
    });

    const executor = new StepExecutor();
    await executor.execute(anchorInnerLoop, ctx);

    // finalResponse 非空
    expect(ctx.finalResponse).toBeTruthy();
    expect(ctx.finalResponse).toContain('总结');

    // 工具被执行（executionLog 中有 execute-tools + toolName 的 entry）
    const toolEntries = ctx.executionLog.filter(
      (e: any) => e.toolName === 'web_search',
    );
    expect(toolEntries.length).toBeGreaterThan(0);

    // checkpoints 非空（工具调用后创建 checkpoint）
    expect(ctx.checkpoints.length).toBeGreaterThan(0);

    // intermediate 中有 tool_result 实体
    const intermediates = ctx.anchorContext!.getIntermediateEntities();
    const toolResults = intermediates.filter((e) => e.type === 'tool_result');
    expect(toolResults.length).toBeGreaterThan(0);
  });

  it('S50: 文件操作 — LLM 返回 execute_shell_command 工具调用，工具返回文件内容', async () => {
    const ctx = createIntegrationContext({
      apiResponses: [
        {
          content: '正在读取文件...',
          toolCalls: [
            {
              id: 'tc-1',
              type: 'function',
              function: {
                name: 'execute_shell_command',
                arguments: '{"command":"cat file.txt"}',
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '文件内容分析如下：该文件包含重要配置信息。',
          finishReason: 'stop',
        },
      ],
      toolExecuteResult: (name, args) => ({
        success: true,
        data: `file content: ${(args as any).command || 'unknown'}`,
      }),
    });

    const executor = new StepExecutor();
    await executor.execute(anchorInnerLoop, ctx);

    // finalResponse 非空
    expect(ctx.finalResponse).toBeTruthy();
    expect(ctx.finalResponse).toContain('分析');

    // execute_shell_command 工具被执行
    const toolEntries = ctx.executionLog.filter(
      (e: any) => e.toolName === 'execute_shell_command',
    );
    expect(toolEntries.length).toBeGreaterThan(0);

    // checkpoints 非空
    expect(ctx.checkpoints.length).toBeGreaterThan(0);

    // intermediate 中有 tool_result 实体
    const intermediates = ctx.anchorContext!.getIntermediateEntities();
    const toolResults = intermediates.filter((e) => e.type === 'tool_result');
    expect(toolResults.length).toBeGreaterThan(0);
  });
});
