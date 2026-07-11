/**
 * Agent 核心模块测试
 * 测试 Agent 类的初始化、配置管理、消息发送和会话操作
 * 
 * 测试覆盖范围：
 * - constructor: 默认配置和自定义配置创建
 * - getConfig: 配置获取和不可变性
 * - updateConfig: 配置更新
 * - tools: 工具管理器访问
 * - session: 会话管理器访问
 * - onEvent: 事件处理器注册和触发
 * - sendMessage: 消息发送和响应接收
 * - clearSession / resetSession: 会话清理和重置
 * - isAgentRunning: 运行状态追踪
 * - getHistory: 对话历史获取
 * 
 * Mock 策略：
 * - 使用 vi.spyOn(global, 'fetch') mock API 请求
 * - 返回固定的聊天补全响应（content: "Test response"）
 * - afterEach 中恢复所有 mock
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Agent } from './agent.js';
import type { AgentEvent } from '../types/agent.js';

describe('Agent', () => {
  let agent: Agent;

  /** 每个测试前创建 Agent 实例、mock fetch 并初始化所有模块 */
  beforeEach(async () => {
    agent = new Agent({
      apiUrl: 'http://localhost:7333',
      defaultModel: 'test-model',
      maxToolRounds: 5
    });

    /** Mock fetch 返回固定的聊天补全响应和服务器状态 */
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (url?.toString().includes('/v1/chat/completions')) {
        return {
          ok: true,
          json: () =>
            Promise.resolve({
              id: 'chatcmpl-test',
              object: 'chat.completion',
              created: Date.now(),
              model: 'test-model',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'Test response' },
                  finishReason: 'stop'
                }
              ],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
            })
        } as Response;
      }
      if (url?.toString().includes('/api/status')) {
        return {
          ok: true,
          json: () => Promise.resolve({ running: true, model: 'test-model' })
        } as Response;
      }
      return { ok: true, json: () => Promise.resolve({}) } as Response;
    });

    /** 初始化所有模块 */
    await agent.initialize();
  });

  /** 每个测试后恢复所有 mock */
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * 构造函数测试套件
   * 验证 Agent 的初始化行为
   */
  describe('constructor', () => {
    /** 验证使用默认配置创建 Agent */
    it('should create agent with default config', () => {
      const defaultAgent = new Agent();
      expect(defaultAgent.getConfig()).toBeDefined();
    });

    /** 验证使用自定义配置创建 Agent */
    it('should create agent with custom config', () => {
      const config = agent.getConfig();
      expect(config.apiUrl).toBe('http://localhost:7333');
      expect(config.defaultModel).toBe('test-model');
      expect(config.maxToolRounds).toBe(5);
    });
  });

  /**
   * 配置获取测试套件
   * 验证 getConfig 返回配置副本而非引用
   */
  describe('getConfig', () => {
    /** 验证两次调用返回相等但不同的对象（不可变副本） */
    it('should return immutable config copy', () => {
      const config1 = agent.getConfig();
      const config2 = agent.getConfig();
      expect(config1).toEqual(config2);
      expect(config1).not.toBe(config2);
    });
  });

  /**
   * 配置更新测试套件
   * 验证 updateConfig 正确合并新配置
   */
  describe('updateConfig', () => {
    /** 验证更新后配置值发生变化 */
    it('should update configuration', () => {
      agent.updateConfig({ temperature: 0.9 });
      expect(agent.getConfig().temperature).toBe(0.9);
    });
  });

  /**
   * 工具管理器访问测试套件
   */
  describe('tools', () => {
    /** 验证 getTools() 返回有效的工具管理器 */
    it('should provide access to tool manager', () => {
      const tools = agent.getTools();
      expect(tools).toBeDefined();
      expect(typeof tools.register).toBe('function');
    });
  });

  /**
   * 会话管理器访问测试套件
   */
  describe('session', () => {
    /** 验证 getSession() 返回有效的会话管理器 */
    it('should provide access to session', () => {
      const session = agent.getSession();
      expect(session).toBeDefined();
      expect(typeof session.addMessage).toBe('function');
    });
  });

  /**
   * 事件系统测试套件
   * 验证事件处理器的注册、触发和取消
   */
  describe('onEvent', () => {
    /** 验证注册事件处理器后返回取消注册函数 */
    it('should register event handler', () => {
      const handler = vi.fn();
      const unsubscribe = agent.onEvent(handler);

      expect(typeof unsubscribe).toBe('function');

      unsubscribe();
    });

    /** 验证 Agent 操作时事件处理器被调用 */
    it('should call handler on events', async () => {
      const handler = vi.fn();
      agent.onEvent(handler);

      try {
        await agent.sendMessage('Test');
      } catch {}

      expect(handler).toHaveBeenCalled();

      agent.onEvent(handler)();
    });
  });

  /**
   * 消息发送测试套件
   * 验证消息发送的完整流程
   */
  describe('sendMessage', () => {
    /** 验证发送消息后收到经 stance 转换的最终响应（Part II Task 18：默认 LLM 驱动） */
    it('should send message and receive final response', async () => {
      const response = await agent.sendMessage('Hello');
      // LLM 驱动模式：使用 mock LLM 转换后的输出
      expect(response).toContain('Test response');
    });

    /** 验证用户消息被添加到会话历史 */
    it('should add user message to session', async () => {
      await agent.sendMessage('Hello');
      const messages = agent.getSession().getMessages();
      const userMsgs = messages.filter((m) => m.role === 'user');
      expect(userMsgs).toHaveLength(1);
      expect(userMsgs[0].content).toBe('Hello');
    });

    /** 验证助手响应被添加到会话历史 */
    it('should add assistant response to session', async () => {
      await agent.sendMessage('Hello');
      const messages = agent.getSession().getMessages();
      const assistantMsgs = messages.filter((m) => m.role === 'assistant');
      expect(assistantMsgs).toHaveLength(1);
      expect(assistantMsgs[0].content).toBe('Test response');
    });
  });

  /**
   * 会话清空测试套件
   */
  describe('clearSession', () => {
    /** 验证清空后消息数量为 0 */
    it('should clear session messages', async () => {
      await agent.sendMessage('Hello');
      agent.clearSession();
      expect(agent.getSession().getMessageCount()).toBe(0);
    });
  });

  /**
   * 会话重置测试套件
   */
  describe('resetSession', () => {
    /** 验证重置后消息清空且会话 ID 更新 */
    it('should reset session completely', async () => {
      await agent.sendMessage('Hello');
      agent.resetSession();
      const session = agent.getSession();
      expect(session.getMessageCount()).toBe(0);
      expect(session.id).not.toBe('');
    });
  });

  /**
   * 运行状态测试套件
   * 验证 Agent 运行状态的正确追踪
   */
  describe('isAgentRunning', () => {
    /** 验证运行状态在消息发送期间为 true，完成后为 false */
    it('should track running state', async () => {
      expect(agent.isAgentRunning()).toBe(false);

      const promise = agent.sendMessage('Test');
      expect(agent.isAgentRunning()).toBe(true);

      await promise;
      expect(agent.isAgentRunning()).toBe(false);
    });
  });

  /**
   * 对话历史测试套件
   */
  describe('getHistory', () => {
    /** 验证获取的对话历史包含用户和助手消息 */
    it('should return conversation history', async () => {
      await agent.sendMessage('Hello');
      const history = agent.getHistory();
      expect(history.length).toBeGreaterThanOrEqual(2);
    });
  });

  /**
   * 流式消息测试套件
   */
  describe('sendMessageStream', () => {
    /** 验证流式响应会 emit stream_delta 和 stream_end 事件 */
    it('should emit stream events for content', async () => {
      const events: AgentEvent[] = [];
      agent.onEvent((event) => events.push(event));

      vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
        if (url?.toString().includes('/v1/chat/completions')) {
          const encoder = new TextEncoder();
          const sseLines = [
            'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":null}]}',
            'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"content":" world"},"finish_reason":null}]}',
            'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
            'data: [DONE]',
            ''
          ].join('\n');
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sseLines));
              controller.close();
            }
          });
          return { ok: true, body: stream } as Response;
        }
        return { ok: true, json: () => Promise.resolve({}) } as Response;
      });

      const generator = agent.sendMessageStream('Hi');
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of generator) {
        // 流式事件由事件处理器收集
      }

      const deltas = events.filter((e) => e.type === 'stream_delta');
      expect(deltas.length).toBeGreaterThan(0);

      const endEvent = events.find((e) => e.type === 'stream_end');
      expect(endEvent).toBeDefined();
      expect((endEvent!.data as { hasToolCalls: boolean }).hasToolCalls).toBe(false);
      expect((endEvent!.data as { fullContent: string }).fullContent).toContain('Hello world');
      // Part II Task 18：默认 LLM 驱动，不再注入 [tone: friendly] 前缀
    });

    /** 验证流式工具调用会被执行并发事件 */
    it('should execute tool calls in streaming mode', async () => {
      const events: AgentEvent[] = [];
      agent.onEvent((event) => events.push(event));

      // 注册一个简单的测试工具，描述需覆盖 user_input -> final_output 才能被锚点规划器选中
      agent.getTools().register({
        name: 'test_tool',
        description: 'Generate final_output from user_input using test_tool',
        parameters: {
          value: { type: 'string', description: 'input value' }
        },
        async execute(args: Record<string, unknown>) {
          return { success: true, data: `got ${args.value}` };
        }
      });

      let callCount = 0;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, options: RequestInit | undefined) => {
        if (url?.toString().includes('/v1/chat/completions')) {
          const body = typeof options?.body === 'string' ? JSON.parse(options.body) : {};
          const isStream = body.stream === true;

          if (!isStream) {
            return {
              ok: true,
              json: () => Promise.resolve({
                id: 'chatcmpl-test',
                object: 'chat.completion',
                created: Date.now(),
                model: 'test-model',
                choices: [{ index: 0, message: { role: 'assistant', content: 'Test response' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
              })
            } as Response;
          }

          callCount++;
          const encoder = new TextEncoder();
          const sseLines = callCount === 1
            ? [
                'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}',
                'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"test_tool","arguments":"{\\"value\\":\\"hello\\"}"}}]},"finish_reason":null}]}',
                'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":""}}]},"finish_reason":"tool_calls"}]}',
                'data: [DONE]',
                ''
              ]
            : [
                'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":"Done"},"finish_reason":null}]}',
                'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
                'data: [DONE]',
                ''
              ];
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sseLines.join('\n')));
              controller.close();
            }
          });
          return { ok: true, body: stream } as Response;
        }
        return { ok: true, json: () => Promise.resolve({}) } as Response;
      });

      const generator = agent.sendMessageStream('Use tool');
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of generator) {
        // 流式事件由事件处理器收集
      }

      const toolCallEvents = events.filter((e) => e.type === 'tool_call');
      expect(toolCallEvents.length).toBeGreaterThan(0);

      const toolResultEvents = events.filter((e) => e.type === 'tool_result');
      expect(toolResultEvents.length).toBeGreaterThan(0);

      const endEvent = events.find((e) => e.type === 'stream_end');
      expect(endEvent).toBeDefined();
      expect((endEvent!.data as { hasToolCalls: boolean }).hasToolCalls).toBe(false);
      // Part II Task 18：默认 LLM-driven stance 转换，最终响应是 LLM 转换后的内容
      // （不再断言 'Done' 或 'friendly'，因为 StanceModule 的 LLM 调用是 mock 返回 'Test response'）
      expect(typeof (endEvent!.data as { fullContent: string }).fullContent).toBe('string');
    });
  });
});
