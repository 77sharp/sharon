/**
 * 模块注册中心模块
 * 实现模块化架构的核心基础设施，管理所有功能模块的生命周期和依赖关系
 *
 * 设计理念：
 * - 每个子系统封装为独立的 Module，实现 IModule 接口
 * - ModuleRegistry 统一管理模块的注册、初始化和销毁
 * - 通过 ModuleContext 实现模块间的松耦合协作
 * - 支持按依赖顺序初始化、逆序销毁
 *
 * 模块列表：
 * - ApiModule: API 客户端（api）
 * - ToolModule: 工具管理器（tools）
 * - SessionModule: 会话管理器（session）
 * - MemoryModule: 记忆系统（memory）
 * - PlanningModule: 任务规划（planning）
 * - CompactionModule: 对话压缩（compaction）
 * - SkillModule: 技能管理（skill）
 * - PromptModule: 提示词构建（prompt）
 *
 * @module core/module-registry
 */

import { ApiClient } from './api-client.js';
import { ToolManager } from './tool-manager.js';
import { builtInTools } from './builtin-tools.js';
import { webTools } from './web-tools.js';
import { SessionManager } from './session-manager.js';
import { MemoryManager } from './memory-manager.js';
import { createMemoryTools } from './memory-tools.js';
import { TaskManager, createPlanningTools } from './planning-tools.js';
import { CompactionManager } from './compaction.js';
import { getSkillManager, SkillManager } from './skill-manager.js';
import { registerBundledSkills } from './bundled-skills.js';
import { PromptBuilder, buildSystemPrompt } from './prompt-builder.js';
import type { AgentTool, SessionConfig } from '../types/agent.js';
import type { MemoryConfig } from '../types/memory.js';
import type { CompactionConfig } from '../types/compaction.js';

// ============================================================================
// 核心接口定义
// ============================================================================

/**
 * 模块接口 - 所有功能模块必须实现此接口
 *
 * 提供统一的生命周期管理契约：
 * - name: 模块唯一标识符，用于注册和查找
 * - initialize: 可选的初始化钩子，在模块注册后由 Registry 调用
 * - destroy: 可选的销毁钩子，用于释放资源
 *
 * @example
 * ```typescript
 * class MyModule implements IModule {
 *   readonly name = 'my-module';
 *
 *   async initialize(ctx: ModuleContext): Promise<void> {
 *     const api = ctx.getModule<ApiModule>('api');
 *     // 使用其他模块...
 *   }
 *
 *   async destroy(): Promise<void> {
 *     // 清理资源...
 *   }
 * }
 * ```
 */
export interface IModule {
  /** 模块唯一名称 */
  readonly name: string;

  /**
   * 初始化模块
   * 在此方法中可以访问其他已注册模块、读取配置、执行初始化逻辑
   * @param ctx - 模块上下文，提供对其他模块的访问能力
   */
  initialize?(ctx: ModuleContext): Promise<void>;

  /**
   * 销毁模块，释放资源
   * 在 Registry.destroyAll() 时按逆序调用
   */
  destroy?(): Promise<void>;
}

/**
 * 模块上下文 - 提供模块间相互访问的能力
 *
 * 通过 ModuleRegistry 创建并注入到每个模块的 initialize 方法中。
 * 模块通过此上下文实现松耦合的跨模块协作。
 *
 * 功能：
 * - getModule: 按名称获取其他已注册模块实例
 * - hasModule: 检查某模块是否已注册
 * - config: 共享配置数据，从 Registry 构造时传入
 */
export interface ModuleContext {
  /** 获取已注册的模块，支持泛型类型约束 */
  getModule<T extends IModule>(name: string): T | undefined;

  /** 检查模块是否已注册 */
  hasModule(name: string): boolean;

  /** 共享配置数据，各模块可从中读取自己的配置项 */
  config: Record<string, unknown>;
}

// ============================================================================
// 模块注册中心
// ============================================================================

