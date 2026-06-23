/**
 * Agent 核心模块
 * 整合所有子系统，实现 AI Agent 的完整对话循环
 * 
 * Agent 是 Sharon 的核心类，协调以下子系统：
 * - ApiClient: 与 llama.cpp 服务器通信
 * - ToolManager: 管理工具的注册、验证和执行
 * - SessionManager: 管理对话会话和消息历史
 * - MemoryManager: 管理长期/短期记忆
 * - TaskManager: 管理任务规划和追踪
 * - CompactionManager: 管理长对话压缩
 * - PromptBuilder: 构建动态系统提示词
 * 
 * 对话循环（Agent Loop）：
 * 1. 接收用户消息，添加到会话历史
 * 2. 构建系统提示词（动态注入记忆、任务、工具指引）
 * 3. 构建完整的 API 消息列表
 * 4. 检查并执行自动压缩（如果启用）
 * 5. 调用 AI API 获取响应
 * 6. 如果响应包含工具调用：
 *    a. 解析工具调用参数
 *    b. 执行工具（带超时和重试）
 *    c. 将工具结果添加到会话
 *    d. 回到步骤 2（最多 maxToolRounds 轮）
 * 7. 如果响应是普通文本，返回给用户
 * 
 * 事件系统：
 * Agent 通过事件系统与 UI 层解耦，支持以下事件：
 * - thinking: Agent 开始思考
 * - message: 收到用户或助手消息
 * - tool_call: 工具被调用
 * - tool_result: 工具执行完成
 * - plan_update: 任务计划更新
 * - error: 发生错误
 * - done: 对话循环完成
 * 
 * 流式输出：
 * sendMessageStream 方法支持流式输出，逐块返回 AI 生成的内容
 * 适合实时显示 AI 的回复过程
 * 
 * @module core/agent
 */

import type { AgentConfig, AgentEvent, AgentEventHandler, Message } from '../types/index.js';
import type { CompactionResult } from '../types/compaction.js';
import { ApiClient } from './api-client.js';
import { ToolManager } from './tool-manager.js';
import { SessionManager } from './session-manager.js';
import { MemoryManager, getDefaultMemoryDir } from './memory-manager.js';
import { createMemoryTools } from './memory-tools.js';
import { createPlanningTools, TaskManager } from './planning-tools.js';
import { buildSystemPrompt } from './prompt-builder.js';
import { CompactionManager } from './compaction.js';
import { getSkillManager } from './skill-manager.js';
import { registerBundledSkills } from './bundled-skills.js';
import { cwd } from 'node:process';
import { join } from 'node:path';
import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage
} from './session-manager.js';

function parseTextFunctionCalls(text: string): {
  cleanText: string;
  calls: Array<{ name: string; arguments: Record<string, string> }>;
} {
  const calls: Array<{ name: string; arguments: Record<string, string> }> = [];
  let cleanText = text;

  const funcRegex = /<function=([^>]+)>([\s\S]*?)<\/function>/g;
  let match;

  while ((match = funcRegex.exec(text)) !== null) {
    const name = match[1].trim();
    const body = match[2];
    const args: Record<string, string> = {};

    const paramRegex = /<parameter=([^>]+)>([\s\S]*?)<\/parameter>/g;
    let paramMatch;
    while ((paramMatch = paramRegex.exec(body)) !== null) {
      args[paramMatch[1].trim()] = paramMatch[2].trim();
    }

    calls.push({ name, arguments: args });
  }

  cleanText = text.replace(funcRegex, '').trim();

  return { cleanText, calls };
}

/**
 * 解析文本中的 Skill 调用
 * 格式: <skill=SKILL_NAME>arguments</skill>
 */
interface ParsedSkillCall {
  name: string;
  args: string;
}

function parseSkillCalls(text: string): {
  cleanText: string;
  skills: ParsedSkillCall[];
} {
  const skills: ParsedSkillCall[] = [];

  const skillRegex = /<skill=([^>]+)>([\s\S]*?)<\/skill>/g;
  let match;

  while ((match = skillRegex.exec(text)) !== null) {
    skills.push({
      name: match[1].trim(),
      args: match[2].trim()
    });
  }

  const cleanText = text.replace(skillRegex, '').trim();

  return { cleanText, skills };
}

/**
 * Agent 核心类
 * 整合所有子系统，提供完整的 AI Agent 功能
 * 
 * 职责：
 * - 管理对话循环（发送消息、处理工具调用、返回响应）
 * - 动态构建系统提示词（注入记忆、任务、工具信息）
 * - 自动压缩长对话（防止超出上下文窗口）
 * - 子系统的启用/禁用控制（记忆、规划、压缩）
 * - 事件通知（与 UI 层解耦）
 * - 中断控制（支持用户取消正在进行的操作）
 * 
 * @example
 * ```typescript
 * const agent = new Agent({
 *   apiUrl: 'http://localhost:7333',
 *   defaultModel: 'Qwen3.5-9B-Q4_K_M',
 *   memoryEnabled: true,
 *   planningEnabled: true
 * });
 * 
 * // 注册内置工具
 * Object.values(builtInTools).forEach(tool => agent.getTools().register(tool));
 * 
 * // 监听事件
 * agent.onEvent(event => {
 *   if (event.type === 'tool_call') console.log('Using tool:', event.data);
 * });
 * 
 * // 发送消息
 * const response = await agent.sendMessage('帮我写段代码');
 * ```
 */
