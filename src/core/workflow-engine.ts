/**
 * 顶层工作流引擎（WorkflowEngine）
 *
 * 设计理念 7 + 架构文档第 17 行：workflow 在整个项目的最高层级，
 * 从启动开始就管理整个工作流的执行。
 *
 * 职责（纯编排，不含业务逻辑）：
 * - 持有 ModuleRegistry（能力供给）
 * - 驱动锚点链（状态锚点流转）
 * - 调度模块完成每一步（LLM/实体/上下文/工具等均为模块）
 * - 管理快照栈 / 回退 / 备用路径（P6 完善）
 * - 持有 lastFinalOutput 实现跨任务衔接（理念 1）
 *
 * Agent 现在降级为对本类的薄门面（供 TUI 等旧消费者兼容）。
 *
 * @module core/workflow-engine
 */

import { randomUUID } from 'node:crypto';
import type { AgentConfig, AgentEvent, AgentEventHandler } from '../types/index.js';
import type { CompactionResult, CompactionConfig, TokenEstimate } from '../types/compaction.js';
import {
  ModuleRegistry,
  ApiModule,
  ToolModule,
  SessionModule,
  MemoryModule,
  PlanningModule,
  CompactionModule,
  SkillModule,
  PromptModule,
} from './module-registry.js';
import { StepExecutor } from '../../workflow/index.js';
import { anchorInnerLoop } from '../../workflow/workflows/anchor-inner-loop.js';
import type { WorkflowContext } from '../../workflow/types.js';
import { EntityParser, type EntityExtractionLLM } from './anchor/entity-parser.js';
import {
  AnchorPlanner,
  type PlanningLLM,
  type ToolDescription,
  type ToolRegistryLike,
} from './anchor/anchor-planner.js';
import { AnchorContextImpl } from './anchor/anchor-context.js';
import { StanceTransformer } from './anchor/stance-transformer.js';
import type { Anchor, AnchorContext, DataEntity, EntityRepository, Snapshot } from './anchor/types.js';
import { LlmModule } from './modules/llm-module.js';
import { EntityModule } from './modules/entity-module.js';
import { ContextBuilderModule } from './modules/context-builder-module.js';
import { AnchorPlannerModule } from './modules/anchor-planner-module.js';
import { WorkspaceSyncModule } from './modules/workspace-sync-module.js';
import { SnapshotModule } from './modules/snapshot-module.js';
import { driveEFSM } from '../../workflow/engine/efsm-driver.js';

/**
 * 顶层工作流引擎
 * 从启动起统筹整个工作流：模块初始化 → 接收任务 → 规划锚点链 → 驱动锚点流转 → 产出 final_output。
 */
export class WorkflowEngine {
  /** 模块注册中心（能力供给） */
  private registry: ModuleRegistry;

  /** 步骤执行器（推进单个工作流，如 anchorInnerLoop） */
  private stepExecutor: StepExecutor;

  /** Agent 配置 */
  private config: AgentConfig;

  /** 事件处理器集合 */
  private eventHandlers: Set<AgentEventHandler> = new Set();

  /** 是否正在运行 */
  private isRunning = false;

  /** 中断控制器 */
  private abortController: AbortController | null = null;

  /**
   * 上一轮 final_output（理念 1：结果锚点作为下一任务的起始锚点）
   * 跨 runAnchorChain 调用复用，实现状态持续流转
   */
  private lastFinalOutput: DataEntity | undefined;

  /**
   * 创建工作流引擎
   * 接收配置，自动创建 ModuleRegistry 并注册所有模块（含 Llm/Entity/Context 等通用模块）
   */
  constructor(config?: Partial<AgentConfig>) {
    this.config = {
      apiUrl: config?.apiUrl || 'http://localhost:7333',
      defaultModel: config?.defaultModel || 'Qwen3.5-9B-Q4_K_M',
      systemPrompt: config?.systemPrompt || 'You are Sharon, a helpful AI assistant.',
      maxTokens: config?.maxTokens || 4096,
      temperature: config?.temperature || 0.7,
      maxToolRounds: config?.maxToolRounds || 10,
      memoryDir: config?.memoryDir,
      memoryEnabled: config?.memoryEnabled !== false,
      toolTimeout: config?.toolTimeout || 30000,
      toolMaxRetries: config?.toolMaxRetries || 0,
      planningEnabled: config?.planningEnabled !== false,
      compactionEnabled: config?.compactionEnabled !== false,
      contextWindowSize: config?.contextWindowSize || 16384,
      workspaceDir: config?.workspaceDir,
    };

    this.stepExecutor = new StepExecutor();
    this.registry = this.createDefaultRegistry(this.config);
  }