/**
 * 模块注册中心 - 管理所有功能模块的生命周期
 *
 * 核心职责：
 * - 注册/注销模块实例
 * - 按依赖顺序初始化所有模块
 * - 按逆序销毁所有模块（后初始化的先销毁）
 * - 提供模块间访问的上下文（ModuleContext）
 *
 * 初始化顺序保证：
 * - 按 register 调用顺序依次调用 initialize
 * - 每个模块初始化时可安全访问之前已初始化的模块
 * - 已初始化的模块集合通过 initialized Set 追踪
 *
 * 销毁顺序：
 * - 与初始化顺序相反（LIFO），确保依赖者先于被依赖者销毁
 *
 * @example
 * ```typescript
 * const registry = new ModuleRegistry({
 *   apiUrl: 'http://localhost:7333',
 *   memoryEnabled: true,
 *   planningEnabled: true,
 * });
 *
 * registry.register(new ApiModule());
 * registry.register(new ToolModule());
 * registry.register(new MemoryModule());
 *
 * await registry.initializeAll();
 *
 * // 使用模块...
 * const tools = registry.get<ToolModule>('tools');
 *
 * // 关闭时清理
 * await registry.destroyAll();
 * ```
 */
export class ModuleRegistry {
  /** 已注册模块映射表 */
  private modules: Map<string, IModule> = new Map();

  /** 模块上下文，注入到每个模块的 initialize 中 */
  private context: ModuleContext;

  /** 已完成初始化的模块名称集合 */
  private initialized: Set<string> = new Set();

  /** 注册顺序记录，用于逆序销毁 */
  private registrationOrder: string[] = [];

  /**
   * 创建模块注册中心实例
   * @param config - 可选的全局配置数据，将通过 ModuleContext.config 暴露给所有模块
   */
  constructor(config?: Record<string, unknown>) {
    this.context = {
      getModule: <T extends IModule>(name: string): T | undefined => {
        return this.modules.get(name) as T | undefined;
      },
      hasModule: (name: string): boolean => {
        return this.modules.has(name);
      },
      config: config ?? {}
    };
  }

  /**
   * 注册模块
   * 将模块添加到注册表，等待后续 initializeAll 时统一初始化
   * @param module - 要注册的模块实例，必须实现了 IModule 接口
   * @throws 当同名模块已存在时抛出错误
   *
   * @example
   * ```typescript
   * registry.register(new ApiModule());
   * registry.register(new ToolModule());
   * ```
   */
  register(module: IModule): void {
    if (this.modules.has(module.name)) {
      throw new Error(`Module "${module.name}" is already registered`);
    }
    this.modules.set(module.name, module);
    this.registrationOrder.push(module.name);
  }

  /**
   * 注销模块
   * 从注册表中移除指定模块。如果模块已初始化且具有 destroy 方法，
   * 则先调用 destroy 进行清理。
   * @param name - 要注销的模块名称
   * @returns 是否成功注销（false 表示模块不存在）
   */
  unregister(name: string): boolean {
    if (!this.modules.has(name)) {
      return false;
    }

    const module = this.modules.get(name)!;
    if (this.initialized.has(name) && module.destroy) {
      module.destroy();
    }

    this.modules.delete(name);
    this.initialized.delete(name);
    this.registrationOrder = this.registrationOrder.filter(n => n !== name);

    return true;
  }

  /**
   * 按名称获取模块
   * @param name - 模块名称
   * @returns 模块实例，如果不存在则返回 undefined
   */
  get<T extends IModule>(name: string): T | undefined {
    return this.modules.get(name) as T | undefined;
  }

  /**
   * 获取所有已注册模块
   * @returns 按注册顺序排列的模块数组
   */
  getAll(): IModule[] {
    return this.registrationOrder
      .filter(name => this.modules.has(name))
      .map(name => this.modules.get(name)!);
  }

  /**
   * 检查模块是否存在
   * @param name - 模块名称
   * @returns 是否已注册
   */
  has(name: string): boolean {
    return this.modules.has(name);
  }

