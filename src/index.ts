/**
 * Sharon 公共 API 导出模块
 * 统一导出项目的所有公共接口，作为库的入口点
 * 
 * 使用方式：
 * ```typescript
 * // 导入整个库
 * import { Agent, TUI, ApiClient } from 'sharon';
 * 
 * // 或按需导入
 * import { Agent } from 'sharon';
 * import type { AgentConfig, Message } from 'sharon';
 * ```
 * 
 * 导出的模块分类：
 * - 核心类：Agent, ApiClient, ToolManager, SessionManager, SessionStore, TUI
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

/** 规划工具工厂 - 创建任务管理工具 */
export { createPlanningTools, TaskManager } from './core/planning-tools.js';

/** 提示词构建器 - 模块化系统提示词构建 */
export { PromptBuilder, buildSystemPrompt } from './core/prompt-builder.js';

/** 对话压缩管理器 - 长对话上下文压缩 */
export { CompactionManager } from './core/compaction.js';

/** AI Agent 核心 - 整合所有功能的主类 */
export { Agent } from './core/agent.js';

/** 终端用户界面 - 命令行交互界面 */
export { SharonTUI } from './ui/tui.js';

// ====== 工具导出 ======

/** 内置工具集合 - 包含 Shell、时间、文件等常用工具 */
export { builtInTools } from './core/builtin-tools.js';

// ====== 类型定义导出 ======

/** 所有类型接口（API 和 Agent 相关） */
export * from './types/index.js';
