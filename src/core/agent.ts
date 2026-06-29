/**
 * Agent 核心模块（薄编排层）
 * 整合 ModuleRegistry 和 WorkflowEngine，提供完整的 AI Agent 功能
 *
 * Agent 的职责从"全功能上帝类"简化为"编排层"：
 * - 通过 ModuleRegistry 管理子系统的生命周期
 * - 通过 WorkflowEngine 执行工作流（对话循环）
 * - 提供公共 API（getTools/getMemory/getTasks 等）作为代理方法
 * - 管理事件系统和中断控制
 *
 * @module core/agent
 */

import type { AgentConfig, AgentEvent, AgentEventHandler } from '../types/index.js';
import type { CompactionResult, CompactionConfig, TokenEstimate } from '../types/compaction.js';
import { ModuleRegistry, ApiModule, ToolModule, SessionModule, MemoryModule, PlanningModule, CompactionModule, SkillModule, PromptModule } from './module-registry.js';
import { WorkflowEngine } from '../../workflow/index.js';
import { chatLoopWorkflow } from '../../workflow/workflows/chat-loop.js';
import type { WorkflowContext } from '../../workflow/types.js';

/**
 * Agent 核心类
 * 薄编排层：通过 ModuleRegistry + WorkflowEngine 协调所有子系统
 *
 * @example
 * ```typescript
 * // 方式一：使用已初始化的 ModuleRegistry（灵活）
 * const registry = new ModuleRegistry({ apiUrl: '...', memoryEnabled: true });
 * registry.register(new ApiModule());
 * registry.register(new ToolModule());
 * // ... 注册其他模块
 * await registry.initializeAll();
 * const agent = new Agent(registry);
 *
 * // 方式二：传入配置（便捷，自动创建）
 * const agent = new Agent({ apiUrl: 'http://localhost:7333', memoryEnabled: true });
 * await agent.initialize();
 * ```
 */
export class Agent {
  /** 模块注册中心 */
  private registry: ModuleRegistry;

  /** 工作流引擎 */
  private engine: WorkflowEngine;

  /** Agent 配置 */
  private config: AgentConfig;

  /** 事件处理器集合 */
  private eventHandlers: Set<AgentEventHandler> = new Set();

  /** Agent 是否正在运行 */
  private isRunning: boolean = false;

  /** 中断控制器 */
  private abortController: AbortController | null = null;

  /**
   * 创建 Agent 实例
   *
   * @overload
   * 方式一：传入 ModuleRegistry（+ 可选 WorkflowEngine）
   * @param registry - 已初始化好的模块注册中心
   * @param engine - 可选的工作流引擎
   *
   * @overload
   * 方式二：传入配置对象（自动创建 ModuleRegistry 和 WorkflowEngine）
   * @param config - Agent 配置
   */
  constructor(registry: ModuleRegistry, engine?: WorkflowEngine);
  constructor(config?: Partial<AgentConfig>);
  constructor(registryOrConfig?: ModuleRegistry | Partial<AgentConfig>, engine?: WorkflowEngine) {
    if (registryOrConfig instanceof ModuleRegistry) {
      // 方式一：接收已初始化的 ModuleRegistry
      this.registry = registryOrConfig;
      this.engine = engine || new WorkflowEngine();
      this.config = this.buildConfigFromRegistry();
    } else {
      // 方式二：接收配置，自动创建 ModuleRegistry
      const config = registryOrConfig || {};
      this.config = {
        apiUrl: config.apiUrl || 'http://localhost:7333',
        defaultModel: config.defaultModel || 'Qwen3.5-9B-Q4_K_M',
        systemPrompt: config.systemPrompt || 'You are Sharon, a helpful AI assistant.',
        maxTokens: config.maxTokens || 4096,
        temperature: config.temperature || 0.7,
        maxToolRounds: config.maxToolRounds || 10,
        memoryDir: config.memoryDir,
        memoryEnabled: config.memoryEnabled !== false,
        toolTimeout: config.toolTimeout || 30000,
        toolMaxRetries: config.toolMaxRetries || 0,
        planningEnabled: config.planningEnabled !== false,
        compactionEnabled: config.compactionEnabled !== false,
        contextWindowSize: config.contextWindowSize || 8192,
        workspaceDir: config.workspaceDir,
      };

      this.engine = new WorkflowEngine();

      // 创建模块注册中心并注册所有模块
      this.registry = this.createDefaultRegistry(this.config);
    }
  }