  /**
   * 初始化所有已注册模块（按注册顺序）
   *
   * 对每个模块：
   * 1. 检查是否已初始化（跳过已初始化的）
   * 2. 如果有 initialize 方法，传入 ModuleContext 调用
   * 3. 将模块标记为已初始化
   * 4. 记录初始化失败但继续处理后续模块
   *
   * 初始化顺序的重要性：
   * - 基础设施模块（如 api）应先注册
   * - 业务模块（如 memory, planning）后注册
   * - 后注册的模块可在 initialize 中访问先注册的模块
   */
  async initializeAll(): Promise<void> {
    for (const name of this.registrationOrder) {
      if (this.initialized.has(name)) continue;

      const module = this.modules.get(name);
      if (!module) continue;

      try {
        if (module.initialize) {
          await module.initialize(this.context);
        }
        this.initialized.add(name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[ModuleRegistry] Failed to initialize module "${name}": ${message}`);
      }
    }
  }

  /**
   * 销毁所有模块（与初始化相反的顺序）
   *
   * 采用 LIFO（后进先出）策略：
   * - 最后初始化的模块最先被销毁
   * - 确保依赖者在被依赖者之前释放资源
   * - 每个模块的 destroy 方法是可选的
   */
  async destroyAll(): Promise<void> {
    const reversedOrder = [...this.initialized].reverse();

    for (const name of reversedOrder) {
      const module = this.modules.get(name);
      if (!module) continue;

      try {
        if (module.destroy) {
          await module.destroy();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[ModuleRegistry] Failed to destroy module "${name}": ${message}`);
      }
    }

    this.initialized.clear();
  }

  /**
   * 获取模块上下文
   * 用于在外部需要模块间访问能力的场景
   * @returns 当前注册中心关联的 ModuleContext 实例
   */
  getContext(): ModuleContext {
    return this.context;
  }

  /**
   * 获取已初始化的模块名称集合
   * @returns 已完成初始化的模块名称数组
   */
  getInitializedModules(): string[] {
    return [...this.initialized];
  }
}

// ============================================================================
// 适配器类 - 封装现有子系统为实现 IModule 接口的模块
// ============================================================================

/**
 * API 模块适配器
 * 封装 ApiClient，提供 API 通信能力
 *
 * 配置项：
 * - apiUrl: API 服务器地址（默认 'http://localhost:7333'）
 *
 * @example
 * ```typescript
 * const apiModule = new ApiModule();
 * registry.register(apiModule);
 * await registry.initializeAll();
 *
 * const client = apiModule.getClient();
 * const status = await client.getStatus();
 * ```
 */
export class ApiModule implements IModule {
  /** 模块标识 */
  readonly name = 'api';

  /** API 客户端实例 */
  private client: ApiClient | null = null;

  /** 初始化：根据配置创建 ApiClient 实例 */
  async initialize(ctx: ModuleContext): Promise<void> {
    const apiUrl = ctx.config.apiUrl as string || 'http://localhost:7333';
    this.client = new ApiClient(apiUrl);
  }

  /** 获取 API 客户端实例 */
  getClient(): ApiClient {
    if (!this.client) {
      throw new Error('ApiModule not initialized. Call initialize() first.');
    }
    return this.client;
  }

  /** 更新 API 配置 */
  updateConfig(config: { baseUrl: string }): void {
    this.client = new ApiClient(config.baseUrl);
  }
}

/**
 * 工具模块适配器
 * 封装 ToolManager + 内置工具 + Web 工具，提供统一的工具管理能力
 *
 * 配置项：
 * - registerBuiltInTools: 是否注册内置工具（默认 true）
 * - registerWebTools: 是否注册 Web 工具（默认 true）
 *
 * 模块间协作：
 * - MemoryModule 和 PlanningModule 在初始化时会获取此模块来注册各自的工具
 *
 * @example
 * ```typescript
 * const toolModule = new ToolModule();
 * registry.register(toolModule);
 * await registry.initializeAll();
 *
 * const manager = toolModule.getManager();
 * const result = await manager.execute('read_file', { path: '/tmp/test.txt' });
 * ```
 */