  /**
   * 从配置创建默认模块注册中心
   * 按依赖顺序注册：基础设施 → 通用能力模块 → 业务模块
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

    // 基础设施
    registry.register(new PromptModule());
    registry.register(new ApiModule());
    // 通用能力模块（依赖 Api/Prompt）
    registry.register(new LlmModule());
    registry.register(new EntityModule());
    registry.register(new ContextBuilderModule());
    registry.register(new AnchorPlannerModule());
    registry.register(new WorkspaceSyncModule());
    registry.register(new SnapshotModule());
    // 业务模块
    registry.register(new ToolModule());
    registry.register(new SessionModule());
    registry.register(new SkillModule());
    registry.register(new MemoryModule());
    registry.register(new PlanningModule());
    registry.register(new CompactionModule());

    return registry;
  }

  /**
   * 异步初始化：初始化所有模块、hydrate 实体仓库、扫描工作目录、同步模型
   */
  async initialize(): Promise<void> {
    await this.registry.initializeAll();

    const entity = this.getModule<EntityModule>('entity');
    if (entity) {
      // v1.2：从磁盘 hydrate 实体仓库（实现跨 turn 状态持续流转）
      await entity.hydrate();

      // 同步 SnapshotModule 的 sessionId
      const snapshot = this.getModule<SnapshotModule>('snapshot');
      snapshot?.setSessionId(entity.getRepository().getSessionId());

      // 工作目录全量扫描为实体（理念 2，通过 WorkspaceSyncModule）
      const workspaceSync = this.getModule<WorkspaceSyncModule>('workspace-sync');
      if (this.config.workspaceDir && workspaceSync) {
        try {
          await workspaceSync.fullScan();
        } catch {
          // 扫描失败不影响主流程
        }
      }

      // 崩溃恢复：加载最近快照（理念 2、6）
      if (snapshot) {
        try {
          await snapshot.loadLast();
        } catch {
          // 快照恢复失败不影响主流程
        }
      }
    }

    // 查询服务器当前模型
    try {
      const api = this.getModule<ApiModule>('api');
      const llm = this.getModule<LlmModule>('llm');
      if (api) {
        const status = await api.getClient().getStatus();
        if (status.model) {
          this.config.defaultModel = status.model;
          llm?.setDefaultModel(status.model);
          const session = this.getModule<SessionModule>('session');
          session?.getManager().updateConfig({ model: status.model });
        }
      }
    } catch {
      // 服务器不可达时保留默认模型
    }
  }

  // ======================================================================
  // 模块访问
  // ======================================================================

  /** 获取模块注册中心 */
  getRegistry(): ModuleRegistry {
    return this.registry;
  }

  /** 按名称获取模块 */
  getModule<T extends { name: string }>(name: string): T | undefined {
    return this.registry.get<T>(name);
  }

  /** 获取 LlmModule */
  getLlm(): LlmModule {
    const llm = this.getModule<LlmModule>('llm');
    if (!llm) throw new Error('LlmModule not available');
    return llm;
  }

  /** 获取 EntityModule */
  getEntity(): EntityModule {
    const entity = this.getModule<EntityModule>('entity');
    if (!entity) throw new Error('EntityModule not available');
    return entity;
  }

  /** 获取步骤执行器 */
  getStepExecutor(): StepExecutor {
    return this.stepExecutor;
  }

  /** 获取当前配置的副本 */
  getConfig(): AgentConfig {
    return { ...this.config };
  }

  /** 获取工作空间目录 */
  getWorkspaceDir(): string {
    return this.config.workspaceDir || '';
  }

  isMemoryEnabled(): boolean {
    return this.config.memoryEnabled === true;
  }

  isPlanningEnabled(): boolean {
    return this.config.planningEnabled === true;
  }

  isCompactionEnabled(): boolean {
    return this.config.compactionEnabled !== false;
  }

  isEngineRunning(): boolean {
    return this.isRunning;
  }

  // ======================================================================
  // 模块开关控制
  // ======================================================================

  enableMemory(): void {
    this.config.memoryEnabled = true;
    const ctx = this.registry.getContext();
    ctx.config.memoryEnabled = true;
  }

  disableMemory(): void {
    this.config.memoryEnabled = false;
    const ctx = this.registry.getContext();
    ctx.config.memoryEnabled = false;
    const tools = this.getModule<ToolModule>('tools')?.getManager();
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
    const tools = this.getModule<ToolModule>('tools')?.getManager();
    if (tools) {
      tools.unregister('task_create');
      tools.unregister('task_update');
      tools.unregister('task_list');
      tools.unregister('task_remove');
    }
  }