  /**
   * 从配置创建默认模块注册中心
   * 按正确的依赖顺序注册所有模块
   */
  private createDefaultRegistry(config: AgentConfig): ModuleRegistry {
    const registryConfig: Record<string, unknown> = {
      apiUrl: config.apiUrl,
      model: config.defaultModel,
      systemPrompt: config.systemPrompt,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      memoryEnabled: config.memoryEnabled,
      memoryDir: config.memoryDir,
      planningEnabled: config.planningEnabled,
      compactionEnabled: config.compactionEnabled !== false,
      contextWindowSize: config.contextWindowSize,
      workspaceDir: config.workspaceDir || '',
      toolTimeout: config.toolTimeout,
      toolMaxRetries: config.toolMaxRetries,
      basePrompt: config.systemPrompt,
    };

    const registry = new ModuleRegistry(registryConfig);

    // 按依赖顺序注册：基础设施 → 工具 → 业务模块
    registry.register(new PromptModule());
    registry.register(new ApiModule());
    registry.register(new ToolModule());
    registry.register(new SessionModule());
    registry.register(new SkillModule());
    registry.register(new MemoryModule());
    registry.register(new PlanningModule());
    registry.register(new CompactionModule());

    return registry;
  }

  /**
   * 从已注册的模块推断配置
   */
  private buildConfigFromRegistry(): AgentConfig {
    const ctx = this.registry.getContext();
    return {
      apiUrl: (ctx.config.apiUrl as string) || 'http://localhost:7333',
      defaultModel: (ctx.config.model as string) || 'Qwen3.5-9B-Q4_K_M',
      systemPrompt: (ctx.config.basePrompt as string) || 'You are Sharon, a helpful AI assistant.',
      maxTokens: (ctx.config.maxTokens as number) || 4096,
      temperature: (ctx.config.temperature as number) || 0.7,
      maxToolRounds: (ctx.config.maxToolRounds as number) || 10,
      memoryEnabled: ctx.config.memoryEnabled !== false,
      planningEnabled: ctx.config.planningEnabled !== false,
      compactionEnabled: ctx.config.compactionEnabled !== false,
      contextWindowSize: (ctx.config.contextWindowSize as number) || 8192,
      toolTimeout: (ctx.config.toolTimeout as number) || 30000,
      toolMaxRetries: (ctx.config.toolMaxRetries as number) || 0,
      workspaceDir: ctx.config.workspaceDir as string | undefined,
    };
  }

  /**
   * 异步初始化：初始化所有模块并同步模型
   */
  async initialize(): Promise<void> {
    await this.registry.initializeAll();

    // 查询服务器当前模型
    try {
      const api = this.registry.get<ApiModule>('api');
      if (api) {
        const status = await api.getClient().getStatus();
        if (status.model) {
          this.config.defaultModel = status.model;
          const session = this.registry.get<SessionModule>('session');
          session?.getManager().updateConfig({ model: status.model });
        }
      }
    } catch {
      // 服务器不可达时保留默认模型
    }
  }

  // ======================================================================
  // 公共 API — 模块代理方法
  // ======================================================================

  /** 获取工具管理器 */
  getTools(): import('./tool-manager.js').ToolManager {
    return this.registry.get<ToolModule>('tools')!.getManager();
  }

  /** 获取记忆管理器 */
  getMemory(): import('./memory-manager.js').MemoryManager {
    return this.registry.get<MemoryModule>('memory')!.getManager();
  }

  /** 获取任务管理器 */
  getTasks(): import('./planning-tools.js').TaskManager {
    return this.registry.get<PlanningModule>('planning')!.getManager();
  }

  /** 获取技能管理器 */
  getSkills(): import('./skill-manager.js').SkillManager {
    return this.registry.get<SkillModule>('skill')!.getManager();
  }

  /** 获取压缩管理器 */
  getCompaction(): import('./compaction.js').CompactionManager {
    return this.registry.get<CompactionModule>('compaction')!.getManager();
  }

  /** 获取会话管理器 */
  getSession(): import('./session-manager.js').SessionManager {
    return this.registry.get<SessionModule>('session')!.getManager();
  }

  /** 获取模块注册中心 */
  getRegistry(): ModuleRegistry {
    return this.registry;
  }

  /** 获取工作流引擎 */
  getEngine(): WorkflowEngine {
    return this.engine;
  }

  /** 获取当前配置的副本 */
  getConfig(): AgentConfig {
    return { ...this.config };
  }

  /** 获取工作空间目录 */
  getWorkspaceDir(): string {
    return this.config.workspaceDir || '';
  }

  /** 检查记忆系统是否启用 */
  isMemoryEnabled(): boolean {
    return this.config.memoryEnabled === true;
  }

  /** 检查规划系统是否启用 */
  isPlanningEnabled(): boolean {
    return this.config.planningEnabled === true;
  }