export class ToolModule implements IModule {
  /** 模块标识 */
  readonly name = 'tools';

  /** 工具管理器实例 */
  private manager: ToolManager | null = null;

  /** 初始化：创建 ToolManager 并注册内置工具和 Web 工具 */
  async initialize(ctx: ModuleContext): Promise<void> {
    this.manager = new ToolManager();

    const registerBuiltIn = ctx.config.registerBuiltInTools !== false;
    const registerWeb = ctx.config.registerWebTools !== false;

    if (registerBuiltIn) {
      for (const tool of Object.values(builtInTools)) {
        this.manager.register(tool as AgentTool);
      }
    }

    if (registerWeb) {
      for (const tool of Object.values(webTools)) {
        this.manager.register(tool as AgentTool);
      }
    }
  }

  /** 获取工具管理器实例 */
  getManager(): ToolManager {
    if (!this.manager) {
      throw new Error('ToolModule not initialized. Call initialize() first.');
    }
    return this.manager;
  }
}

/**
 * 会话模块适配器
 * 封装 SessionManager，提供对话会话管理能力
 *
 * 配置项：
 * - model: 默认模型名称
 * - systemPrompt: 系统提示词
 * - maxTokens: 最大 token 数
 * - temperature: 温度参数
 *
 * @example
 * ```typescript
 * const sessionModule = new SessionModule();
 * registry.register(sessionModule);
 * await registry.initializeAll();
 *
 * const session = sessionModule.getManager();
 * session.addMessage(createUserMessage('你好'));
 * ```
 */
export class SessionModule implements IModule {
  /** 模块标识 */
  readonly name = 'session';

  /** 会话管理器实例 */
  private manager: SessionManager | null = null;

  /** 初始化：根据配置创建 SessionManager */
  async initialize(ctx: ModuleContext): Promise<void> {
    const config: Partial<SessionConfig> = {
      model: ctx.config.model as string,
      systemPrompt: ctx.config.systemPrompt as string,
      maxTokens: ctx.config.maxTokens as number,
      temperature: ctx.config.temperature as number,
    };
    this.manager = new SessionManager(config);
  }

  /** 获取会话管理器实例 */
  getManager(): SessionManager {
    if (!this.manager) {
      throw new Error('SessionModule not initialized. Call initialize() first.');
    }
    return this.manager;
  }
}

/**
 * 记忆模块适配器
 * 封装 MemoryManager + 记忆工具，提供长期/短期记忆管理能力
 *
 * 配置项：
 * - memoryEnabled: 是否启用记忆功能（默认 false）
 * - memoryDir: 记忆存储目录
 * - 其他 MemoryConfig 字段
 *
 * 模块间协作：
 * - 在 initialize 中通过 ctx.getModule<ToolModule>('tools') 获取工具模块
 * - 将记忆工具（memory_save, memory_search, memory_read, memory_list）注册到 ToolManager
 *
 * @example
 * ```typescript
 * const memoryModule = new MemoryModule();
 * registry.register(memoryModule);  // 必须在 ToolModule 之后注册
 * await registry.initializeAll();
 *
 * const manager = memoryModule.getManager();
 * await manager.saveMemory({ type: 'user', content: '偏好 TypeScript', scope: 'long-term' });
 * ```
 */
export class MemoryModule implements IModule {
  /** 模块标识 */
  readonly name = 'memory';

  /** 记忆管理器实例 */
  private manager: MemoryManager | null = null;