export class Agent {
  /** API 客户端，负责与 llama.cpp 服务器通信 */
  private apiClient: ApiClient;
  
  /** 工具管理器，管理工具的注册、验证和执行 */
  private toolManager: ToolManager;
  
  /** 技能管理器，管理技能的注册、查找和执行 */
  private skillManager = getSkillManager();
  
  /** 会话管理器，管理对话消息历史 */
  private session: SessionManager;
  
  /** 记忆管理器，管理长期/短期记忆的读写和搜索 */
  private memoryManager: MemoryManager;
  
  /** 任务管理器，管理任务规划和追踪 */
  private taskManager: TaskManager;
  
  /** 压缩管理器，管理长对话的上下文压缩 */
  private compactionManager: CompactionManager;
  
  /** Agent 配置 */
  private config: AgentConfig;
  
  /** 事件处理器集合 */
  private eventHandlers: Set<AgentEventHandler> = new Set();
  
  /** Agent 是否正在运行（防止并发调用） */
  private isRunning: boolean = false;
  
  /** 记忆系统是否启用 */
  private memoryEnabled: boolean;
  
  /** 规划系统是否启用 */
  private planningEnabled: boolean;
  
  /** 压缩系统是否启用 */
  private compactionEnabled: boolean;

  /** 工作空间目录路径 */
  private workspaceDir: string;

  /** 中断控制器，用于取消正在进行的操作 */
  private abortController: AbortController | null = null;

  /**
   * 创建工具执行选项（包含流式输出回调）
   * @param toolCallId - 工具调用 ID
   * @param toolName - 工具名称
   * @returns 工具执行选项对象
   */
  private createToolExecutionOptions(toolCallId?: string, toolName?: string) {
    return {
      timeout: this.config.toolTimeout,
      maxRetries: this.config.toolMaxRetries,
      abortSignal: this.abortController?.signal,
      onStdout: (data: string) => {
        this.emitEvent({
          type: 'tool_output',
          data: {
            id: toolCallId || `tool-${Date.now()}`,
            name: toolName || 'unknown',
            stream: 'stdout',
            data
          }
        });
      },
      onStderr: (data: string) => {
        this.emitEvent({
          type: 'tool_output',
          data: {
            id: toolCallId || `tool-${Date.now()}`,
            name: toolName || 'unknown',
            stream: 'stderr',
            data
          }
        });
      }
    };
  }

  /**
   * 创建 Agent 实例
   * 
   * 初始化流程：
   * 1. 合并默认配置和用户配置
   * 2. 创建 API 客户端
   * 3. 创建工具管理器和任务管理器
   * 4. 初始化记忆系统（如果启用，注册记忆工具）
   * 5. 初始化规划系统（如果启用，注册规划工具）
   * 6. 创建压缩管理器
   * 7. 创建会话管理器
   * 
   * @param config - 可选的部分配置，未提供的字段使用默认值
   */
  constructor(config?: Partial<AgentConfig>) {
    this.config = {
      apiUrl: config?.apiUrl || 'http://localhost:7333',
      defaultModel: config?.defaultModel || 'Qwen3.5-9B-Q4_K_M',
      systemPrompt:
        config?.systemPrompt ||
        'You are Sharon, a helpful AI assistant. You can use tools to help users complete tasks.',
      maxTokens: config?.maxTokens || 4096,
      temperature: config?.temperature || 0.7,
      maxToolRounds: config?.maxToolRounds || 10,
      memoryDir: config?.memoryDir,
      memoryEnabled: config?.memoryEnabled,
      toolTimeout: config?.toolTimeout || 30000,
      toolMaxRetries: config?.toolMaxRetries || 0,
      planningEnabled: config?.planningEnabled
    };

    this.apiClient = new ApiClient(this.config.apiUrl);
    this.toolManager = new ToolManager();
    this.taskManager = new TaskManager();

    this.memoryEnabled = this.config.memoryEnabled !== false;
    this.planningEnabled = this.config.planningEnabled !== false;
    this.compactionEnabled = true;
    const memoryDir = this.config.memoryDir || getDefaultMemoryDir();
    this.memoryManager = new MemoryManager({ memoryDir });
    this.workspaceDir = this.config.workspaceDir || join(cwd(), 'workspace');

    this.compactionManager = new CompactionManager({
      contextWindowSize: config?.contextWindowSize || 8192
    });

    if (this.memoryEnabled) {
      const memoryTools = createMemoryTools(this.memoryManager);
      for (const tool of Object.values(memoryTools)) {
        this.toolManager.register(tool);
      }
    }

    if (this.planningEnabled) {
      const planningTools = createPlanningTools();
      for (const tool of Object.values(planningTools)) {
        this.toolManager.register(tool);
      }
    }

    this.session = new SessionManager({
      model: this.config.defaultModel,
      systemPrompt: this.config.systemPrompt,
      maxTokens: this.config.maxTokens,
      temperature: this.config.temperature
    });

    // 注册内置技能
    registerBundledSkills();
  }