  /** 检查压缩系统是否启用 */
  isCompactionEnabled(): boolean {
    return this.config.compactionEnabled !== false;
  }

  /** 检查 Agent 是否正在运行 */
  isAgentRunning(): boolean {
    return this.isRunning;
  }

  // ======================================================================
  // 模块开关控制
  // ======================================================================

  enableMemory(): void {
    this.config.memoryEnabled = true;
    const ctx = this.registry.getContext();
    ctx.config.memoryEnabled = true;
    // 如果 MemoryModule 未注册，则创建一个（预留逻辑）
  }

  disableMemory(): void {
    this.config.memoryEnabled = false;
    const ctx = this.registry.getContext();
    ctx.config.memoryEnabled = false;
    const tools = this.getTools();
    if (tools) {
      tools.unregister('memory_save');
      tools.unregister('memory_search');
      tools.unregister('memory_read');
      tools.unregister('memory_list');
    }
  }

  enablePlanning(): void {
    this.config.planningEnabled = true;
    const ctx = this.registry.getContext();
    ctx.config.planningEnabled = true;
  }

  disablePlanning(): void {
    this.config.planningEnabled = false;
    const ctx = this.registry.getContext();
    ctx.config.planningEnabled = false;
    const tools = this.getTools();
    if (tools) {
      tools.unregister('task_create');
      tools.unregister('task_update');
      tools.unregister('task_list');
      tools.unregister('task_remove');
    }
  }

  enableCompaction(): void {
    this.config.compactionEnabled = true;
    const compaction = this.getCompaction();
    compaction?.updateConfig({ enabled: true });
  }

  disableCompaction(): void {
    this.config.compactionEnabled = false;
    const compaction = this.getCompaction();
    compaction?.updateConfig({ enabled: false });
  }

  // ======================================================================
  // 模型管理
  // ======================================================================

  /** 获取可用模型列表 */
  async getAvailableModels(): Promise<{ id: string; ownedBy: string }[]> {
    const api = this.registry.get<ApiModule>('api');
    if (!api) return [];
    const response = await api.getClient().getModels();
    return response.data.map(m => ({ id: m.id, ownedBy: m.ownedBy }));
  }

  /** 切换模型 */
  async switchModel(modelName: string): Promise<void> {
    const api = this.registry.get<ApiModule>('api');
    if (!api) throw new Error('ApiModule not available');
    await api.getClient().switchModel(modelName);
    this.config.defaultModel = modelName;
    const session = this.getSession();
    session?.updateConfig({ model: modelName });
  }

