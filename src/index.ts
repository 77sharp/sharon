/**
 * Sharon 公共 API 导出模块
 * 统一导出项目的所有公共接口，作为库的入口点
 * 
 * 使用方式：
 * ```typescript
 * // 导入整个库
 * import { Agent, ModuleRegistry, WorkflowEngine } from 'sharon';
 * 
 * // 或按需导入
 * import { Agent } from 'sharon';
 * import type { AgentConfig, Message } from 'sharon';
 * ```
 * 
 * 导出的模块分类：
 * - 核心类：Agent, ApiClient, ToolManager, SessionManager, SessionStore, TUI
 * - 模块系统：ModuleRegistry, IModule, 各模块适配器 (ApiModule, ToolModule 等)
 * - 工作流：WorkflowEngine, Workflow, WorkflowStep, WorkflowContext
 * - 工具集合：builtInTools（内置工具定义）
 * - 类型定义：所有 API 和 Agent 相关的类型接口
 */

// ====== 核心类导出 ======

/** API 客户端 - 与 llama.cpp 服务器通信 */
export { ApiClient } from './core/api-client.js';

/** 工具管理器 - 管理工具的注册、查找和执行 */
export { ToolManager } from './core/tool-manager.js';

/** 会话管理器 & 会话存储 - 管理对话会话 */
export { SessionManager, SessionStore } from './core/session-manager.js';

/** 记忆管理器 - 管理长期和短期记忆 */
export { MemoryManager, getDefaultMemoryDir } from './core/memory-manager.js';

/** 记忆工具工厂 - 创建记忆系统内置工具 */
export { createMemoryTools } from './core/memory-tools.js';

/** 提示词构建器 - 模块化系统提示词构建 */
export { PromptBuilder, buildSystemPrompt } from './core/prompt-builder.js';

/** 对话压缩管理器 - 长对话上下文压缩 */
export { CompactionManager } from './core/compaction.js';

/** AI Agent 核心 - 整合所有功能的主类（现为 WorkflowEngine 的薄门面） */
export { Agent } from './core/agent.js';

/** 顶层工作流引擎 - 从启动起统筹整个工作流的编排者 */
export { WorkflowEngine } from './core/workflow-engine.js';

/** 通用能力模块 */
export { LlmModule } from './core/modules/llm-module.js';
export type { LlmRequest, LlmChunk } from './core/modules/llm-module.js';
export { EntityModule } from './core/modules/entity-module.js';
export { EntityManagerModule } from './core/modules/entity-manager-module.js';
export type { EntitySearchResult, EntityManagerTaskContext } from './core/modules/entity-manager-module.js';
export { ContextBuilderModule, entityToMessage } from './core/modules/context-builder-module.js';

/** 终端用户界面 - 命令行交互界面 */
export { SharonTUI } from './ui/tui.js';

// ====== 模块系统导出 ======

/** 模块注册中心 - 管理所有功能模块的生命周期 */
export { ModuleRegistry } from './core/module-registry.js';

/** 模块接口 - 所有功能模块必须实现此接口 */
export type { IModule, ModuleContext } from './core/module-registry.js';

/** 模块适配器 - 封装现有子系统为模块 */
export {
  ApiModule,
  ToolModule,
  SessionModule,
  MemoryModule,
  CompactionModule,
  SkillModule,
  PromptModule
} from './core/module-registry.js';

// ====== 工作流导出 ======

/** 步骤执行器 - 推进单个工作流（如 anchorInnerLoop）的步骤循环器 */
export { StepExecutor } from '../workflow/index.js';

/** 工作流类型定义 */
export type {
  Workflow,
  WorkflowStep,
  WorkflowContext,
  StepResult,
  WorkflowEngineConfig
} from '../workflow/types.js';

/** 单锚点内部对话循环工作流 */
export { anchorInnerLoop } from '../workflow/workflows/anchor-inner-loop.js';

// ====== 工具导出 ======

/** 内置工具集合 - 包含 Shell、时间、文件等常用工具 */
export { builtInTools } from './core/builtin-tools.js';

// ====== 类型定义导出 ======

/** 所有类型接口（API 和 Agent 相关） */
export * from './types/index.js';