  /**
   * 异步初始化
   * 查询服务器当前加载的模型，同步到本地配置
   * 如果服务器不可达，保留构造时的默认模型
   */
  async initialize(): Promise<void> {
    try {
      const status = await this.apiClient.getStatus();
      if (status.model) {
        this.config.defaultModel = status.model;
        this.session.updateConfig({ model: status.model });
      }
    } catch {
      // 服务器不可达时保留默认模型
    }
  }

  /**
   * 获取工具管理器
   * 用于注册自定义工具或查询已注册的工具
   * @returns 工具管理器实例
   */
  getTools(): ToolManager {
    return this.toolManager;
  }

  /**
   * 获取记忆管理器
   * 用于直接操作记忆系统（搜索、保存、读取等）
   * @returns 记忆管理器实例
   */
  getMemory(): MemoryManager {
    return this.memoryManager;
  }

  /**
   * 获取任务管理器
   * 用于直接操作任务系统（创建、更新、查询等）
   * @returns 任务管理器实例
   */
  getTasks(): TaskManager {
    return this.taskManager;
  }

  /**
   * 获取技能管理器
   * 用于直接操作技能系统（注册、执行、查询等）
   * @returns 技能管理器实例
   */
  getSkills() {
    return this.skillManager;
  }

  /**
   * 获取压缩管理器
   * 用于查询压缩状态或手动触发压缩
   * @returns 压缩管理器实例
   */
  getCompaction(): CompactionManager {
    return this.compactionManager;
  }

  /**
   * 检查记忆系统是否启用
   * @returns 记忆系统启用状态
   */
  isMemoryEnabled(): boolean {
    return this.memoryEnabled;
  }

  /**
   * 检查规划系统是否启用
   * @returns 规划系统启用状态
   */
  isPlanningEnabled(): boolean {
    return this.planningEnabled;
  }

  /**
   * 检查压缩系统是否启用
   * @returns 压缩系统启用状态
   */
  isCompactionEnabled(): boolean {
    return this.compactionEnabled;
  }

  getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  /**
   * 启用记忆系统
   * 注册所有记忆工具到工具管理器
   * 如果已启用则不做任何操作
   */
  enableMemory(): void {
    if (this.memoryEnabled) return;
    this.memoryEnabled = true;
    this.config.memoryEnabled = true;
    const memoryTools = createMemoryTools(this.memoryManager);
    for (const tool of Object.values(memoryTools)) {
      this.toolManager.register(tool);
    }
  }

  /**
   * 禁用记忆系统
   * 从工具管理器中注销所有记忆工具
   * 如果已禁用则不做任何操作
   */
  disableMemory(): void {
    if (!this.memoryEnabled) return;
    this.memoryEnabled = false;
    this.config.memoryEnabled = false;
    this.toolManager.unregister('memory_save');
    this.toolManager.unregister('memory_search');
    this.toolManager.unregister('memory_read');
    this.toolManager.unregister('memory_list');
  }

  /**
   * 启用规划系统
   * 注册所有规划工具到工具管理器
   * 如果已启用则不做任何操作
   */
  enablePlanning(): void {
    if (this.planningEnabled) return;
    this.planningEnabled = true;
    this.config.planningEnabled = true;
    const planningTools = createPlanningTools();
    for (const tool of Object.values(planningTools)) {
      this.toolManager.register(tool);
    }
  }

  /**
   * 禁用规划系统
   * 从工具管理器中注销所有规划工具
   * 如果已禁用则不做任何操作
   */
  disablePlanning(): void {
    if (!this.planningEnabled) return;
    this.planningEnabled = false;
    this.config.planningEnabled = false;
    this.toolManager.unregister('task_create');
    this.toolManager.unregister('task_update');
    this.toolManager.unregister('task_list');
    this.toolManager.unregister('task_remove');
  }

  /**
   * 启用压缩系统
   * 更新压缩管理器配置为启用状态
   * 如果已启用则不做任何操作
   */
  enableCompaction(): void {
    if (this.compactionEnabled) return;
    this.compactionEnabled = true;
    this.config.compactionEnabled = true;
    this.compactionManager.updateConfig({ enabled: true });
  }

  /**
   * 禁用压缩系统
   * 更新压缩管理器配置为禁用状态
   * 如果已禁用则不做任何操作
   */
  disableCompaction(): void {
    if (!this.compactionEnabled) return;
    this.compactionEnabled = false;
    this.config.compactionEnabled = false;
    this.compactionManager.updateConfig({ enabled: false });
  }

  /**
   * 获取会话管理器
   * 用于直接操作会话（获取消息、清空等）
   * @returns 会话管理器实例
   */
  getSession(): SessionManager {
    return this.session;
  }

  /**
   * 获取当前配置的副本
   * @returns Agent 配置对象
   */
  getConfig(): AgentConfig {
    return { ...this.config };
  }

