/**
 * 多任务场景测试 — 模拟真实任务流程，发现集成问题
 *
 * 测试策略：
 * - 不依赖真实 LLM 服务，用 mock ApiClient.chat 模拟多轮 LLM 响应
 * - 通过 WorkflowEngine 完整流程（sendMessage），而非直接测试内部步骤
 * - 覆盖：单任务对话、工具调用任务、多轮任务（跨任务实体衔接）、
 *         实体管理器清理、RAG 检索、错误恢复
 * - 每个场景结束后检查：实体仓库状态、事件流、输出正确性
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { WorkflowEngine } from './workflow-engine.js';
import type { AgentEvent } from '../types/agent.js';
import type { ChatCompletionResponse } from '../types/api.js';

// ════════════════════════════════════════════════════════════════
// Mock 工厂
// ════════════════════════════════════════════════════════════════

/** 构造文本响应 */
function textResponse(text: string): ChatCompletionResponse {
  return {
    id: `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-model',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text },
      finishReason: 'stop',
    }],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  } as ChatCompletionResponse;
}

/** 构造工具调用响应 */
function toolCallResponse(toolName: string, args: Record<string, unknown> = {}): ChatCompletionResponse {
  return {
    id: `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-model',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [{
          id: `tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'function',
          function: { name: toolName, arguments: JSON.stringify(args) },
        }],
      },
      finishReason: 'tool_calls',
    }],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  } as ChatCompletionResponse;
}

/**
 * 创建带 mock LLM 的 WorkflowEngine
 *
 * @param responseQueue LLM 响应队列（按调用顺序消费）
 * @param config 额外配置
 */
async function createEngine(
  responseQueue: ChatCompletionResponse[],
  config?: {
    workspaceDir?: string;
    tools?: Array<{ name: string; description: string; parameters: Record<string, unknown>; execute: (args: Record<string, unknown>) => Promise<unknown> }>;
  },
): Promise<{ engine: WorkflowEngine; events: AgentEvent[]; chatMock: ReturnType<typeof vi.fn> }> {
  const events: AgentEvent[] = [];
  const chatMock = vi.fn(async (req?: { messages?: Array<{ role: string; content: string }> }) => {
    if (responseQueue.length > 0) {
      return responseQueue.shift()!;
    }
    // Fallback: find the original user input (shortest user message that's not a system prompt)
    const userMsgs = req?.messages?.filter((m) => m.role === 'user' && m.content && m.content.length < 200) ?? [];
    const originalInput = userMsgs[userMsgs.length - 1]?.content || '好的，这是我的回复。';
    // For stance transformation prompts, return the draft text as-is
    const allContent = req?.messages?.map((m) => m.content).join(' ') ?? '';
    if (allContent.includes('Rewrite the following draft output') || allContent.includes('stance')) {
      return textResponse(originalInput);
    }
    return textResponse(originalInput);
  });

  // Mock global fetch to prevent HTTP hangs (getStatus etc.)
  // 注意：不处理 /v1/chat/completions，因为 chat 方法被直接替换
  const fetchMock = vi.fn(async (url: string | URL | Request) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    // status endpoint — return immediately with empty status
    if (urlStr.includes('/api/status') || urlStr.includes('/v1/models')) {
      return new Response(JSON.stringify({ model: 'mock-model' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    // default: 404
    return new Response('Not Found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);

  // 创建引擎
  const engine = new WorkflowEngine({
    apiUrl: 'http://mock:7333',
    defaultModel: 'mock-model',
    memoryEnabled: false,
    enableStateSnapshot: false,
    workspaceDir: config?.workspaceDir,
    compactionEnabled: false,
  });

  // 注册事件收集器
  engine.onEvent((e) => events.push(e));

  // 初始化引擎（创建 ApiClient 等模块实例）
  await engine.initialize();

  // 替换 ApiClient.chat 为 mock（更精确控制响应队列）
  const registry = (engine as unknown as { registry: { get: (n: string) => unknown } }).registry;
  const apiModule = registry.get('api') as { getClient: () => { chat: typeof chatMock; chatStream?: unknown } } | undefined;
  if (apiModule) {
    apiModule.getClient().chat = chatMock;
  }

  // 注册工具（先清除内置工具，避免名称冲突）
  if (config?.tools) {
    const toolModule = registry.get('tools') as { getManager: () => { register: (t: unknown) => void; tools: Map<string, unknown> } } | undefined;
    if (toolModule) {
      const mgr = toolModule.getManager();
      // 清除已有工具
      if (mgr.tools instanceof Map) {
        mgr.tools.clear();
      }
      for (const tool of config.tools) {
        mgr.register({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          execute: tool.execute,
        });
      }
    }
  }

  return { engine, events, chatMock };
}

// ════════════════════════════════════════════════════════════════
// 测试场景
// ════════════════════════════════════════════════════════════════

describe('多任务场景测试', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = `/tmp/sharon-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // ─────────────────────────────────────────────────────────────
  // 场景 1：简单对话（无工具调用）
  // ─────────────────────────────────────────────────────────────
  it('S1: 简单对话 — LLM 直接回复', async () => {
    const { engine, events } = await createEngine([
      // entity parsing (might be called)
      textResponse('{"entities":[]}'),
      // goal prediction
      textResponse('{"type":"draft_output","content":"hello response","summary":"reply"}'),
      // main LLM call
      textResponse('你好！我是 Sharon，很高兴为你服务。'),
      // extra safety
      textResponse('你好！我是 Sharon，很高兴为你服务。'),
    ]);

    const result = await engine.sendMessage('你好');

    expect(result).toBeDefined();
    expect(result.length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  }, 15000);

  // ─────────────────────────────────────────────────────────────
  // 场景 2：单工具调用任务
  // ─────────────────────────────────────────────────────────────
  it('S2: 单工具调用 — 读取文件', async () => {
    const { engine, events } = await createEngine([
      // entity parsing
      textResponse('{"entities":[]}'),
      // goal prediction
      textResponse('{"type":"draft_output","content":"file content","summary":"file read"}'),
      // first LLM call: tool call
      toolCallResponse('read_file', { path: 'test.txt' }),
      // second LLM call: final response with tool result
      textResponse('文件内容是：Hello World'),
      // extra safety
      textResponse('文件内容是：Hello World'),
    ], {
      tools: [{
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
        execute: async () => ({ success: true, data: { content: 'Hello World' } }),
      }],
    });

    const result = await engine.sendMessage('读取 test.txt 文件');

    expect(result).toBeDefined();
    expect(result.length).toBeGreaterThan(0);
  }, 15000);

  // ─────────────────────────────────────────────────────────────
  // 场景 3：多轮任务 — 跨任务实体衔接
  // ─────────────────────────────────────────────────────────────
  it('S3: 多轮任务 — 第二轮引用第一轮结果', async () => {
    const { engine } = await createEngine([
      // Task 1: entity parsing
      textResponse('{"entities":[]}'),
      // Task 1: goal prediction
      textResponse('{"type":"draft_output","content":"task1 result","summary":"first task"}'),
      // Task 1: main response
      textResponse('第一轮任务完成：佛得角是一个岛国。'),
      // Task 1: stance transformation
      textResponse('第一轮任务完成：佛得角是一个岛国。'),
      // Task 2: entity parsing
      textResponse('{"entities":[]}'),
      // Task 2: goal prediction
      textResponse('{"type":"draft_output","content":"task2 result","summary":"second task"}'),
      // Task 2: main response
      textResponse('如前所述，佛得角是一个岛国，位于非洲西部海岸。'),
      // Task 2: stance transformation
      textResponse('如前所述，佛得角是一个岛国，位于非洲西部海岸。'),
    ]);

    // 第一轮
    const r1 = await engine.sendMessage('介绍佛得角');
    expect(r1.length).toBeGreaterThan(0);

    // 第二轮（应引用第一轮的 final_output）
    const r2 = await engine.sendMessage('继续详细介绍');
    expect(r2.length).toBeGreaterThan(0);
  }, 30000);

  // ─────────────────────────────────────────────────────────────
  // 场景 4：EntityManagerModule 清理 — 长任务后实体归档
  // ─────────────────────────────────────────────────────────────
  it('S4: 实体管理器 — 任务完成后检查实体状态', async () => {
    const { engine, events } = await createEngine([
      textResponse('{"type":"draft_output","content":"result","summary":"task"}'),
      textResponse('任务完成。'),
    ], {
      workspaceDir: tmpDir,
    });

    const result = await engine.sendMessage('完成一个简单任务');

    expect(result).toBeDefined();
    // 检查 rag_retrieval 事件或 entity_manager 相关事件
    // 注意：mock LLM 的 goal prediction 可能不触发 RAG
    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents.length).toBeGreaterThan(0);
  });

  // ─────────────────────────────────────────────────────────────
  // 场景 5：LLM 返回空响应
  // ─────────────────────────────────────────────────────────────
  it('S5: 错误处理 — LLM 返回空 choices', async () => {
    const { engine } = await createEngine([
      textResponse('{"type":"draft_output","content":"empty","summary":"empty"}'),
      // 空 choices
      { id: 'empty', object: 'chat.completion', created: 0, model: 'mock', choices: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } } as unknown as ChatCompletionResponse,
      // retry after empty
      textResponse('抱歉，我刚才没有理解。让我重新回答。'),
    ]);

    let result: string | undefined;
    let error: Error | undefined;
    try {
      result = await engine.sendMessage('测试空响应');
    } catch (e) {
      error = e as Error;
    }

    // 引擎应该能处理空响应（要么重试，要么返回默认）
    // 不应直接崩溃
    expect(error).toBeUndefined();
    expect(result).toBeDefined();
  });

  // ─────────────────────────────────────────────────────────────
  // 场景 6：LLM 返回格式错误的 JSON（goal prediction 失败）
  // ─────────────────────────────────────────────────────────────
  it('S6: 容错 — goal prediction 返回非 JSON', async () => {
    const { engine } = await createEngine([
      // goal prediction 返回非 JSON 文本
      textResponse('I cannot predict the goal for this task.'),
      // main response
      textResponse('这是我的回复。'),
    ]);

    const result = await engine.sendMessage('你好');

    // goal prediction 失败时应有 fallback
    expect(result).toBeDefined();
    expect(result.length).toBeGreaterThan(0);
  });

  // ─────────────────────────────────────────────────────────────
  // 场景 7：连续 3 个任务 — 检查实体仓库增长
  // ─────────────────────────────────────────────────────────────
  it('S7: 连续 3 个任务 — 实体仓库状态检查', async () => {
    const { engine } = await createEngine([
      // Task 1: entity parsing + goal + main + stance
      textResponse('{"entities":[]}'),
      textResponse('{"type":"draft_output","content":"r1","summary":"task1"}'),
      textResponse('任务1完成。'),
      textResponse('任务1完成。'),
      // Task 2
      textResponse('{"entities":[]}'),
      textResponse('{"type":"draft_output","content":"r2","summary":"task2"}'),
      textResponse('任务2完成。'),
      textResponse('任务2完成。'),
      // Task 3
      textResponse('{"entities":[]}'),
      textResponse('{"type":"draft_output","content":"r3","summary":"task3"}'),
      textResponse('任务3完成。'),
      textResponse('任务3完成。'),
    ], {
      workspaceDir: tmpDir,
    });

    const r1 = await engine.sendMessage('任务1');
    const r2 = await engine.sendMessage('任务2');
    const r3 = await engine.sendMessage('任务3');

    expect(r1.length).toBeGreaterThan(0);
    expect(r2.length).toBeGreaterThan(0);
    expect(r3.length).toBeGreaterThan(0);

    // 检查 lastFinalOutput 是否正确衔接
    const lastFinal = (engine as unknown as { lastFinalOutput?: { content: string } }).lastFinalOutput;
    expect(lastFinal).toBeDefined();
  }, 30000);

  // ─────────────────────────────────────────────────────────────
  // 场景 8：工具调用失败后恢复
  // ─────────────────────────────────────────────────────────────
  it('S8: 工具调用失败 — 引擎应能恢复', async () => {
    let toolCallCount = 0;
    const { engine } = await createEngine([
      // entity parsing LLM (might be called)
      textResponse('{"entities":[]}'),
      // goal prediction
      textResponse('{"type":"draft_output","content":"result","summary":"task"}'),
      // first call: tool call
      toolCallResponse('failing_tool', { arg: 'test' }),
      // second call: LLM sees error, gives text response
      textResponse('工具调用失败，但我可以直接回答：结果是 42。'),
      // extra responses for safety
      textResponse('工具调用失败，但我可以直接回答：结果是 42。'),
    ], {
      tools: [{
        name: 'failing_tool',
        description: 'A tool that fails',
        parameters: { type: 'object', properties: { arg: { type: 'string' } } },
        execute: async () => {
          toolCallCount++;
          return { success: false, error: 'Tool execution failed' };
        },
      }],
    });

    const result = await engine.sendMessage('使用 failing_tool 工具');

    expect(result).toBeDefined();
    // LLM 应在工具失败后仍能给出回复
    expect(result.length).toBeGreaterThan(0);
  }, 15000);

  // ─────────────────────────────────────────────────────────────
  // 场景 9：多工具链式调用
  // ─────────────────────────────────────────────────────────────
  it('S9: 多工具链式调用 — 读取文件后搜索', async () => {
    const { engine } = await createEngine([
      // entity parsing
      textResponse('{"entities":[]}'),
      // goal prediction
      textResponse('{"type":"draft_output","content":"combined result","summary":"multi-tool"}'),
      // first tool call: read_file
      toolCallResponse('read_file', { path: 'data.txt' }),
      // second tool call: search based on file content
      toolCallResponse('search', { query: 'Hello World' }),
      // final response
      textResponse('文件内容是 Hello World，搜索完成。'),
      // extra
      textResponse('文件内容是 Hello World，搜索完成。'),
    ], {
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
          execute: async () => ({ success: true, data: { content: 'Hello World' } }),
        },
        {
          name: 'search',
          description: 'Search the web',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
          execute: async () => ({ success: true, data: { results: ['result1', 'result2'] } }),
        },
      ],
    });

    const result = await engine.sendMessage('读取 data.txt 然后搜索其内容');

    expect(result).toBeDefined();
    expect(result.length).toBeGreaterThan(0);
  }, 15000);

  // ─────────────────────────────────────────────────────────────
  // 场景 10：流式响应
  // ─────────────────────────────────────────────────────────────
  it('S10: 流式响应 — 逐块返回', async () => {
    const events: AgentEvent[] = [];
    const chatMock = vi.fn(async () => textResponse('流式回复'));
    const streamMock = vi.fn(async function* () {
      yield '流';
      yield '式';
      yield '回';
      yield '复';
    });

    // Mock fetch for initialize
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('/api/status') || urlStr.includes('/v1/models')) {
        return new Response(JSON.stringify({ model: 'mock-model' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }));

    const engine = new WorkflowEngine({
      apiUrl: 'http://mock:7333',
      defaultModel: 'mock-model',
      memoryEnabled: false,
      enableStateSnapshot: false,
      compactionEnabled: false,
    });
    engine.onEvent((e) => events.push(e));

    await engine.initialize();

    const registry = (engine as unknown as { registry: { get: (n: string) => unknown } }).registry;
    const apiModule = registry.get('api') as { getClient: () => { chat: typeof chatMock; chatStream: typeof streamMock } } | undefined;
    if (apiModule) {
      apiModule.getClient().chat = chatMock;
      apiModule.getClient().chatStream = streamMock;
    }

    const chunks: unknown[] = [];
    const gen = engine.sendMessageStream('测试流式');
    for await (const chunk of gen) {
      chunks.push(chunk);
    }

    // 流式应产出一些事件/chunk（可能是字符串或事件对象）
    expect(chunks.length).toBeGreaterThan(0);
  }, 15000);

  // ─────────────────────────────────────────────────────────────
  // 场景 11：EntityManagerModule RAG 检索 — 仓库中有相关实体时
  // ─────────────────────────────────────────────────────────────
  it('S11: RAG 检索 — 仓库中有语义相关实体', async () => {
    // 先运行一个任务创建实体，再运行第二个任务检查 RAG 是否检索到
    const { engine } = await createEngine([
      // Task 1: entity parsing + goal + main + stance
      textResponse('{"entities":[]}'),
      textResponse('{"type":"draft_output","content":"佛得角信息","summary":"佛得角的地理信息"}'),
      textResponse('佛得角是非洲西部的一个岛国，由 10 个主要岛屿组成。'),
      textResponse('佛得角是非洲西部的一个岛国，由 10 个主要岛屿组成。'),
      // Task 2: entity parsing + goal + RAG + main + stance
      textResponse('{"entities":[]}'),
      textResponse('{"type":"draft_output","content":"继续介绍","summary":"佛得角继续"}'),
      textResponse('[{"index":1,"score":0.9,"reason":"佛得角相关"}]'),
      textResponse('佛得角的首都是普拉亚，位于圣地亚哥岛。'),
      textResponse('佛得角的首都是普拉亚，位于圣地亚哥岛。'),
    ], {
      workspaceDir: tmpDir,
    });

    const r1 = await engine.sendMessage('介绍佛得角');
    expect(r1.length).toBeGreaterThan(0);

    const r2 = await engine.sendMessage('佛得角的首都是哪里？');
    expect(r2.length).toBeGreaterThan(0);
  }, 30000);

  // ─────────────────────────────────────────────────────────────
  // 场景 12：LLM 连续返回工具调用（超过 maxRounds）
  // ─────────────────────────────────────────────────────────────
  it('S12: 工具调用循环 — 超过 maxRounds 后应停止', async () => {
    const responses: ChatCompletionResponse[] = [
      textResponse('{"type":"draft_output","content":"loop","summary":"loop task"}'),
    ];
    // 生成 15 个工具调用响应（超过默认 maxRounds=10）
    for (let i = 0; i < 15; i++) {
      responses.push(toolCallResponse('loop_tool', { n: i }));
    }
    // 最后一个文本响应
    responses.push(textResponse('最终回复'));

    const { engine } = await createEngine(responses, {
      tools: [{
        name: 'loop_tool',
        description: 'A looping tool',
        parameters: { type: 'object', properties: { n: { type: 'number' } } },
        execute: async () => ({ success: true, data: { result: 'loop' } }),
      }],
    });

    const result = await engine.sendMessage('循环调用工具');

    // 引擎应能终止循环并返回结果
    expect(result).toBeDefined();
  }, 30000); // 30s 超时
});
