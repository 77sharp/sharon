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
import type { AgentConfig, AgentEvent, AgentEventHandler, EFSMGraphEventData } from '../types/index.js';
import type { CompactionResult, CompactionConfig, TokenEstimate } from '../types/compaction.js';
import {
  ModuleRegistry,
  ApiModule,
  ToolModule,
  SessionModule,
  MemoryModule,
  CompactionModule,
  SkillModule,
  PromptModule,
} from './module-registry.js';
import { StepExecutor } from '../../workflow/index.js';
import { createTransitionActionFactory } from '../../workflow/workflows/transition-action.js';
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
import type { Anchor, AnchorContext, DataEntity, EFSMDefinition, EntityRepository, EntityRequirement, Snapshot, SystemState, Transition } from './anchor/types.js';
import { LlmModule } from './modules/llm-module.js';
import { EntityModule } from './modules/entity-module.js';
import { ContextBuilderModule } from './modules/context-builder-module.js';
import { AnchorAnalyzerModule } from './modules/anchor-analyzer-module.js';
import { AnchorPlannerModule } from './modules/anchor-planner-module.js';
import { WorkspaceSyncModule } from './modules/workspace-sync-module.js';
import { SnapshotModule } from './modules/snapshot-module.js';
import { ToolRegistrarModule } from './modules/tool-registrar-module.js';
import { StanceModule } from './modules/stance-module.js';
import { VerifierModule } from './modules/verifier-module.js';
import { EntityManagerModule } from './modules/entity-manager-module.js';
import { PathExecutionRecorderModule } from './modules/path-execution-recorder-module.js';
import { ExecutionReviewerModule } from './modules/execution-reviewer-module.js';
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
   *
   * 【Part II Task 14】兼容别名：保持原有 API 不变，内部从 lastSystemState 中查找
   * 旧代码可继续通过 lastFinalOutput 访问，新代码推荐用 lastSystemState
   */
  private lastFinalOutput: DataEntity | undefined;

  /**
   * 上一轮 SystemState（Part II Task 14）
   * 跨任务衔接的完整系统状态：entities + workspace + stance + user
   * 替代单一 lastFinalOutput，提供更丰富的状态恢复能力
   */
  private lastSystemState: SystemState | undefined;

  /**
   * 状态栈（Part I Task 7）
   * 仅在 enableStateSnapshot=true 时维护
   * 锚点完成时 pushState，失败时 popState 完整恢复
   */
  private stateStack: SystemState[] = [];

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
      compactionEnabled: config?.compactionEnabled !== false,
      contextWindowSize: config?.contextWindowSize || 16384,
      workspaceDir: config?.workspaceDir,
      // v1.4 Part III：默认启用状态快照（确保 Dashboard 状态栈 tab 正常工作）
      enableStateSnapshot: config?.enableStateSnapshot !== false,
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
    registry.register(new AnchorAnalyzerModule());
    registry.register(new AnchorPlannerModule());
    registry.register(new WorkspaceSyncModule());
    registry.register(new SnapshotModule());
    // 业务模块
    registry.register(new ToolModule());
    registry.register(new ToolRegistrarModule());
    registry.register(new StanceModule());
    registry.register(new VerifierModule());
    registry.register(new SessionModule());
    registry.register(new SkillModule());
    registry.register(new MemoryModule());
    registry.register(new CompactionModule());
    registry.register(new EntityManagerModule());
    // spec execution-record-review：路径执行录制器 + 结构化审查器
    // 顺序：recorder 依赖 module-registry / ctx；reviewer 依赖 llm / recorder
    registry.register(new PathExecutionRecorderModule());
    registry.register(new ExecutionReviewerModule());

    return registry;
  }

  /**
   * 异步初始化：初始化所有模块、hydrate 实体仓库、扫描工作目录、同步模型
   */
  async initialize(): Promise<void> {
    // 注册 FlowDisplay 事件发射器（理念展示）
    const { setFlowDisplayEmitter, showPhase, showConcept } = await import('./flow-display.js');
    setFlowDisplayEmitter((event) => this.emitEvent(event));

    // 理念 7 展示：Workflow 是工作流主体
    showConcept(7, 'start', [
      'WorkflowEngine 是顶层编排者',
      'ModuleRegistry 注册 13 个能力模块（Api/Llm/Entity/Context/Anchor*/Workspace/Snapshot/Tool/Stance/Session/Skill/Memory/Compaction）',
    ]);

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
          // 理念 2 展示：工作目录数据 → 实体
          const entityCount = entity.getRepository().getAll().length;
          showConcept(2, 'done', [
            `工作目录: ${this.config.workspaceDir}`,
            `扫描完成: 已载入 ${entityCount} 个数据实体到仓库`,
            '实体类型：file/document/memory/user_input/tool_result 等',
          ]);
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

    // Part II Task 14：加载 lastSystemState（跨任务状态衔接）
    try {
      await this.restoreLastSystemState();
    } catch {
      // 状态恢复失败不影响主流程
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

  // ====== Part I Task 7: 状态栈管理 ======

  /**
   * 状态入栈：捕获当前系统状态推入栈
   * 仅在 enableStateSnapshot=true 时生效
   * @param repository 实体仓库
   * @returns 是否入栈成功
   */
  pushState(repository: EntityRepository): boolean {
    if (!this.config.enableStateSnapshot) return false;
    if (!repository.captureState) return false;

    const state = repository.captureState();
    this.stateStack.push(state);

    // v1.4 Part III：state_stack_update 事件（push）
    this.emitEvent({
      type: 'state_stack_update',
      data: {
        kind: 'push',
        stateId: state.stateId,
        capturedAt: state.capturedAt,
        depth: this.stateStack.length,
        topStateId: this.stateStack[this.stateStack.length - 1]?.stateId,
      },
      timestamp: new Date(),
    });

    // 深度超限：移除栈底最老状态
    const maxDepth = this.config.maxStateStackDepth ?? 32;
    if (this.stateStack.length > maxDepth) {
      const evicted = this.stateStack.shift();
      // v1.4 Part III：state_stack_update 事件（overflow_evict）
      this.emitEvent({
        type: 'state_stack_update',
        data: {
          kind: 'overflow_evict',
          stateId: evicted?.stateId,
          depth: this.stateStack.length,
          topStateId: this.stateStack[this.stateStack.length - 1]?.stateId,
        },
        timestamp: new Date(),
      });
    }
    return true;
  }

  // ====== Part II Task 14: lastSystemState 跨任务衔接 ======

  /**
   * 跨任务衔接的 lastSystemState（替代单一的 lastFinalOutput）
   * 完整系统状态：entities + workspace + stance + user
   */
  setLastSystemState(state: SystemState | undefined): void {
    this.lastSystemState = state;
    // 兼容：从 SystemState 中提取 final_output 作为 lastFinalOutput 别名
    if (state) {
      const finalOutput = state.entities.find((e) => e.type === 'final_output');
      this.lastFinalOutput = finalOutput;
    } else {
      this.lastFinalOutput = undefined;
    }
  }

  /**
   * 获取 lastSystemState
   */
  getLastSystemState(): SystemState | undefined {
    return this.lastSystemState;
  }

  /**
   * 持久化 SystemState 到 <workspaceDir>/.sharon/state/last_state.json
   * Part II Task 14：实现跨任务状态持续
   */
  private async persistSystemState(state: SystemState | undefined): Promise<void> {
    if (!state) return;
    const workspaceDir = this.config.workspaceDir;
    if (!workspaceDir) return;
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const stateDir = path.join(workspaceDir, '.sharon', 'state');
    const stateFile = path.join(stateDir, 'last_state.json');
    try {
      await fs.mkdir(stateDir, { recursive: true });
      // workspace.files 是 Map<path, FileInfo>，需要序列化为对象
      const workspaceObj = {
        ...state.workspace,
        files: Object.fromEntries(state.workspace.files),
      };
      await fs.writeFile(
        stateFile,
        JSON.stringify(
          {
            stateId: state.stateId,
            capturedAt: state.capturedAt,
            entities: state.entities,
            workspace: workspaceObj,
            stance: state.stance,
            user: state.user,
          },
          null,
          2,
        ),
        'utf-8',
      );
    } catch {
      // 持久化失败不影响主流程
    }
  }

  /**
   * 从 <workspaceDir>/.sharon/state/last_state.json 加载 SystemState
   * Part II Task 14：任务启动时恢复跨任务状态
   */
  private async loadLastSystemState(): Promise<SystemState | undefined> {
    const workspaceDir = this.config.workspaceDir;
    if (!workspaceDir) return undefined;
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const stateFile = path.join(workspaceDir, '.sharon', 'state', 'last_state.json');
    try {
      const raw = await fs.readFile(stateFile, 'utf-8');
      const data = JSON.parse(raw) as {
        stateId: string;
        capturedAt: number;
        entities: SystemState['entities'];
        workspace: Omit<SystemState['workspace'], 'files'> & { files: Record<string, SystemState['workspace']['files'] extends Map<string, infer V> ? V : never> };
        stance: SystemState['stance'];
        user: SystemState['user'];
      };
      const workspace: SystemState['workspace'] = {
        workspaceDir: data.workspace.workspaceDir,
        files: new Map(Object.entries(data.workspace.files)),
        capturedAt: data.workspace.capturedAt,
      };
      return {
        stateId: data.stateId,
        capturedAt: data.capturedAt,
        entities: data.entities,
        workspace,
        stance: data.stance,
        user: data.user,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * 公开的"加载并应用 lastSystemState"方法
   * 在 WorkflowEngine.initialize 末尾调用
   */
  async restoreLastSystemState(): Promise<boolean> {
    const state = await this.loadLastSystemState();
    if (!state) return false;
    this.setLastSystemState(state);

    // v1.4 Part III：last_state_loaded 事件（跨任务衔接恢复信号）
    const workspaceDir = this.config.workspaceDir;
    let source = '<unknown>';
    if (workspaceDir) {
      const path = await import('node:path');
      source = path.join(workspaceDir, '.sharon', 'state', 'last_state.json');
    }
    this.emitEvent({
      type: 'last_state_loaded',
      data: {
        stateId: state.stateId,
        capturedAt: state.capturedAt,
        source,
        entityCount: state.entities.length,
      },
      timestamp: new Date(),
    });

    return true;
  }

  /**
   * 状态出栈：恢复栈顶状态
   * 仅在 enableStateSnapshot=true 时生效
   * @param repository 实体仓库
   * @returns 是否出栈成功
   */
  popState(repository: EntityRepository): boolean {
    if (!this.config.enableStateSnapshot) return false;
    if (this.stateStack.length === 0) return false;
    if (!repository.restoreState) return false;

    const state = this.stateStack.pop()!;
    repository.restoreState(state);

    // v1.4 Part III：state_stack_update 事件（pop）
    this.emitEvent({
      type: 'state_stack_update',
      data: {
        kind: 'pop',
        stateId: state.stateId,
        depth: this.stateStack.length,
        topStateId: this.stateStack[this.stateStack.length - 1]?.stateId,
      },
      timestamp: new Date(),
    });
    return true;
  }

  /**
   * 获取状态栈（只读副本）
   * @returns stateStack 副本
   */
  getStateStack(): SystemState[] {
    return [...this.stateStack];
  }

  /**
   * 清空状态栈
   */
  clearStateStack(): void {
    this.stateStack = [];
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

  /**
   * 发射 EFSM 图事件（Dashboard 可视化）
   */
  private emitEFSMGraph(data: EFSMGraphEventData): void {
    this.emitEvent({ type: 'efsm_graph', data, timestamp: new Date() });
  }

  /**
   * 发射实体更新事件（Dashboard 数据实体 Tab 实时更新）
   */
  private emitEntityUpdate(entity: DataEntity): void {
    this.emitEFSMGraph({
      kind: 'entity_update',
      entity: {
        id: entity.id,
        type: entity.type,
        summary: entity.summary || '',
        provenance: {
          anchorId: entity.provenance.anchorId,
          tool: entity.provenance.tool,
          llm: entity.provenance.llm,
        },
        verified: entity.verified,
        // v1.4 spec time-aware-stance：发送 content 让 Stance Tab 能展示时间/环境
        content: entity.content,
        updatedAt: entity.updatedAt,
      },
    });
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
   * P7：使用类型化字段而非 metadata 弱类型传值
   */
  private buildAnchorWorkflowContext(
    userMessage: string,
    anchorContext: AnchorContext,
    repository: EntityRepository,
    snapshots: Snapshot[],
    isStreaming: boolean,
    transition?: import('./anchor/types.js').Transition,
    efsmProgress?: { currentIndex: number; totalCount: number; originalGoal?: string },
  ): WorkflowContext {
    const session = this.getModule<SessionModule>('session');
    const sessionMessages = session?.getManager().getMessages() || [];

    const ctx: WorkflowContext = {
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
      transition,
      getModule: ((name: string) => this.registry.get(name)) as <T>(name: string) => T | undefined,
      snapshots,
      entityRepository: repository,
      // 类型化配置字段
      model: this.config.defaultModel,
      maxTokens: this.config.maxTokens,
      temperature: this.config.temperature,
      basePrompt: this.config.systemPrompt,
      workspaceDir: this.config.workspaceDir || '',
      toolTimeout: this.config.toolTimeout,
      toolMaxRetries: this.config.toolMaxRetries,
      memoryEnabled: this.config.memoryEnabled,
      language: this.config.systemPrompt?.includes('Chinese') ? 'zh' : undefined,
      // Part II Task 11：执行轨迹 + 检查点（4 步流程填充）
      executionLog: [],
      checkpoints: [],
      // Part II Task 22 治本 D：EFSM 任务进度信号
      // 让 LLM 在多段路径中始终知道"我在第几段、还剩几段、原始目标是什么"
      efsmProgress,
      // 扩展元数据（核心字段已类型化）
      metadata: {},
    };

    if (isStreaming) {
      ctx.onStreamDelta = (text: string) => {
        this.emitEvent({ type: 'stream_delta', data: { text } });
      };
      ctx.onToolCallStart = (name: string, args: Record<string, unknown>) => {
        this.emitEvent({
          type: 'tool_call',
          data: { name, arguments: JSON.stringify(args) },
        });
      };
      ctx.onToolResult = (name: string, result: unknown) => {
        const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
        const success =
          typeof result === 'object' && result !== null && 'error' in result ? false : true;
        this.emitEvent({
          type: 'tool_result',
          data: { name, success, result: resultStr },
        });
      };
    }

    // v1.4 Part III：通用事件发射回调（步骤可转发 execution_log_entry / checkpoint_created 等）
    ctx.emit = (type: string, data: unknown) => {
      this.emitEvent({ type: type as never, data, timestamp: new Date() });
    };

    return ctx;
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

      predictGoalEntity: async (input: string, startEntities?: DataEntity[]) => {
        const stateSummaryLines: string[] = [];
        if (startEntities && startEntities.length > 0) {
          stateSummaryLines.push('0a 实体目录（已有这些实体，请勿重复推 additions）:');
          for (const e of startEntities) {
            stateSummaryLines.push(`- ${e.type} (id=${e.id}, summary="${e.summary}")`);
          }
        } else {
          stateSummaryLines.push('0a 实体目录: （空）');
        }

        const prompt = `Given this user input, predict what type of entity the task should produce as its primary output.

${stateSummaryLines.join('\n')}

Valid entity types: file, document, tool_result, intermediate_data

User input: ${input}

Respond with ONLY a JSON object: {"type": "entity_type", "summary": "brief description of the goal"}

IMPORTANT:
- Do NOT return "draft_output" — that is always predicted by the local code for any task.
- Look at 0a entity list first. If 0a already has a 'file' entity for the same path, do NOT push 'file' again.
- If the task is simple dialogue / greeting / casual chat with no special output type, return:
  {"type": null, "summary": "simple dialogue, no extra goal entity needed"}`;

        try {
          const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 128 });
          if (result && typeof result === 'object' && 'type' in result) {
            const r = result as { type: string | null; summary?: string };
            // LLM 返回 type: null → 简单对话，无需额外目标
            if (r.type === null) {
              return null;
            }
            return { type: r.type, summary: r.summary || `Goal: ${r.type}` };
          }
        } catch {
          // LLM 失败时返回 null
        }
        return null;
      },
    };
  }

  /**
   * 注入 user_entity + system_stance 到 startEntities（理念 10）
   *
   * 0a 起始锚点必须包含 user_entity + system_stance 实体，
   * 这样 planMultiEntity 才能基于 StateDiff 拆分 user_entity modification
   * （自然语言任务成功 = user_entity 前后状态差异推进）。
   *
   * 如果 startEntities 已经有 user_entity/system_stance 则跳过（避免重复）。
   */
  private ensureUserEntityInStart(
    startEntities: DataEntity[],
    userEntity: DataEntity,
    systemStance: DataEntity,
  ): DataEntity[] {
    const hasUserEntity = startEntities.some((e) => e.type === 'user_entity');
    const hasSystemStance = startEntities.some((e) => e.type === 'system_stance');
    if (hasUserEntity && hasSystemStance) return startEntities;
    return [
      ...startEntities,
      ...(hasUserEntity ? [] : [userEntity]),
      ...(hasSystemStance ? [] : [systemStance]),
    ];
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
    // 流程展示：从 FlowDisplay 导入
    const { showStep, showConcept, showPhase } = await import('./flow-display.js');

    const session = this.getModule<SessionModule>('session');
    const sessionId = session?.getManager().id || randomUUID();

    // 规格 execution-record-review：开始新会话 → 重置 recorder
    const recorder = this.getModule<PathExecutionRecorderModule>('path-execution-recorder');
    recorder?.startSession(sessionId);

    // 展示：收到新任务
    showPhase('start', '收到用户任务', 'WorkflowEngine.runAnchorChain 开始执行 6 步子规划流程', [
      `用户消息: "${userMessage.length > 80 ? userMessage.slice(0, 77) + '...' : userMessage}"`,
      `Session: ${sessionId}`,
    ]);

    // 6 步流程步骤 1：分析起始锚点 0a + 预测目标锚点 0b
    // 注意：showStep(1, 'start') 推迟到 parseUserInput + captureStartState + predictGoalState 之后，
    // 这样"开始"状态能携带已解析的起始锚点实体和目标锚点实体列表。

    // 复用 EntityModule 持有的仓库（fs 持久化 + 跨 turn 状态）
    const repository = this.getEntity().getRepository();
    const extractionLLM = this.createEntityExtractionLLM();
    const parser = new EntityParser({ llm: extractionLLM });
    const { userInput: userInputEntity, userEntity: userEntityEntity, systemStance, predictedGoalEntities } =
      await parser.parseUserInput(
        userMessage,
        sessionId,
        repository,
        this.lastFinalOutput, // 理念 1：结果锚点显式注入下次 start
      );

    // 6 步流程步骤 2：用情景状态锚点分析器分析起始锚点 0a
    // Part I Task 2：使用 captureStartState 替代 analyzeStartAnchor（状态 vs 需求语义化）
    const analyzerModule = this.getModule<AnchorAnalyzerModule>('anchor-analyzer');
    const analyzer = analyzerModule?.getAnalyzer();
    const startEntities: DataEntity[] = analyzer
      ? analyzer.captureStartState(userMessage, repository, this.lastFinalOutput)
      : [userInputEntity, systemStance, ...(this.lastFinalOutput ? [this.lastFinalOutput] : [])];

    // 6 步流程步骤 1：消费 predictedGoalEntities 作为目标锚点 0b
    // Part I Task 2：使用 predictGoalState 替代 predictGoalAnchor
    let goalEntities: DataEntity[] = predictedGoalEntities;
    if (goalEntities.length === 0 && analyzer) {
      goalEntities = await analyzer.predictGoalState(userMessage, startEntities);
    }

    // 展示：理念 1 + 理念 9 - 解析出 0a 和 0b
    // v1.4 spec time-aware-stance：在状态锚点流转步骤中显示 system_stance 的当前时间 + 时段 + tone
    const stanceContent = systemStance.content && typeof systemStance.content === 'object'
      ? (systemStance.content as Record<string, unknown>)
      : null;
    const stanceTime = stanceContent?.currentTimeHuman;
    const stanceTz = stanceContent?.timezone;
    const stanceTimeOfDay = stanceContent?.timeOfDay;
    const stanceSuggestedTone = stanceContent?.suggestedTone;
    const stanceTimeLines: string[] = [];
    if (typeof stanceTime === 'string') {
      stanceTimeLines.push(
        `系统当前时间: ${stanceTime}${typeof stanceTz === 'string' ? ` (${stanceTz})` : ''}`,
      );
    }
    if (typeof stanceTimeOfDay === 'string') {
      const tonePart = typeof stanceSuggestedTone === 'string'
        ? ` → 推荐 tone: ${stanceSuggestedTone}`
        : '';
      stanceTimeLines.push(`时段: ${stanceTimeOfDay}${tonePart}`);
    }
    showConcept(1, 'progress', [
      `起始锚点 0a: ${userInputEntity.type} (id=${userInputEntity.id})`,
      `目标锚点 0b: ${goalEntities.map((e) => e.type).join(', ') || '(自动预测)'}`,
      this.lastFinalOutput
        ? `上一轮 final_output: ${this.lastFinalOutput.type} (id=${this.lastFinalOutput.id}) → 注入本次 start`
        : '首次任务: 无上一轮 final_output',
      ...stanceTimeLines,
    ]);
    showConcept(9, 'progress', [
      `起始锚点 0a 实体: ${startEntities.map((e) => e.type).join(', ')}`,
      `目标锚点 0b 实体: ${goalEntities.map((e) => e.type).join(', ')}`,
      `user_entity: ${userEntityEntity.type}, system_stance_entity: ${systemStance.type}`,
    ]);

    // 6 步流程步骤 1 · 开始 + 完成：携带已解析的起始/目标锚点实体列表
    // start 列出解析出的实体，done 标记完成
    const startEntityLines = startEntities.length > 0
      ? startEntities.map((e) => `  0a · ${e.type} (id=${e.id})`)
      : ['  0a · (无起始锚点实体)'];
    const goalEntityLines = goalEntities.length > 0
      ? goalEntities.map((e) => `  0b · ${e.type} (id=${e.id})`)
      : ['  0b · (无目标锚点实体)'];
    showStep(1, 'start', [
      '已解析的起始锚点 0a 实体：',
      ...startEntityLines,
      '已预测的目标锚点 0b 实体：',
      ...goalEntityLines,
    ]);
    showStep(1, 'done', [
      '✓ user_entity + system_stance_entity 已建立',
      `✓ draft_output 目标实体: ${goalEntities.find((e) => e.type === 'draft_output')?.type || '(fallback final_output)'}`,
    ]);

    // 优先用 draft_output（"回复的数据实体"）作为 goal，其次 final_output/首个
    const fallbackFinalOutputEntity: DataEntity = {
      id: `goal_final_output_${randomUUID().slice(0, 8)}`,
      type: 'final_output',
      content: '',
      provenance: { anchorId: 'engine', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: 'final_output',
    };
    const finalOutputEntity: DataEntity =
      goalEntities.find((e) => e.type === 'draft_output')
      || goalEntities.find((e) => e.type === 'final_output')
      || goalEntities[0]
      || fallbackFinalOutputEntity;

    // 理念 11：在路线规划前用实体管理器补充语义相关实体
    // 路线规划器只能做类型级匹配，enrichStartEntities 用 RAG-lite 检索
    // 发现语义相关但类型不同的实体，补充到起始实体集合中
    {
      const entityManager = this.registry.get<EntityManagerModule>('entity-manager');
      if (entityManager) {
        try {
          const beforeCount = startEntities.length;
          const enriched = await entityManager.enrichStartEntities(
            userMessage,
            startEntities,
            repository,
          );
          if (enriched.length > beforeCount) {
            // 用 enriched 替换 startEntities（变量是 const，用 splice 原地修改）
            startEntities.splice(0, startEntities.length, ...enriched);
            showConcept(11, 'progress', [
              `RAG-lite 检索补充 ${enriched.length - beforeCount} 个语义相关实体`,
              `起始实体: ${startEntities.map((e) => e.type).join(', ')}`,
            ]);
          }
        } catch {
          // RAG 检索失败不影响主流程
        }
      }
    }

    // EFSM 规划（理念 1、3）
    const plannerModule = this.getModule<AnchorPlannerModule>('anchor-planner');
    if (!plannerModule) throw new Error('AnchorPlannerModule not available');

    // 6 步流程步骤 3 + 4：任务路线规划器 + 路线锚点规划器
    showStep(3, 'start', [
      'AnchorPlannerModule.plan 调用 RoutePlanner.planRoute + AnchorRoutePlanner.findMiddleAnchor',
      '路径生成：从 start 到 goal 的 3 条候选路径（按复杂度排序）',
    ]);
    showConcept(11, 'start', [
      'RoutePlanner 解析实体 → 工具能力匹配',
      '阶段 1: produces/consumes 精确结构化匹配（tool.consumes ⊇ startTypes && tool.produces ⊇ goalTypes）',
      '阶段 2: 启发式参数推断（file/document/user_input 类型推断 + 名称模式匹配）',
    ]);
    showConcept(12, 'start', [
      'AnchorRoutePlanner 在路径中找重要中间锚点',
      '基于 ImportanceScorer 打分（类型权重 + 依赖链深度）',
    ]);
    showConcept(3, 'start', [
      '路径确认后递归二分: (1a)→(2a)→(1b)',
      '如果 (1a)→(2a) 或 (2a)→(1b) 需要更多锚点，则继续子规划',
    ]);

    // 注册规划步骤回调：每次 planRecursive 决策时转发到 Dashboard（理念 3 递归二分可视化）
    plannerModule.setPlanningStepCallback((step) => {
      this.emitEFSMGraph({ kind: 'planning_step', planningStep: step });
    });

    // 理念 9 治本：多实体场景用 planMultiEntity 拆分 3 维差异独立规划
    // 单实体场景继续用 plan() 走单对递归二分
    const useMultiEntityPlan = startEntities.length > 1 || goalEntities.length > 1;
    let efsm: EFSMDefinition;
    if (useMultiEntityPlan) {
      // 注入 0a 全景（含 user_entity + system_stance）到 startEntities
      // 确保 planMultiEntity 能看到 user_entity 状态变化
      const enrichedStart = this.ensureUserEntityInStart(startEntities, userEntityEntity, systemStance);
      const { efsm: planEfsm, planResult } = await plannerModule.planMultiEntity(
        enrichedStart,
        goalEntities,
      );
      efsm = planEfsm;
      // 展示 planMultiEntity 拆分结果（理念 9 治本可视化）
      showConcept(9, 'progress', [
        `planMultiEntity StateDiff:`,
        `  modifications: ${planResult.stateDiffResult.stateDiff.modifications.length}`,
        `  additions: ${planResult.stateDiffResult.stateDiff.additions.length}`,
        `  removals: ${planResult.stateDiffResult.stateDiff.removals.length}`,
        `  unchanged: ${planResult.stateDiffResult.stateDiff.unchanged.length}`,
        `uncovered: ${JSON.stringify(planResult.uncovered)}`,
      ]);
    } else {
      efsm = await plannerModule.plan(userInputEntity, finalOutputEntity);
    }

    // 发射 EFSM 图事件（Dashboard 可视化）
    this.emitEFSMGraph({
      kind: 'planned',
      efsm: {
        // 理念 14：Anchor 纯声明式，只有 inputEntities；outputEntity 属于 Transition（路径）
        anchors: efsm.anchors.map((a) => ({
          id: a.id,
          name: a.name,
          inputTypes: a.inputEntities.map((e) => e.type),
          inputDescriptions: a.inputEntities.map((e) => e.description),
        })),
        transitions: efsm.transitions.map((t) => ({
          from: t.from,
          to: t.to,
          name: t.name,
          inputType: t.inputEntity.type,
          inputDescription: t.inputEntity.description,
          outputType: t.outputEntity.type,
          outputDescription: t.outputEntity.description,
          availableTools: t.availableTools,
          maxRounds: t.maxRounds,
          verifiers: t.verifiers,
        })),
        start: efsm.start,
        goal: efsm.goal.description,
      },
    });

    showConcept(3, 'done', [
      `EFSM 已规划: ${efsm.anchors.length} 个锚点, ${efsm.transitions.length} 个 transition`,
      `起点: ${efsm.start}, 终点评估: ${efsm.goal.description || '(自定义 goal)'}`,
    ]);
    showConcept(11, 'done', [
      `候选路径: ${efsm.anchors.length} 个锚点串联`,
      `每个 transition 都满足: tool.consumes ⊇ startTypes && tool.produces ⊇ goalTypes`,
    ]);
    showConcept(12, 'done', [
      `中间锚点选择: ${efsm.anchors.slice(1, -1).map((a) => a.name || a.id).join(' → ') || '(无需中间锚点)'}`,
    ]);
    showStep(4, 'done', [
      '✓ 可行路径已确认',
      `✓ EFSM 包含 ${efsm.anchors.length} 个状态节点和 ${efsm.transitions.length} 条转换边`,
    ]);

    const snapshotModule = this.getModule<SnapshotModule>('snapshot');
    const workspaceSync = this.getModule<WorkspaceSyncModule>('workspace-sync');
    // driveEFSM 仍需要一个内存快照栈引用以支持其回退语义；SnapshotModule 同步持久化
    const snapshots: Snapshot[] = [];
    let lastWfCtx: WorkflowContext | undefined;

    // Task 8（理念 14）：为每个 transition 注入真实 action，
    // 将 anchorInnerLoop 4 步执行逻辑封装到 transition.action 中
    //
    // Part II Task 22 治本 D：构造 efsmProgress（总段数 + 当前 transition 索引），
    // 注入每个 transition 对应的 WorkflowContext，让 LLM 始终知道任务进度。
    // 计算方法：transition 在 efsm.transitions 数组中的索引 = 顺序上的第几段。
    const transitionsArr = efsm.transitions;
    const totalTransitions = transitionsArr.length;
    const makeAction = createTransitionActionFactory({
      stepExecutor: this.stepExecutor,
      buildWorkflowContext: (actx, transition) => {
        // 找到当前 transition 在 EFSM 中的索引（段号）
        const currentIndex = transitionsArr.findIndex((t) => t === transition);
        const efsmProgress = {
          currentIndex: currentIndex >= 0 ? currentIndex : 0,
          totalCount: totalTransitions,
          originalGoal: userMessage,
        };
        const wfCtx = this.buildAnchorWorkflowContext(
          userMessage,
          actx,
          repository,
          snapshots,
          isStreaming,
          transition,
          efsmProgress,
        );
        lastWfCtx = wfCtx;
        return wfCtx;
      },
      repository,
    });
    for (const t of efsm.transitions) {
      t.action = makeAction(t);
    }

    // Fallback: 当 EFSM 无 transition 时（规划器对单锚点直接路径的特殊情况），
    // driveEFSM 不会触发任何 action；这里显式执行起始锚点的 inner loop，
    // 保持 Task 8 之前 executeAnchor 的回退语义。
    // 理念 15：单锚点路径同样需要状态验证 — 验证失败时回退 + replan（携带失败原因）
    let lastOutput: DataEntity | undefined;
    let goalReached: boolean = false;
    if (efsm.transitions.length === 0 && efsm.anchors.length > 0) {
      const startAnchor = efsm.anchors[0];
      // 保存执行前的仓库状态，用于验证失败时回退
      const preExecEntities = repository.getAll();
      const anchorContext = new AnchorContextImpl(
        startAnchor,
        repository,
        sessionId,
        this.abortController?.signal,
        {
          userEntity: userEntityEntity,
          systemStanceEntity: systemStance,
          previousUserEntity: this.lastSystemState?.user,
        },
      );
      // v1.4 Part III：跨任务状态衔接统一走 lastSystemState（在 createContext 前已恢复）
      // 不再通过 lastFinalOutput 单实体注入（避免与 lastSystemState 重复）
      const wfCtx = this.buildAnchorWorkflowContext(
        userMessage,
        anchorContext,
        repository,
        snapshots,
        isStreaming,
      );
      lastWfCtx = wfCtx;
      // 发射锚点状态：active
      this.emitEFSMGraph({ kind: 'anchor_status', anchorId: startAnchor.id, anchorStatus: 'active', activeAnchorId: startAnchor.id });
      await this.stepExecutor.execute(anchorInnerLoop, wfCtx);
      const output = anchorContext.getOutput();
      if (output) {
        repository.add(output);
        // 发射实体更新事件（Dashboard 可视化）
        this.emitEntityUpdate(output);
      }

      // 理念 15：状态验证（单锚点 fallback 路径）
      // 为单锚点 EFSM 生成验证器并执行，验证失败时触发回退 + replan
      // 理念 14：generateVerifiers 接收 EntityRequirement（从 finalOutputEntity 构造）
      const verifierModule = this.getModule<VerifierModule>('verifier');
      const plannerModule = this.getModule<AnchorPlannerModule>('anchor-planner');
      let verificationPassed = true;
      if (verifierModule && plannerModule && output) {
        const finalOutputReq: EntityRequirement = {
          type: finalOutputEntity.type,
          mustExist: false,
          description: finalOutputEntity.summary || `${finalOutputEntity.type} entity`,
        };
        const verifiers = plannerModule.generateVerifiers(finalOutputReq);
        // 增强：单锚点 EFSM 的 outputEntity 通常是 draft_output（描述泛化），
        // 但用户可能请求了文件下载/图片下载。检查用户消息补充文件验证器。
        const userMsgLower = userMessage.toLowerCase();
        const mentionsDownload = /下载|download|图片|image|file|文件/.test(userMsgLower);
        if (mentionsDownload && !verifiers.includes('file_exists')) {
          verifiers.push('file_exists');
        }
        if (mentionsDownload && !verifiers.includes('file_is_valid')) {
          const mentionsImage = /图片|image|\.jpg|\.jpeg|\.png|\.gif/.test(userMsgLower);
          if (mentionsImage) {
            verifiers.push('file_is_valid');
          }
        }
        if (verifiers.length > 0) {
          const verifyResult = await verifierModule.verify(verifiers, anchorContext);
          if (!verifyResult.valid) {
            verificationPassed = false;
            const failureReason = verifyResult.reason || '状态验证失败（单锚点路径）';
            showConcept(15, 'failed', [
              `单锚点 "${startAnchor.id}" 状态验证失败`,
              `原因: ${failureReason}`,
              `验证器: ${verifiers.join(', ')}`,
            ], '状态验证失败 → 回退 + replan（携带失败原因）');
            // 发射锚点状态：failed + 验证结果
            this.emitEFSMGraph({ kind: 'verification', anchorId: startAnchor.id, anchorStatus: 'failed', verificationResult: verifyResult, activeAnchorId: startAnchor.id });

            // 回退：恢复仓库到执行前状态
            repository.restore(preExecEntities);

            // 理念 6：replan with failure reason（使 LLM 能感知失败原因并尝试不同方法）
            // 理念 14：单锚点路径无 transition，构造虚拟 transition 携带 outputEntity
            try {
              const failedTransition: Transition = {
                from: '',
                to: startAnchor.id,
                name: `->${startAnchor.id}`,
                action: async (ctx) => ctx,
                inputEntity: startAnchor.inputEntities[0] ?? { type: 'user_input', mustExist: true, description: 'input' },
                outputEntity: finalOutputReq,
                promptTemplate: '',
                availableTools: [],
                maxRounds: 5,
                verifiers: [],
              };
              const altSub = await plannerModule.replan(startAnchor, [startAnchor.id], failureReason, failedTransition);
              if (altSub && altSub.anchors.length > 0) {
                // 注入真实 inner loop action（关键修复：占位 action 不会执行 LLM 调用）
                for (const t of altSub.transitions) {
                  t.action = makeAction(t);
                }
                showConcept(15, 'alternate', [
                  `replan 产出备用子 EFSM: ${altSub.anchors.length} 锚点, ${altSub.transitions.length} 转换`,
                  `失败原因已注入规划 prompt: ${failureReason}`,
                ], '备用路径生效（携带失败原因）');

                // 通过 driveEFSM 执行备用子 EFSM（享有完整的状态验证 + 回退机制）
                const driveResult = await driveEFSM({
                  efsm: altSub,
                  repository,
                  snapshots,
                  createContext: async (anchor: Anchor, transition?: Transition): Promise<AnchorContext> => {
                    const actx = new AnchorContextImpl(
                      anchor,
                      repository,
                      sessionId,
                      this.abortController?.signal,
                      {
                        userEntity: userEntityEntity,
                        systemStanceEntity: systemStance,
                        previousUserEntity: this.lastSystemState?.user,
                      },
                      transition,
                    );
                    // v1.4 Part III：跨任务衔接统一走 lastSystemState，不再单实体注入
                    return actx;
                  },
                  onAnchorExecuted: async (anchorId, entities) => {
                    const snap: Snapshot = {
                      id: `snapshot_${randomUUID().slice(0, 8)}`,
                      anchorId,
                      sessionId,
                      entities,
                      result: 'success',
                      createdAt: Date.now(),
                    };
                    snapshots.push(snap);
                    if (snapshotModule) {
                      await snapshotModule.capture(anchorId, entities).catch(() => {});
                    }
                    // 发射实体更新事件（Dashboard 可视化）
                    for (const e of entities) {
                      this.emitEntityUpdate(e);
                    }
                  },
                  onFailureReplan: async (failed, reason, failedTransition) => {
                    const previous = snapshots[snapshots.length - 1];
                    if (previous) {
                      if (snapshotModule) {
                        await snapshotModule.restore(previous.id).catch(() => {});
                      }
                      const idx = snapshots.findIndex((s) => s.id === previous.id);
                      if (idx >= 0) snapshots.length = idx + 1;
                    }
                    try {
                      return await plannerModule.replan(failed, [failed.id], reason, failedTransition);
                    } catch {
                      return null;
                    }
                  },
                  verifyAnchor: async (verifierNames, anchorCtx) => {
                    if (!verifierModule) return { valid: true };
                    return verifierModule.verify(verifierNames, anchorCtx);
                  },
                  onStatusChange: (anchorId, status, verificationResult) => {
                    this.emitEFSMGraph({
                      kind: verificationResult ? 'verification' : 'anchor_status',
                      anchorId,
                      anchorStatus: status,
                      verificationResult,
                      activeAnchorId: anchorId,
                    });
                  },
                  // Part I Task 8：状态快照配置
                  enableStateSnapshot: this.config.enableStateSnapshot,
                  stateStack: this.stateStack,
                  popStateFn: (repo: EntityRepository) => this.popState(repo),
                });
                lastOutput = driveResult.lastOutput;
                goalReached = driveResult.goalReached;
              } else {
                // replan 返回空：回退到原始 output（降级处理）
                verificationPassed = true;
                if (output) repository.add(output);
              }
            } catch {
              // replan 失败：回退到原始 output（降级处理）
              verificationPassed = true;
              if (output) repository.add(output);
            }
          } else {
            showConcept(15, 'done', [
              `单锚点 "${startAnchor.id}" 状态验证通过`,
              `验证器: ${verifiers.join(', ')}`,
            ], '状态验证');
            // 发射锚点状态：done + 验证结果
            this.emitEFSMGraph({ kind: 'verification', anchorId: startAnchor.id, anchorStatus: 'done', verificationResult: verifyResult, activeAnchorId: startAnchor.id });
          }
        }
      }

      // 验证通过或 replan 失败时：正常创建快照 + 评估 goal
      if (verificationPassed) {
        // 快照：内存压栈 + SnapshotModule 持久化（理念 2、6）
        const snapshot: Snapshot = {
          id: `snapshot_${randomUUID().slice(0, 8)}`,
          anchorId: startAnchor.id,
          sessionId,
          entities: repository.getAll(),
          result: 'success',
          createdAt: Date.now(),
        };
        snapshots.push(snapshot);
        if (snapshotModule) {
          await snapshotModule.capture(startAnchor.id, repository.getAll()).catch(() => {});
        }
        // Part I Task 7：状态栈维护（单锚点路径）
        if (this.config.enableStateSnapshot) {
          this.pushState(repository);
        }
        lastOutput = output;
        goalReached = await Promise.resolve(efsm.goal.evaluate(repository.getAll()));
      }
    } else {
      // EFSM 驱动（理念 1：状态锚点流转；理念 14：transition.action 承载执行；理念 2/6：快照由 onAnchorExecuted 维护）
      // - createContext: driveEFSM 进入每个锚点时调用，构造该锚点的空 AnchorContext（仅状态检查点）
      // - onAnchorExecuted: incoming action 成功返回后调用，负责快照压栈 + SnapshotModule 持久化
      // - onFailureReplan: createContext 或 transition.action 抛错时由 driveEFSM 内部回退后调用，
      //   负责同步内存栈 + SnapshotModule 并产出备用子 EFSM（理念 6）
      // 实际执行由 Task 8 注入到每个 transition 的 action 完成（createTransitionActionFactory）

      // 6 步流程步骤 5：系统从端点开始执行已确认可行的任务
      showStep(5, 'start', [
        'driveEFSM 按 transitions + guard 驱动锚点流转',
        '每进入一个锚点执行 4 步 inner loop: capture-input→build-and-call→execute-tools→emit-and-stance',
        '失败时回退到上一快照，触发备用路径',
      ]);
      showConcept(5, 'start', [
        '所有任务都走同一个 EFSM 状态机框架',
        '工具调用和自然语言对话统一通过 anchorInnerLoop 4 步流程（capture-input → build-and-call → execute-tools → emit-and-stance）',
        '没有传统的预设模板 / TaskManager',
      ]);
      showConcept(14, 'start', [
        '锚点本身只描述状态（inputEntities），操作由 transition 承载（inputEntity/outputEntity 在 transition 上）',
        '所有任务操作都在 transition.action 中执行',
        'createTransitionActionFactory 注入真实 inner loop action',
      ]);

      const driveResult = await driveEFSM({
        efsm,
        repository,
        snapshots,
        createContext: async (anchor: Anchor, transition?: Transition): Promise<AnchorContext> => {
          // 理念 10：每个锚点维护各自的用户实体与系统立场实体；
          // 这里显式传入 runAnchorChain 解析出的全局实体，由锚点上下文按需持有
          const actx = new AnchorContextImpl(
            anchor,
            repository,
            sessionId,
            this.abortController?.signal,
            {
              userEntity: userEntityEntity,
              systemStanceEntity: systemStance,
              previousUserEntity: this.lastSystemState?.user,
            },
            transition,
          );
          // 理念 1：起始锚点注入上一轮 final_output（跨任务状态衔接）
          // 系统对于一次任务的结果情景状态锚点，是下一个任务的开始的情景状态锚点
          // 理念 14：context 为目标锚点创建，注入条件改为 transition.from === start
          // Part II Task 14：优先从 lastSystemState 注入（user + stance + final_output）
          if (this.lastSystemState && transition?.from === efsm.start) {
            // 注入 final_output 作为 input（如有）
            const finalOutput = this.lastSystemState.entities.find((e) => e.type === 'final_output');
            if (finalOutput) actx.inputs.push(finalOutput);
            // 同步 user/stance 实体到上下文（与上一轮一致）
            if (this.lastSystemState.user?.id) {
              actx.userEntity = this.lastSystemState.user;
            }
            if (this.lastSystemState.stance?.id) {
              actx.systemStanceEntity = this.lastSystemState.stance;
            }
          }
          // v1.4 Part III：lastFinalOutput 兼容回退已移除，统一走 lastSystemState
          return actx;
        },
        onAnchorExecuted: async (anchorId, entities) => {
          // 成功路径：创建 Snapshot、push 到内存栈、调用 snapshotModule.capture
          const snapshot: Snapshot = {
            id: `snapshot_${randomUUID().slice(0, 8)}`,
            anchorId,
            sessionId,
            entities,
            result: 'success',
            createdAt: Date.now(),
          };
          snapshots.push(snapshot);
          if (snapshotModule) {
            await snapshotModule.capture(anchorId, entities).catch(() => {});
          }
          // Part I Task 7：状态栈维护（enableStateSnapshot=true 时）
          // 完整捕获 entities + workspace + stance + user，失败时完整回退
          if (this.config.enableStateSnapshot) {
            this.pushState(repository);
          }
          // 发射实体更新事件（Dashboard 可视化）
          for (const e of entities) {
            this.emitEntityUpdate(e);
          }
        },
        onFailureReplan: async (failed, failureReason, failedTransition) => {
          // 失败路径：driveEFSM 内部已完成 repository.restore(prev.entities)；
          // runAnchorChain 同步内存栈（截断到 prev）和 SnapshotModule，然后调用 plannerModule.replan
          const previous = snapshots[snapshots.length - 1];
          if (previous) {
            if (snapshotModule) {
              await snapshotModule.restore(previous.id).catch(() => {});
            }
            const idx = snapshots.findIndex((s) => s.id === previous.id);
            if (idx >= 0) snapshots.length = idx + 1;
          }
          // 理念 6：失败回退后生成备用子路径，splice 进 EFSM 继续
          // 将 failureReason 传递给 replan，使 LLM 规划时能感知失败原因并尝试不同方法
          // 理念 14：传递 failedTransition 使 replanner 能获取 outputEntity 需求
          try {
            const altSub = await plannerModule.replan(failed, [failed.id], failureReason, failedTransition);
            if (altSub) {
              // 关键修复：备用子 EFSM 的 transitions 仍使用占位 action，
              // 必须重新注入真实的 inner loop action，否则 driveEFSM splice 后
              // 进入备用锚点不会执行任何 LLM 调用，无法产出 output 导致 guard 失败
              for (const t of altSub.transitions) {
                t.action = makeAction(t);
              }
            }
            return altSub;
          } catch {
            return null;
          }
        },
        // 规格 execution-record-review：优先使用 ExecutionReviewer 结构化审查；
        // 旧 VerifierModule 保留为兼容层。当 ExecutionReviewer 不可用时回退到旧 VerifierModule。
        verifyAnchor: async (verifierNames, anchorCtx) => {
          const reviewer = this.getModule<ExecutionReviewerModule>('execution-reviewer');
          const recorder = this.getModule<PathExecutionRecorderModule>('path-execution-recorder');
          // 优先调用 ExecutionReviewer
          if (reviewer && recorder) {
            const lastRecord = recorder.getLastRecord();
            if (lastRecord) {
              const { deriveAnchorRequirement } = await import('./anchor/execution-types.js');
              const requirement = deriveAnchorRequirement(anchorCtx.anchor);
              const report = await reviewer.review(lastRecord, requirement);
              // 根据 suggestedAction + overall 决策（兼容 driveEFSM 期望的 { valid, reason } 格式）
              if (report.overall === 'fail') {
                return {
                  valid: false,
                  reason: `${report.summary} (suggestedAction=${report.suggestedAction})`,
                };
              }
              return { valid: true };
            }
          }
          // 回退到旧 VerifierModule
          const verifierModule = this.getModule<VerifierModule>('verifier');
          if (!verifierModule) {
            return { valid: true }; // 无验证模块时跳过
          }
          return verifierModule.verify(verifierNames, anchorCtx);
        },
        onStatusChange: (anchorId, status, verificationResult) => {
          this.emitEFSMGraph({
            kind: verificationResult ? 'verification' : 'anchor_status',
            anchorId,
            anchorStatus: status,
            verificationResult,
            activeAnchorId: anchorId,
          });
        },
        // Part I Task 8：状态快照配置
        enableStateSnapshot: this.config.enableStateSnapshot,
        stateStack: this.stateStack,
        popStateFn: (repo: EntityRepository) => this.popState(repo),
      });
      lastOutput = driveResult.lastOutput;
      goalReached = driveResult.goalReached;
    }

    if (!goalReached) {
      // goal 未达成但无异常：P6 将在此触发 replan；P3 沿用 fallback 继续产出
    }

    // 【Part II Task 19】emit-and-stance 步骤内部已通过 StanceModule 完成 draft_output → final_output
    // 因此 lastOutput 现在已经是 final_output 类型，不再重复调用 stance 转换
    const finalOutput = lastOutput;
    if (!finalOutput) {
      // 极端情况：driveEFSM 返回 lastOutput 为空（不应发生，但作为安全兜底）
      throw new Error('No output produced by EFSM');
    }

    // 任务级增量同步：把任务过程中产出/修改的工作目录文件回写为实体（理念 2）
    if (workspaceSync) {
      await workspaceSync.incrementalSync().catch(() => {});
    }

    // 理念 1：记录本轮 final_output 作为下一任务起点（Part II Task 14：lastSystemState 已包含）
    this.lastFinalOutput = finalOutput;

    // Part II Task 14：捕获并持久化 lastSystemState（完整系统状态：entities + workspace + stance + user）
    if (repository.captureState) {
      try {
        const systemState = repository.captureState();
        this.setLastSystemState(systemState);
        await this.persistSystemState(systemState);
      } catch {
        // 状态持久化失败不影响主流程
      }
    }

    // 理念 11：实体管理器清理低价值实体（长期任务中累积的无用实体）
    // 在 lastSystemState 持久化之后执行，确保受保护的实体不会被清理
    {
      const entityManager = this.registry.get<EntityManagerModule>('entity-manager');
      if (entityManager && startEntities.length > 0 && goalEntities.length > 0) {
        try {
          const startTypes = new Set(startEntities.map((e) => e.type));
          const goalTypes = new Set(goalEntities.map((e) => e.type));
          // lastSystemState 中的实体 ID 受保护，不会被清理
          const protectedIds = this.lastSystemState
            ? new Set(this.lastSystemState.entities.map((e) => e.id))
            : undefined;
          const evictedCount = await entityManager.evictIrrelevant(
            { startTypes, goalTypes, taskDescription: userMessage },
            repository,
            protectedIds,
          );
          if (evictedCount > 0) {
            showConcept(11, 'done', [
              `实体管理器归档 ${evictedCount} 个低价值实体`,
              '→ 非破坏性归档到 _archive/ 目录',
            ]);
          }
        } catch {
          // 实体清理失败不影响主流程
        }
      }
    }

    // 完成度展示
    showConcept(1, 'done', [
      `本轮 final_output: ${finalOutput.type} (id=${finalOutput.id})`,
      '→ 将作为下一任务的起始锚点输入（跨任务衔接）',
    ]);
    showStep(5, 'done', [
      `✓ EFSM 流转完成: ${efsm.anchors.length} 个锚点全部到达`,
      `✓ goal 达成: ${goalReached}`,
      `✓ stance 转换已由 emit-and-stance 步骤完成（4 步重构）`,
    ]);
    showStep(6, 'done', [
      '✓ LlmModule / ContextBuilderModule / AnchorContextImpl 等通用模块协同工作',
      '✓ 整个工作流由 WorkflowEngine 主体编排',
    ]);

    // 规格 execution-record-review：recorder 落盘到 .sharon/executions/
    if (recorder && this.config.workspaceDir) {
      try {
        await recorder.flushToDisk(this.config.workspaceDir);
      } catch {
        // 落盘失败不影响主流程
      }
    }

    return {
      finalOutput,
      hasToolCalls: lastWfCtx?.hasToolCalls ?? false,
      lastFinishReason: lastWfCtx?.lastFinishReason || 'stop',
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