  /**
   * 获取服务器上可用的模型列表
   * 查询 llama.cpp 服务器当前支持的所有模型
   * @returns 模型信息数组，包含模型 ID 和所有者信息
   * @throws 当服务器不可达或查询失败时抛出错误
   */
  async getAvailableModels(): Promise<{ id: string; ownedBy: string }[]> {
    const response = await this.apiClient.getModels();
    return response.data.map(m => ({ id: m.id, ownedBy: m.ownedBy }));
  }

  /**
   * 切换当前使用的模型
   * 同时更新服务器端（热切换）和本地会话配置
   * @param modelName - 目标模型名称
   * @throws 当服务器切换失败时抛出错误
   */
  async switchModel(modelName: string): Promise<void> {
    await this.apiClient.switchModel(modelName);
    this.config.defaultModel = modelName;
    this.session.updateConfig({ model: modelName });
  }

  /**
   * 更新配置
   * 如果更新了 apiUrl，会重新创建 API 客户端
   * @param config - 要更新的配置项
   */
  updateConfig(config: Partial<AgentConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.apiUrl) {
      this.apiClient = new ApiClient(config.apiUrl);
    }
  }

  /**
   * 注册事件处理器
   * 
   * @param handler - 事件处理函数
   * @returns 取消注册的函数，调用后移除该处理器
   * 
   * @example
   * ```typescript
   * const unsubscribe = agent.onEvent((event) => {
   *   console.log(event.type, event.data);
   * });
   * // 取消监听
   * unsubscribe();
   * ```
   */
  onEvent(handler: AgentEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /**
   * 发射事件
   * 通知所有已注册的事件处理器
   * 自动补充时间戳（如果事件中没有）
   * @param event - 事件对象
   */
  private emitEvent(event: AgentEvent): void {
    const fullEvent: AgentEvent = {
      ...event,
      timestamp: event.timestamp || new Date()
    };
    this.eventHandlers.forEach((handler) => handler(fullEvent));
  }

  /**
   * 中断当前操作
   * 取消正在进行的 API 请求和工具执行
   * 仅在 Agent 运行时有效
   */
  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  /**
   * 发送消息（非流式）
   * 完整的对话循环实现，包含工具调用和自动压缩
   * 
   * 执行流程：
   * 1. 检查 Agent 是否已在运行（防止并发）
   * 2. 创建用户消息并添加到会话
   * 3. 进入对话循环（最多 maxToolRounds 轮）：
   *    a. 构建系统提示词和 API 消息
   *    b. 检查并执行自动压缩
   *    c. 调用 AI API
   *    d. 如果响应包含工具调用：
   *       - 解析并执行每个工具
   *       - 将工具结果添加到会话
   *       - 继续循环
   *    e. 如果响应是普通文本：
   *       - 添加助手消息到会话
   *       - 退出循环
   * 4. 返回最终响应文本
   * 
   * @param userMessage - 用户输入的消息文本
   * @returns AI 生成的响应文本
   * @throws 当 Agent 已在运行、API 调用失败或被中断时抛出错误
   */
  async sendMessage(userMessage: string): Promise<string> {
    if (this.isRunning) {
      throw new Error('Agent is already running. Call abort() first or wait for completion.');
    }

    this.isRunning = true;
    this.abortController = new AbortController();

    try {
      this.emitEvent({ type: 'thinking', data: null });

      const userMsg = createUserMessage(userMessage);
      this.session.addMessage(userMsg);

      let finalResponse = '';
      let roundCount = 0;

      while (roundCount < this.config.maxToolRounds) {
        roundCount++;

        if (this.abortController.signal.aborted) {
          throw new Error('Agent execution was aborted');
        }

        const messages = await this.buildApiMessages();
        const tools = this.toolManager.toApiFormat();

        if (this.compactionEnabled) {
          const compacted = await this.tryAutoCompact(messages);
          if (compacted) {
            messages.length = 0;
            messages.push(...compacted);
          }
        }

        this.emitEvent({
          type: 'message',
          data: { role: 'user', content: userMessage }
        });

        const response = await this.apiClient.chat({
          messages,
          model: this.session.config.model,
          maxTokens: this.session.config.maxTokens,
          temperature: this.session.config.temperature,
          tools: tools.length > 0 ? tools : undefined
        });

        const choice = response.choices[0];
        if (!choice) {
          throw new Error('No response from model');
        }

        const message = choice.message;

        if (choice.finishReason === 'tool_calls' && message.toolCalls) {
          this.emitEvent({
            type: 'tool_call',
            data: message.toolCalls
          });

          for (const toolCall of message.toolCalls) {
            const assistantMsg = createAssistantMessage(
              message.content || '',
              [
                {
                  id: toolCall.id,
                  name: toolCall.function.name,
                  arguments: JSON.parse(toolCall.function.arguments)
                }
              ]
            );
            this.session.addMessage(assistantMsg);

            this.emitEvent({
              type: 'tool_call',
              data: {
                name: toolCall.function.name,
                arguments: JSON.parse(toolCall.function.arguments)
              }
            });

            const result = await this.toolManager.execute(
              toolCall.function.name,
              JSON.parse(toolCall.function.arguments),
              this.createToolExecutionOptions(toolCall.id, toolCall.function.name)
            );

            const resultStr = result.success
              ? JSON.stringify(result.data)
              : JSON.stringify({ error: result.error, retryable: result.retryable });

            const toolMsg = createToolResultMessage(toolCall.id, resultStr);
            this.session.addMessage(toolMsg);

            this.emitEvent({
              type: 'tool_result',
              data: {
                id: toolCall.id,
                name: toolCall.function.name,
                success: result.success,
                result: resultStr
              }
            });
          }
        } else {
          finalResponse = message.content || '';

          const assistantMsg = createAssistantMessage(finalResponse);
          this.session.addMessage(assistantMsg);

          this.emitEvent({
            type: 'message',
            data: { role: 'assistant', content: finalResponse }
          });

          break;
        }
      }

      if (roundCount >= this.config.maxToolRounds && !finalResponse) {
        finalResponse = 'Reached maximum tool call rounds. Please continue the conversation.';
      }

      this.emitEvent({ type: 'done', data: null });

      return finalResponse;
    } catch (error) {
      this.emitEvent({
        type: 'error',
        data: error instanceof Error ? error.message : String(error)
      });
      throw error;
    } finally {
      this.isRunning = false;
      this.abortController = null;
    }
  }

  /**
   * 发送消息（流式）
   * 使用异步生成器驱动流式处理，通过事件系统通知内容
   * 
   * 与 sendMessage 的区别：
   * - 使用 SSE 流式传输，逐块返回内容
   * - 通过 stream_delta 事件通知文本片段
   * - 通过 stream_end 事件通知流式轮次结束
   * - 工具调用在流式结束后批量执行
   * - 工具调用后会发起第二次流式请求获取后续回复
   * 
   * 流式处理流程：
   * 1. 创建用户消息并添加到会话
   * 2. 发起流式 API 请求
   * 3. 通过 stream_delta 事件逐步通知文本内容片段
   * 4. 收集工具调用信息（如果有）
   * 5. 流式结束后发射 stream_end 事件
   * 6. 执行工具调用
   * 7. 如果有工具调用，发起第二次流式请求获取后续回复
   * 
   * @param userMessage - 用户输入的消息文本
   * @yields 无值，仅用于等待完成
   * @throws 当 Agent 已在运行、API 调用失败或被中断时抛出错误
   */
  async *sendMessageStream(
    userMessage: string
  ): AsyncGenerator<void, void, unknown> {
    if (this.isRunning) {
      throw new Error('Agent is already running. Call abort() first or wait for completion.');
    }

    this.isRunning = true;
    this.abortController = new AbortController();

    try {
      this.emitEvent({ type: 'thinking', data: null });

      const userMsg = createUserMessage(userMessage);
      this.session.addMessage(userMsg);

      this.emitEvent({
        type: 'message',
        data: { role: 'user', content: userMessage }
      });

      const messages = await this.buildApiMessages();
      const tools = this.toolManager.toApiFormat();

      let currentMessages = messages;
      let needsMoreRounds = true;
      let roundCount = 0;

      while (needsMoreRounds && roundCount < this.config.maxToolRounds) {
        needsMoreRounds = false;
        roundCount++;

        let fullContent = '';
        let toolCallsAccum: Array<{ id: string; name: string; arguments: string }> = [];
        let currentToolCall: { id: string; name: string; arguments: string } | null = null;
        let hasToolCalls = false;
        let finishReason: string | null = null;

        for await (const chunk of this.apiClient.chatStream({
          messages: currentMessages,
          model: this.session.config.model,
          maxTokens: this.session.config.maxTokens,
          temperature: this.session.config.temperature,
          tools: tools.length > 0 ? tools : undefined
        })) {
          if (typeof chunk === 'object' && chunk !== null && 'type' in chunk) {
            const streamEvent = chunk as { type: string; data?: unknown };

            if (streamEvent.type === 'tool_call_start') {
              if (!hasToolCalls) {
                hasToolCalls = true;
              }
              const data = streamEvent.data as { id: string; name: string };
              currentToolCall = { id: data.id, name: data.name, arguments: '' };
            } else if (streamEvent.type === 'tool_call_delta' && currentToolCall) {
              const data = streamEvent.data as { arguments?: string };
              if (data.arguments) {
                currentToolCall.arguments += data.arguments;
              }
            } else if (streamEvent.type === 'tool_call_end' && currentToolCall) {
              toolCallsAccum.push(currentToolCall);
              currentToolCall = null;
            } else if (streamEvent.type === 'stream_finish') {
              const data = streamEvent.data as { finishReason: string };
              finishReason = data.finishReason;
            }
          } else if (typeof chunk === 'string') {
            fullContent += chunk;
            if (!hasToolCalls) {
              this.emitEvent({ type: 'stream_delta', data: { text: chunk } });
            }
          }
        }

        const { cleanText, calls: textCalls } = parseTextFunctionCalls(fullContent);
        const { cleanText: skillCleanText, skills: parsedSkills } = parseSkillCalls(cleanText);
        const hasStructuredToolCalls = toolCallsAccum.length > 0;
        const hasTextToolCalls = textCalls.length > 0;
        const hasSkillCalls = parsedSkills.length > 0;
        const hasAnyToolCalls = hasStructuredToolCalls || hasTextToolCalls;

        this.emitEvent({
          type: 'stream_end',
          data: { hasToolCalls: hasAnyToolCalls, fullContent, finishReason }
        });

        const assistantContent = hasTextToolCalls ? cleanText : fullContent;
        const assistantMsg = createAssistantMessage(
          assistantContent,
          hasStructuredToolCalls
            ? toolCallsAccum.map(tc => ({
                id: tc.id,
                name: tc.name,
                arguments: JSON.parse(tc.arguments || '{}')
              }))
            : undefined
        );
        this.session.addMessage(assistantMsg);

        if (hasTextToolCalls) {
          const msgs = this.session.getMessages();
          if (msgs.length > 0 && msgs[msgs.length - 1] === assistantMsg) {
            msgs[msgs.length - 1] = createAssistantMessage(cleanText);
          }
        }

        if (hasStructuredToolCalls) {
          this.emitEvent({
            type: 'tool_call',
            data: toolCallsAccum.map(tc => ({ id: tc.id, name: tc.name, arguments: tc.arguments }))
          });

          for (const tc of toolCallsAccum) {
            const result = await this.toolManager.execute(
              tc.name,
              JSON.parse(tc.arguments || '{}'),
              this.createToolExecutionOptions(tc.id, tc.name)
            );

            const resultStr = result.success
              ? JSON.stringify(result.data)
              : JSON.stringify({ error: result.error });

            const toolMsg = createToolResultMessage(tc.id, resultStr);
            this.session.addMessage(toolMsg);

            this.emitEvent({
              type: 'tool_result',
              data: { id: tc.id, name: tc.name, success: result.success, result: resultStr }
            });
          }
        }

        if (hasTextToolCalls) {
          for (const tc of textCalls) {
            const toolInfo = this.toolManager.get(tc.name);
            if (!toolInfo) continue;

            const convertedArgs: Record<string, unknown> = {};
            for (const [key, schema] of Object.entries(toolInfo.parameters)) {
              if (tc.arguments[key] !== undefined) {
                if (schema.type === 'number' || schema.type === 'integer') {
                  convertedArgs[key] = Number(tc.arguments[key]);
                } else if (schema.type === 'boolean') {
                  convertedArgs[key] = tc.arguments[key] === 'true';
                } else {
                  convertedArgs[key] = tc.arguments[key];
                }
              }
            }

            const textToolId = `text_${tc.name}_${Date.now()}`;
            this.emitEvent({
              type: 'tool_call',
              data: { id: textToolId, name: tc.name, arguments: JSON.stringify(tc.arguments) }
            });

            const result = await this.toolManager.execute(
              tc.name,
              convertedArgs,
              this.createToolExecutionOptions(textToolId, tc.name)
            );

            const resultStr = result.success
              ? JSON.stringify(result.data)
              : JSON.stringify({ error: result.error });

            const toolMsg = createToolResultMessage(
              textToolId,
              resultStr
            );
            this.session.addMessage(toolMsg);

            this.emitEvent({
              type: 'tool_result',
              data: { id: textToolId, name: tc.name, success: result.success, result: resultStr }
            });
          }
        }

        // 处理 Skill 调用
        if (hasSkillCalls) {
          for (const skillCall of parsedSkills) {
            const skillId = `skill_${skillCall.name}_${Date.now()}`;
            
            this.emitEvent({
              type: 'tool_call',
              data: { id: skillId, name: `[SKILL] ${skillCall.name}`, arguments: skillCall.args }
            });
            
            try {
              const result = await this.skillManager.execute(
                skillCall.name,
                skillCall.args,
                {
                  workspaceDir: this.workspaceDir,
                  availableTools: this.toolManager.getAll().map(t => t.name),
                  callTool: async (name, args) => {
                    const toolResult = await this.toolManager.execute(
                      name,
                      args,
                      this.createToolExecutionOptions(undefined, name)
                    );
                    return toolResult;
                  }
                }
              );
              
              let resultStr: string;
              if (result.success) {
                const parts: string[] = [];
                if (result.message) parts.push(`Message: ${result.message}`);
                if (result.output) parts.push(`Output:\n${result.output}`);
                if (result.followUpActions && result.followUpActions.length > 0) {
                  parts.push(`Follow-up actions: ${result.followUpActions.length} action(s) scheduled`);
                  
                  // 执行后续操作
                  for (const action of result.followUpActions) {
                    if (action.type === 'tool_call' && action.name && action.args) {
                      const followUpId = `followup_${action.name}_${Date.now()}`;
                      this.emitEvent({
                        type: 'tool_call',
                        data: { id: followUpId, name: action.name, arguments: JSON.stringify(action.args) }
                      });
                      
                      const toolResult = await this.toolManager.execute(
                        action.name,
                        action.args,
                        this.createToolExecutionOptions(followUpId, action.name)
                      );
                      
                      const toolResultStr = toolResult.success
                        ? JSON.stringify(toolResult.data)
                        : JSON.stringify({ error: toolResult.error });
                      
                      const followUpMsg = createToolResultMessage(followUpId, toolResultStr);
                      this.session.addMessage(followUpMsg);
                      
                      this.emitEvent({
                        type: 'tool_result',
                        data: { id: followUpId, name: action.name, success: toolResult.success, result: toolResultStr }
                      });
                    }
                  }
                }
                
                resultStr = parts.join('\n\n') || '(Skill completed successfully)';
                
                // 如果有 message，作为用户可见的回复
                if (result.message) {
                  this.emitEvent({ 
                    type: 'message', 
                    data: { role: 'assistant', content: result.message } 
                  });
                }
              } else {
                resultStr = JSON.stringify({ error: result.error || 'Unknown skill error' });
              }
              
              const skillMsg = createToolResultMessage(skillId, resultStr);
              this.session.addMessage(skillMsg);
              
              this.emitEvent({
                type: 'tool_result',
                data: { id: skillId, name: `[SKILL] ${skillCall.name}`, success: result.success, result: resultStr }
              });
              
            } catch (error) {
              const errorMsg = error instanceof Error ? error.message : String(error);
              console.error(`[ERROR] Skill ${skillCall.name} failed: ${errorMsg}`);
              
              const errorResultStr = JSON.stringify({ error: errorMsg });
              const skillErrorMsg = createToolResultMessage(skillId, errorResultStr);
              this.session.addMessage(skillErrorMsg);
              
              this.emitEvent({
                type: 'tool_result',
                data: { id: skillId, name: `[SKILL] ${skillCall.name}`, success: false, result: errorResultStr }
              });
            }
          }
          
          needsMoreRounds = true;
        }

        if (hasAnyToolCalls || hasSkillCalls) {
          currentMessages = await this.buildApiMessages();
          this.emitEvent({ type: 'thinking', data: null });
          needsMoreRounds = true;
        }
      }

      this.emitEvent({
        type: 'message',
        data: { role: 'assistant', content: '' }
      });

      this.emitEvent({ type: 'done', data: null });
    } catch (error) {
      this.emitEvent({
        type: 'error',
        data: error instanceof Error ? error.message : String(error)
      });
      throw error;
    } finally {
      this.isRunning = false;
      this.abortController = null;
    }
  }

  /**
   * 清空当前会话的消息历史
   * 保留会话配置，仅删除消息
   */
  clearSession(): void {
    this.session.clearMessages();
  }

  /**
   * 重置整个会话
   * 创建新的会话管理器实例，完全重置状态
   */
  resetSession(): void {
    this.session = new SessionManager({
      model: this.config.defaultModel,
      systemPrompt: this.config.systemPrompt,
      maxTokens: this.config.maxTokens,
      temperature: this.config.temperature
    });
  }

  /**
   * 检查 Agent 是否正在运行
   * @returns 运行状态
   */
  isAgentRunning(): boolean {
    return this.isRunning;
  }

  /**
   * 获取对话历史（API 格式）
   * 将内部 SessionMessage 转换为 API Message 格式
   * 
   * 转换规则：
   * - user/assistant/system: 直接映射
   * - assistant 的 toolCalls: 转换为 API 格式（arguments 序列化为字符串）
   * - tool: 保留 toolCallId
   * 
   * @returns API 格式的消息数组
   */
  getHistory(): Message[] {
    return this.session.getMessages().map((msg) => ({
      role: msg.role,
      content: msg.content,
      ...(msg.toolCalls && {
        toolCalls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments)
          }
        }))
      }),
      ...(msg.toolCallId && { toolCallId: msg.toolCallId })
    }));
  }

  /**
   * 获取任务摘要
   * 生成格式化的任务列表文本
   * @returns 任务摘要字符串
   */
  getTaskSummary(): string {
    return this.taskManager.getSummary();
  }

  /**
   * 构建 API 消息列表
   * 将系统提示词和会话历史组合成 API 所需的消息格式
   * 
   * 构建顺序：
   * 1. 系统提示词（动态生成，包含身份、工具、记忆、任务等）
   * 2. 会话历史消息（user → assistant → tool 交替）
   * 
   * @returns 完整的 API 消息数组
   */
  private async buildApiMessages(): Promise<Message[]> {
    const messages: Message[] = [];

    const systemContent = await this.buildSystemPrompt();

    if (systemContent) {
      messages.push({
        role: 'system',
        content: systemContent
      });
    }

    for (const msg of this.session.getMessages()) {
      if (msg.role === 'user') {
        messages.push({
          role: 'user',
          content: msg.content
        });
      } else if (msg.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: msg.content,
          ...(msg.toolCalls &&
            msg.toolCalls.length > 0 && {
              toolCalls: msg.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments)
                }
              }))
            })
        });
      } else if (msg.role === 'tool') {
        messages.push({
          role: 'tool',
          content: msg.content,
          toolCallId: msg.toolCallId
        });
      }
    }

    return messages;
  }

  /**
   * 构建系统提示词
   * 动态组装包含所有上下文信息的系统提示词
   * 
   * 组装内容：
   * 1. 基础提示词（身份、工具指引、记忆指引、规划指引、系统提醒等）
   * 2. 记忆上下文（长期记忆 + 最近每日笔记）
   * 3. 当前任务摘要（如果有进行中或待处理的任务）
   * 
   * @returns 完整的系统提示词字符串
   */
  private async buildSystemPrompt(): Promise<string> {
    const tools = this.toolManager.getAll();

    const dynamicPrompt = await buildSystemPrompt({
      basePrompt: this.config.systemPrompt,
      tools,
      memoryEnabled: this.memoryEnabled,
      memoryDir: this.memoryEnabled ? this.memoryManager.getConfig().memoryDir : undefined,
      workspaceDir: this.workspaceDir,
      planningEnabled: this.planningEnabled,
      model: this.config.defaultModel
    });

    let memorySection = '';
    if (this.memoryEnabled) {
      try {
        memorySection = await this.memoryManager.buildSystemPromptSection();
      } catch {}
    }

    let taskSection = '';
    if (this.planningEnabled) {
      const taskSummary = this.taskManager.getSummary();
      if (taskSummary !== 'No tasks.') {
        taskSection = `\n\n# Current Tasks\n\n${taskSummary}`;
      }
    }

    // 添加技能信息
    const skillSection = this.skillManager.buildSkillsPrompt();

    const parts = [dynamicPrompt];
    if (memorySection) parts.push(memorySection);
    if (taskSection) parts.push(taskSection);
    if (skillSection) parts.push(skillSection);

    return parts.join('\n\n');
  }

  /**
   * 尝试自动压缩
   * 在发送 API 请求前检查是否需要压缩
   * 
   * 执行逻辑：
   * 1. 检查是否应该自动压缩（token 是否超过阈值）
   * 2. 如果需要，执行自动压缩（先微压缩，不够再完整压缩）
   * 3. 更新会话消息为压缩后的版本
   * 4. 发射系统消息通知压缩完成
   * 5. 返回压缩后的 API 消息列表
   * 
   * @param messages - 当前的 API 消息列表
   * @returns 压缩后的消息列表，如果不需要压缩返回 null
   */
  private async tryAutoCompact(messages: Message[]): Promise<Message[] | null> {
    if (!this.compactionManager.shouldAutoCompact(messages)) {
      return null;
    }

    try {
      const sessionMessages = this.session.getMessages();
      const result = await this.compactionManager.autoCompact(
        messages,
        sessionMessages,
        this.apiClient,
        this.config.defaultModel
      );

      if (result.result) {
        this.session.replaceMessages(result.sessionMessages);

        this.emitEvent({
          type: 'message',
          data: {
            role: 'system',
            content: `[Auto-compacted: ${result.result.strategy} | saved ~${result.result.tokensSaved} tokens]`
          }
        });

        return result.apiMessages;
      }
    } catch {}

    return null;
  }

  /**
   * 手动执行完整压缩
   * 用户通过 /compact 命令触发
   * 
   * 执行流程：
   * 1. 构建当前 API 消息列表
   * 2. 检查 token 数量（过少则跳过）
   * 3. 调用压缩管理器执行完整压缩
   * 4. 更新会话消息为压缩后的版本
   * 5. 返回压缩结果
   * 
   * @param customInstructions - 可选的自定义摘要指令
   * @returns 压缩结果，包含策略、token 变化、消息变化等信息
   */
  async compact(customInstructions?: string): Promise<CompactionResult> {
    const messages = await this.buildApiMessages();
    const tokensBefore = this.compactionManager.getTokenEstimate(messages).totalTokens;

    if (tokensBefore < 100) {
      return {
        strategy: 'micro',
        trigger: 'manual',
        tokensBefore: 0,
        tokensAfter: 0,
        tokensSaved: 0,
        messagesRemoved: 0,
        messagesKept: messages.length,
      };
    }

    const result = await this.compactionManager.fullCompact(
      messages,
      this.apiClient,
      this.config.defaultModel,
      customInstructions
    );

    if (result.summary) {
      const sessionMessages = this.session.getMessages();
      const keepRecent = Math.max(
        2,
        this.compactionManager.getConfig().fullCompactKeepRecentMessages
      );
      const keptSessionMessages = sessionMessages.slice(-keepRecent);

      const summaryMsg = createUserMessage(
        `[Conversation Summary]\n${result.summary}`
      );
      summaryMsg.role = 'system';

      this.session.replaceMessages([summaryMsg, ...keptSessionMessages]);
    }

    return result;
  }

  /**
   * 获取压缩状态信息
   * 用于 UI 展示当前上下文使用情况和压缩建议
   * 
   * @returns 包含 token 估算、阈值、压缩建议等的状态对象
   */
  getCompactionStatus(): {
    tokenEstimate: import('../types/compaction.js').TokenEstimate;
    autoCompactThreshold: number;
    warningThreshold: number;
    isNearLimit: boolean;
    shouldCompact: boolean;
    lastCompactTime: number;
    config: import('../types/compaction.js').CompactionConfig;
  } {
    return this.compactionManager.getStatus(this.getHistory());
  }
}

export default Agent;