  /** 更新配置 */
  updateConfig(config: Partial<AgentConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.apiUrl) {
      const api = this.registry.get<ApiModule>('api');
      if (api) {
        api.updateConfig({ baseUrl: config.apiUrl });
      }
    }
  }

  // ======================================================================
  // 事件系统
  // ======================================================================

  /** 注册事件处理器 */
  onEvent(handler: AgentEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /** 发射事件 */
  protected emitEvent(event: AgentEvent): void {
    const fullEvent: AgentEvent = {
      ...event,
      timestamp: event.timestamp || new Date()
    };
    this.eventHandlers.forEach(handler => handler(fullEvent));
  }

  // ======================================================================
  // 中断控制
  // ======================================================================

  /** 中断当前操作 */
  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  // ======================================================================
  // 核心对话方法
  // ======================================================================

  /**
   * 构建工作流上下文
   * 从 Agent 当前状态创建 WorkflowContext
   */
  private buildContext(userMessage: string): WorkflowContext {
    const session = this.getSession();
    const sessionMessages = session?.getMessages() || [];

    return {
      userInput: userMessage,
      messages: [],
      sessionMessages: sessionMessages as any,
      finalResponse: null,
      roundCount: 0,
      maxRounds: this.config.maxToolRounds,
      hasToolCalls: false,
      isStreaming: false,
      abortSignal: this.abortController?.signal,
      getModule: ((name: string) => this.registry.get(name)) as <T>(name: string) => T | undefined,
      metadata: {
        model: this.config.defaultModel,
        maxTokens: this.config.maxTokens,
        temperature: this.config.temperature,
        basePrompt: this.config.systemPrompt,
        workspaceDir: this.config.workspaceDir || '',
        toolTimeout: this.config.toolTimeout,
        toolMaxRetries: this.config.toolMaxRetries,
        memoryEnabled: this.config.memoryEnabled,
        planningEnabled: this.config.planningEnabled,
        language: this.config.systemPrompt?.includes('Chinese') ? 'zh' : undefined,
      }
    };
  }

  /**
   * 发送消息（非流式）
   */
  async sendMessage(userMessage: string): Promise<string> {
    if (this.isRunning) {
      throw new Error('Agent is already running. Call abort() first or wait for completion.');
    }

    this.isRunning = true;
    this.abortController = new AbortController();

    try {
      this.emitEvent({ type: 'thinking', data: null });

      const ctx = this.buildContext(userMessage);

      // 执行工作流
      const result = await this.engine.execute(chatLoopWorkflow, ctx);

      this.emitEvent({ type: 'message', data: { role: 'user', content: userMessage } });
      this.emitEvent({ type: 'message', data: { role: 'assistant', content: result.finalResponse || '' } });
      this.emitEvent({ type: 'done', data: null });

      return result.finalResponse || '';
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

      const session = this.getSession();
      const sessionMessages = session?.getMessages() || [];

      const ctx: WorkflowContext = {
        userInput: userMessage,
        messages: [],
        sessionMessages: sessionMessages as any,
        finalResponse: null,
        roundCount: 0,
        maxRounds: this.config.maxToolRounds,
        hasToolCalls: false,
        isStreaming: true,
        abortSignal: this.abortController?.signal,
        getModule: ((name: string) => this.registry.get(name)) as <T>(name: string) => T | undefined,
        metadata: {
          model: this.config.defaultModel,
          maxTokens: this.config.maxTokens,
          temperature: this.config.temperature,
          basePrompt: this.config.systemPrompt,
          workspaceDir: this.config.workspaceDir || '',
          toolTimeout: this.config.toolTimeout,
          toolMaxRetries: this.config.toolMaxRetries,
          memoryEnabled: this.config.memoryEnabled,
          planningEnabled: this.config.planningEnabled,
          onStreamDelta: (text: string) => {
            this.emitEvent({ type: 'stream_delta', data: { text } });
          },
          onToolCallStart: (name: string, args: Record<string, unknown>) => {
            this.emitEvent({
              type: 'tool_call',
              data: { name, arguments: JSON.stringify(args) }
            });
          },
          onToolResult: (name: string, result: unknown) => {
            const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
            const success = typeof result === 'object' && result !== null && 'error' in result ? false : true;
            this.emitEvent({
              type: 'tool_result',
              data: { name, success, result: resultStr }
            });
          }
        }
      };

      // 使用工作流引擎执行完整对话循环
      await this.engine.execute(chatLoopWorkflow, ctx);

      // 获取最终回复
      const sessionManager = this.getSession();
      const messages = sessionManager?.getMessages() || [];
      let finalResponse = '';
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant' && messages[i].content) {
          finalResponse = messages[i].content;
          break;
        }
      }

      this.emitEvent({
        type: 'stream_end',
        data: {
          hasToolCalls: ctx.hasToolCalls,
          fullContent: finalResponse,
          finishReason: (ctx.metadata.lastFinishReason as string) || 'stop'
        }
      });
      this.emitEvent({ type: 'done', data: null });
      yield;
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

  // ======================================================================
  // 会话管理
  // ======================================================================

  /** 清空当前会话 */
  clearSession(): void {
    this.getSession()?.clearMessages();
  }

  /** 重置整个会话 */
  resetSession(): void {
    const session = this.getSession();
    if (session) {
      session.clearMessages();
      session.updateConfig({
        model: this.config.defaultModel,
        systemPrompt: this.config.systemPrompt,
        maxTokens: this.config.maxTokens,
        temperature: this.config.temperature,
      });
    }
  }

  /** 获取对话历史 */
  getHistory(): import('../types/api.js').Message[] {
    const session = this.getSession();
    if (!session) return [];
    return session.getMessages().map(msg => ({
      role: msg.role,
      content: msg.content,
      ...(msg.toolCalls && {
        toolCalls: msg.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
        }))
      }),
      ...(msg.toolCallId && { toolCallId: msg.toolCallId })
    }));
  }

  /** 获取任务摘要 */
  getTaskSummary(): string {
    const tasks = this.getTasks();
    return tasks?.getSummary() || 'No tasks.';
  }

  /** 获取压缩状态 */
  getCompactionStatus(): {
    tokenEstimate: TokenEstimate;
    autoCompactThreshold: number;
    warningThreshold: number;
    isNearLimit: boolean;
    shouldCompact: boolean;
    lastCompactTime: number;
    config: CompactionConfig;
  } {
    return this.getCompaction().getStatus(this.getHistory());
  }

  /** 手动执行压缩 */
  async compact(customInstructions?: string): Promise<CompactionResult> {
    const messages = this.getHistory();
    return this.getCompaction().fullCompact(
      messages,
      this.registry.get<ApiModule>('api')!.getClient(),
      this.config.defaultModel,
      customInstructions
    );
  }
}

export default Agent;