  /** 初始化：创建 MemoryManager 并可选地注册记忆工具到 ToolModule */
  async initialize(ctx: ModuleContext): Promise<void> {
    const memoryEnabled = ctx.config.memoryEnabled === true;
    const memoryDir = ctx.config.memoryDir as string | undefined;

    const config: Partial<MemoryConfig> = {};
    if (memoryDir) {
      config.memoryDir = memoryDir;
    }

    this.manager = new MemoryManager(config);

    if (memoryEnabled) {
      const toolModule = ctx.getModule<ToolModule>('tools');
      if (toolModule) {
        const toolManager = toolModule.getManager();
        const memoryTools = createMemoryTools(this.manager);
        for (const tool of Object.values(memoryTools)) {
          try {
            toolManager.register(tool as AgentTool);
          } catch {
            // 忽略重复注册错误
          }
        }
      }
    }

    await this.manager.ensureDirExists();
  }

  /** 获取记忆管理器实例 */
  getManager(): MemoryManager {
    if (!this.manager) {
      throw new Error('MemoryModule not initialized. Call initialize() first.');
    }
    return this.manager;
  }
}

/**
 * 规划模块适配器
 * 封装 TaskManager + 规划工具，提供任务规划和追踪能力
 *
 * 配置项：
 * - planningEnabled: 是否启用规划功能（默认 false）
 *
 * 模块间协作：
 * - 在 initialize 中通过 ctx.getModule<ToolModule>('tools') 获取工具模块
 * - 将规划工具（task_create, task_update, task_list, task_remove）注册到 ToolManager
 *
 * @example
 * ```typescript
 * const planningModule = new PlanningModule();
 * registry.register(planningModule);  // 必须在 ToolModule 之后注册
 * await registry.initializeAll();
 *
 * const manager = planningModule.getManager();
 * const task = manager.create('实现用户登录功能', 'high');
 * ```
 */
export class PlanningModule implements IModule {
  /** 模块标识 */
  readonly name = 'planning';

  /** 任务管理器实例 */
  private manager: TaskManager | null = null;

  /** 初始化：创建 TaskManager 并可选地注册规划工具到 ToolModule */
  async initialize(ctx: ModuleContext): Promise<void> {
    const planningEnabled = ctx.config.planningEnabled === true;

    this.manager = new TaskManager();

    if (planningEnabled) {
      const toolModule = ctx.getModule<ToolModule>('tools');
      if (toolModule) {
        const toolManager = toolModule.getManager();
        const planningTools = createPlanningTools();
        for (const tool of Object.values(planningTools)) {
          try {
            toolManager.register(tool as AgentTool);
          } catch {
            // 忽略重复注册错误
          }
        }
      }
    }
  }

  /** 获取任务管理器实例 */
  getManager(): TaskManager {
    if (!this.manager) {
      throw new Error('PlanningModule not initialized. Call initialize() first.');
    }
    return this.manager;
  }
}

/**
 * 压缩模块适配器
 * 封装 CompactionManager，提供对话压缩能力
 *
 * 配置项：
 * - contextWindowSize: 上下文窗口大小（token 数）
 * - compactionEnabled: 是否启用压缩（默认 false）
 * - autoCompactBufferTokens: 自动压缩缓冲区
 * - 其他 CompactionConfig 字段
 *
 * @example
 * ```typescript
 * const compactionModule = new CompactionModule();
 * registry.register(compactionModule);
 * await registry.initializeAll();
 *
 * const manager = compactionModule.getManager();
 * const shouldCompact = manager.shouldAutoCompact(messages);
 * ```
 */
export class CompactionModule implements IModule {
  /** 模块标识 */
  readonly name = 'compaction';

  /** 压缩管理器实例 */
  private manager: CompactionManager | null = null;

  /** 初始化：根据配置创建 CompactionManager */
  async initialize(ctx: ModuleContext): Promise<void> {
    const config: Partial<CompactionConfig> = {};

    if (ctx.config.contextWindowSize !== undefined) {
      config.contextWindowSize = ctx.config.contextWindowSize as number;
    }
    if (ctx.config.compactionEnabled !== undefined) {
      config.enabled = ctx.config.compactionEnabled as boolean;
    }
    if (ctx.config.autoCompactBufferTokens !== undefined) {
      config.autoCompactBufferTokens = ctx.config.autoCompactBufferTokens as number;
    }

    this.manager = new CompactionManager(config);
  }