  enableCompaction(): void {
    this.config.compactionEnabled = true;
    this.getModule<CompactionModule>('compaction')?.getManager().updateConfig({ enabled: true });
  }

  disableCompaction(): void {
    this.config.compactionEnabled = false;
    this.getModule<CompactionModule>('compaction')?.getManager().updateConfig({ enabled: false });
  }

  // ======================================================================
  // 模型管理
  // ======================================================================

  async getAvailableModels(): Promise<{ id: string; ownedBy: string }[]> {
    const api = this.getModule<ApiModule>('api');
    if (!api) return [];
    const response = await api.getClient().getModels();
    return response.data.map((m) => ({ id: m.id, ownedBy: m.ownedBy }));
  }

  async switchModel(modelName: string): Promise<void> {
    const api = this.getModule<ApiModule>('api');
    if (!api) throw new Error('ApiModule not available');
    await api.getClient().switchModel(modelName);
    this.config.defaultModel = modelName;
    this.getLlm().setDefaultModel(modelName);
    this.getModule<SessionModule>('session')?.getManager().updateConfig({ model: modelName });
  }

  updateConfig(config: Partial<AgentConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.apiUrl) {
      const api = this.getModule<ApiModule>('api');
      if (api) api.updateConfig({ baseUrl: config.apiUrl });
    }
    if (config.defaultModel) {
      this.getLlm().setDefaultModel(config.defaultModel);
    }
  }

  // ======================================================================
  // 事件系统
  // ======================================================================

  onEvent(handler: AgentEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  protected emitEvent(event: AgentEvent): void {
    const fullEvent: AgentEvent = {
      ...event,
      timestamp: event.timestamp || new Date(),
    };
    this.eventHandlers.forEach((handler) => handler(fullEvent));
  }

  // ======================================================================
  // 中断控制
  // ======================================================================

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  // ======================================================================
  // 核心编排：锚点链
  // ======================================================================

  /**
   * 构建单锚点工作流上下文
   */
  private buildAnchorWorkflowContext(
    userMessage: string,
    anchorContext: AnchorContext,
    repository: EntityRepository,
    snapshots: Snapshot[],
    isStreaming: boolean,
  ): WorkflowContext {
    const session = this.getModule<SessionModule>('session');
    const sessionMessages = session?.getManager().getMessages() || [];

    const metadata: Record<string, unknown> = {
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
    };

    if (isStreaming) {
      metadata.onStreamDelta = (text: string) => {
        this.emitEvent({ type: 'stream_delta', data: { text } });
      };
      metadata.onToolCallStart = (name: string, args: Record<string, unknown>) => {
        this.emitEvent({
          type: 'tool_call',
          data: { name, arguments: JSON.stringify(args) },
        });
      };
      metadata.onToolResult = (name: string, result: unknown) => {
        const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
        const success =
          typeof result === 'object' && result !== null && 'error' in result ? false : true;
        this.emitEvent({
          type: 'tool_result',
          data: { name, success, result: resultStr },
        });
      };
    }

    return {
      userInput: userMessage,
      messages: [],
      sessionMessages: sessionMessages as any,
      finalResponse: null,
      roundCount: 0,
      maxRounds: this.config.maxToolRounds,
      hasToolCalls: false,
      isStreaming,
      abortSignal: this.abortController?.signal,
      anchorContext,
      getModule: ((name: string) => this.registry.get(name)) as <T>(name: string) => T | undefined,
      metadata,
      snapshots,
      entityRepository: repository,
    };
  }

  /**
   * 创建符合 EntityParser 要求的实体提取 LLM 适配器
   * 通过 LlmModule 调用
   * 注：P5 将 EntityParser 也模块化，届时本适配器移除
   */
  private createEntityExtractionLLM(): EntityExtractionLLM {
    const llm = this.getLlm();
    return {
      extractEntities: async (input: string) => {
        const prompt = `Extract real data entities from the user message. Return ONLY a JSON array of objects with fields:
- type: one of [file, document, user_profile]
- content: string or object
- summary: short description

Do not include the whole user message as an entity. No explanation.

Input: ${input}`;

        try {
          const response = await llm.chat({
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.1,
            maxTokens: 1024,
          });
          const content = response.choices[0]?.message?.content || '';
          const match = content.match(/\[[\s\S]*\]/);
          if (match) {
            return JSON.parse(match[0]) as Array<{
              type: DataEntity['type'];
              content: unknown;
              summary?: string;
            }>;
          }
        } catch {
          // 解析失败时返回空列表
        }
        return [];
      },
    };
  }

  /**
   * 创建 fallback draft_output 实体
   */
  private createFallbackDraftOutput(lastOutput: DataEntity | undefined, anchorId: string): DataEntity {
    return {
      id: `draft_output_${randomUUID().slice(0, 8)}`,
      type: 'draft_output',
      content: lastOutput?.content ?? '',
      provenance: { anchorId, llm: true },
      verified: false,
      dependencies: lastOutput ? [lastOutput.id] : [],
      createdAt: Date.now(),
      summary: 'Draft output fallback',
    };
  }

  /**
   * 执行完整的锚点链（整体工作路径编排，EFSM 驱动）
   * 1. 解析输入实体
   * 2. AnchorPlannerModule.plan 产出 EFSMDefinition
   * 3. driveEFSM 按 transitions + guard 驱动锚点流转（取代线性 for 遍历）
   * 4. 应用 stance 转换得到 final_output
   *
   * 理念 1：上一轮 final_output 可作为下一轮起始依据（通过 lastFinalOutput）
   */
  private async runAnchorChain(
    userMessage: string,
    isStreaming: boolean,
  ): Promise<{ finalOutput: DataEntity; hasToolCalls: boolean; lastFinishReason: string }> {
    const session = this.getModule<SessionModule>('session');
    const sessionId = session?.getManager().id || randomUUID();

    // 复用 EntityModule 持有的仓库（fs 持久化 + 跨 turn 状态）
    const repository = this.getEntity().getRepository();
    const extractionLLM = this.createEntityExtractionLLM();
    const parser = new EntityParser({ llm: extractionLLM });
    const { userInput: userInputEntity, systemStance } = await parser.parseUserInput(
      userMessage,
      sessionId,
      repository,
    );

    const finalOutputEntity: DataEntity = {
      id: `goal_final_output_${randomUUID().slice(0, 8)}`,
      type: 'final_output',
      content: '',
      provenance: { anchorId: 'engine', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: 'final_output',
    };

    // EFSM 规划（理念 1、3）
    const plannerModule = this.getModule<AnchorPlannerModule>('anchor-planner');
    if (!plannerModule) throw new Error('AnchorPlannerModule not available');
    const efsm = await plannerModule.plan(userInputEntity, finalOutputEntity);

    const snapshotModule = this.getModule<SnapshotModule>('snapshot');
    const workspaceSync = this.getModule<WorkspaceSyncModule>('workspace-sync');
    // driveEFSM 仍需要一个内存快照栈引用以支持其回退语义；SnapshotModule 同步持久化
    const snapshots: Snapshot[] = [];
    let lastCtx: WorkflowContext | undefined;

    // EFSM 驱动（理念 1：状态锚点流转）
    const executeAnchor = async (anchor: Anchor): Promise<AnchorContext> => {
      const anchorContext = new AnchorContextImpl(
        anchor,
        repository,
        sessionId,
        this.abortController?.signal,
      );
      const ctx = this.buildAnchorWorkflowContext(
        userMessage,
        anchorContext,
        repository,
        snapshots,
        isStreaming,
      );

      try {
        await this.stepExecutor.execute(anchorInnerLoop, ctx);
      } catch (error) {
        // 失败回退：优先用 SnapshotModule（同步落盘），否则内存栈
        const previous = snapshots[snapshots.length - 1];
        if (previous) {
          if (snapshotModule) {
            await snapshotModule.restore(previous.id);
          } else {
            repository.restore(previous.entities);
          }
          // 同步内存栈：保留 previous（恢复到的状态），丢弃其后的（无）
          const idx = snapshots.findIndex((s) => s.id === previous.id);
          if (idx >= 0) snapshots.length = idx + 1;
        }
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Anchor "${anchor.name}" failed${previous ? ' (rolled back)' : ''}: ${msg}`,
        );
      }
      lastCtx = ctx;

      const output = anchorContext.getOutput();
      if (output) {
        repository.add(output);
      }

      // 快照：内存压栈 + SnapshotModule 持久化（理念 2、6）
      const snapshot: Snapshot = {
        id: `snapshot_${randomUUID().slice(0, 8)}`,
        anchorId: anchor.id,
        sessionId,
        entities: repository.getAll(),
        result: 'success',
        createdAt: Date.now(),
      };
      snapshots.push(snapshot);
      if (snapshotModule) {
        await snapshotModule.capture(anchor.id, repository.getAll()).catch(() => {});
      }

      return anchorContext;
    };

    const { lastOutput, goalReached } = await driveEFSM({
      efsm,
      repository,
      snapshots,
      executeAnchor,
    });

    if (!goalReached) {
      // goal 未达成但无异常：P6 将在此触发 replan；P3 沿用 fallback 继续产出
    }

    const draftOutput =
      lastOutput && lastOutput.type === 'draft_output'
        ? lastOutput
        : this.createFallbackDraftOutput(
            lastOutput,
            efsm.anchors[efsm.anchors.length - 1]?.id || 'unknown',
          );

    if (draftOutput !== lastOutput) {
      repository.add(draftOutput);
    }

    const stanceTransformer = new StanceTransformer();
    const finalOutput = stanceTransformer.transform(draftOutput, systemStance);
    repository.add(finalOutput);

    // 任务级增量同步：把任务过程中产出/修改的工作目录文件回写为实体（理念 2）
    if (workspaceSync) {
      await workspaceSync.incrementalSync().catch(() => {});
    }

    // 理念 1：记录本轮 final_output 作为下一任务起点
    this.lastFinalOutput = finalOutput;

    return {
      finalOutput,
      hasToolCalls: lastCtx?.hasToolCalls ?? false,
      lastFinishReason: (lastCtx?.metadata.lastFinishReason as string) || 'stop',
    };
  }

  /**
   * 发送消息（非流式）
   */
  async sendMessage(userMessage: string): Promise<string> {
    if (this.isRunning) {
      throw new Error('Engine is already running. Call abort() first or wait for completion.');
    }

    this.isRunning = true;
    this.abortController = new AbortController();

    try {
      this.emitEvent({ type: 'thinking', data: null });

      const { finalOutput } = await this.runAnchorChain(userMessage, false);
      const finalContent = String(finalOutput.content || '');

      this.emitEvent({ type: 'message', data: { role: 'user', content: userMessage } });
      this.emitEvent({ type: 'message', data: { role: 'assistant', content: finalContent } });
      this.emitEvent({ type: 'done', data: null });

      return finalContent;
    } catch (error) {
      this.emitEvent({
        type: 'error',
        data: error instanceof Error ? error.message : String(error),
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
    userMessage: string,
  ): AsyncGenerator<void, void, unknown> {
    if (this.isRunning) {
      throw new Error('Engine is already running. Call abort() first or wait for completion.');
    }

    this.isRunning = true;
    this.abortController = new AbortController();

    try {
      this.emitEvent({ type: 'thinking', data: null });

      const { finalOutput, hasToolCalls, lastFinishReason } = await this.runAnchorChain(
        userMessage,
        true,
      );

      this.emitEvent({
        type: 'stream_end',
        data: {
          hasToolCalls,
          fullContent: String(finalOutput.content || ''),
          finishReason: lastFinishReason || 'stop',
        },
      });
      this.emitEvent({ type: 'done', data: null });
      yield;
    } catch (error) {
      this.emitEvent({
        type: 'error',
        data: error instanceof Error ? error.message : String(error),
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

  clearSession(): void {
    this.getModule<SessionModule>('session')?.getManager().clearMessages();
  }

  resetSession(): void {
    const session = this.getModule<SessionModule>('session');
    if (session) {
      const manager = session.getManager();
      manager.clearMessages();
      manager.updateConfig({
        model: this.config.defaultModel,
        systemPrompt: this.config.systemPrompt,
        maxTokens: this.config.maxTokens,
        temperature: this.config.temperature,
      });
    }
  }

  getHistory(): import('../types/api.js').Message[] {
    const session = this.getModule<SessionModule>('session');
    if (!session) return [];
    return session.getManager().getMessages().map((msg) => ({
      role: msg.role,
      content: msg.content,
      ...(msg.toolCalls && {
        toolCalls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      }),
      ...(msg.toolCallId && { toolCallId: msg.toolCallId }),
    }));
  }

  getTaskSummary(): string {
    return this.getModule<PlanningModule>('planning')?.getManager().getSummary() || 'No tasks.';
  }

  getCompactionStatus(): {
    tokenEstimate: TokenEstimate;
    autoCompactThreshold: number;
    warningThreshold: number;
    isNearLimit: boolean;
    shouldCompact: boolean;
    lastCompactTime: number;
    config: CompactionConfig;
  } {
    return this.getModule<CompactionModule>('compaction')!.getManager().getStatus(this.getHistory());
  }

  async compact(customInstructions?: string): Promise<CompactionResult> {
    return this.getModule<CompactionModule>('compaction')!.getManager().fullCompact(
      this.getHistory(),
      this.getModule<ApiModule>('api')!.getClient(),
      this.config.defaultModel,
      customInstructions,
    );
  }
}

export default WorkflowEngine;
