/**
 * 类型统一导出模块
 * 集中导出所有类型定义，方便其他模块导入
 */

// 导出 API 相关类型（与 llama.cpp 服务器交互）
export * from './api.js';

// 导出记忆系统相关类型
export * from './memory.js';

// 导出对话压缩系统相关类型
export * from './compaction.js';

// 导出 Agent 内部类型（系统核心逻辑），排除与 api.js 冲突的类型
export type {
  AgentTool,
  ParameterSchema as AgentParameterSchema,
  ToolResult,
  ToolRegistry,
  ToolExecutionContext,
  ValidationResult,
  ToolExecutionOptions,
  SessionConfig,
  SessionMessage,
  ToolCallInfo,
  Session,
  TaskItem,
  TaskItemStatus,
  TaskItemPriority,
  AgentConfig,
  AgentEventType,
  AgentEvent,
  AgentEventHandler,
  FlowStepEventData,
  StreamDeltaEventData,
  StreamEndEventData,
  EFSMGraphEventData
} from './agent.js';