  /** 获取压缩管理器实例 */
  getManager(): CompactionManager {
    if (!this.manager) {
      throw new Error('CompactionModule not initialized. Call initialize() first.');
    }
    return this.manager;
  }
}

/**
 * 技能模块适配器
 * 封装 SkillManager，提供技能注册和执行能力
 *
 * 配置项：
 * - registerBundledSkills: 是否注册内置技能（默认 true）
 *
 * 注意事项：
 * - SkillManager 使用单例模式（getSkillManager）
 * - 内置技能包括：code-review, git-commit, explain, debug, test, search, fileops
 *
 * @example
 * ```typescript
 * const skillModule = new SkillModule();
 * registry.register(skillModule);
 * await registry.initializeAll();
 *
 * const manager = skillModule.getManager();
 * const result = await manager.execute('code-review', 'src/index.ts', context);
 * ```
 */
export class SkillModule implements IModule {
  /** 模块标识 */
  readonly name = 'skill';

  /** 技能管理器实例 */
  private manager: SkillManager | null = null;

  /** 初始化：获取 SkillManager 单例并注册内置技能 */
  async initialize(ctx: ModuleContext): Promise<void> {
    this.manager = getSkillManager();

    const registerBundled = ctx.config.registerBundledSkills !== false;
    if (registerBundled) {
      registerBundledSkills();
    }
  }

  /** 获取技能管理器实例 */
  getManager(): SkillManager {
    if (!this.manager) {
      throw new Error('SkillModule not initialized. Call initialize() first.');
    }
    return this.manager;
  }
}

/**
 * 提示词模块适配器
 * 封装 PromptBuilder，提供系统提示词构建能力
 *
 * 特点：
 * - PromptBuilder 是单例模式（getInstance），无需复杂初始化
 * - 提供 buildSystemPrompt 便捷方法，整合所有 Section 构建
 * - 支持 tools, model, workspaceDir, language, memoryDir 等构建选项
 *
 * @example
 * ```typescript
 * const promptModule = new PromptModule();
 * registry.register(promptModule);
 * await registry.initializeAll();
 *
 * const systemPrompt = await promptModule.buildSystemPrompt({
 *   tools: toolModule.getManager().getAll(),
 *   model: 'Qwen3.5-9B-Q4_K_M',
 *   language: 'zh',
 *   memoryDir: '~/.sharon/memory',
 * });
 * ```
 */
export class PromptModule implements IModule {
  /** 模块标识 */
  readonly name = 'prompt';

  /**
   * 构建完整系统提示词的便捷方法
   * 整合身份定义、环境信息、工具指引、记忆指引、规划指引等所有 Section
   *
   * @param options - 构建选项
   * @param options.tools - 已注册的工具列表，用于生成工具指引
   * @param options.model - 当前使用的模型名称
   * @param options.workspaceDir - 当前工作目录
   * @param options.language - 回复语言设置（如 'zh', 'en'）
   * @param options.memoryDir - 记忆存储目录
   * @param options.memoryEnabled - 是否启用了记忆功能
   * @param options.planningEnabled - 是否启用了规划功能
   * @returns 构建完成的完整系统提示词字符串
   */
  async buildSystemPrompt(options: {
    basePrompt?: string;
    tools?: AgentTool[];
    model?: string;
    workspaceDir?: string;
    language?: string;
    memoryDir?: string;
    memoryEnabled?: boolean;
    planningEnabled?: boolean;
  }): Promise<string> {
    return buildSystemPrompt(options);
  }

  /**
   * 获取 PromptBuilder 单例实例
   * 用于直接操作 Section（添加/移除/自定义构建）
   * @returns PromptBuilder 全局单例
   */
  getBuilder(): PromptBuilder {
    return PromptBuilder.getInstance();
  }
}
