/**
 * Agent 核心类型定义模块
 * 定义 Agent 系统内部使用的接口和类型
 */

import type { Tool } from './api.js';
import type { ZodSchema } from 'zod';
import type { DataEntityType } from '../core/anchor/types.js';

/**
 * Agent 工具接口
 * 定义可在 Agent 中注册和执行的工具
 */
export interface AgentTool {
  /** 工具唯一名称，用于标识和调用 */
  name: string;
  
  /** 工具功能描述，帮助 AI 决定何时使用 */
  description: string;
  
  /** 参数定义映射，键为参数名，值为参数 schema */
  parameters: Record<string, ParameterSchema>;
  
  /**
   * Zod 验证 schema，用于参数类型验证
   * 如果提供，将在执行前验证参数
   */
  inputSchema?: ZodSchema;
  
  /**
   * 执行工具的逻辑函数
   * @param args - 从 AI 解析出的参数对象
   * @param context - 工具执行上下文
   * @returns 工具执行结果，包含成功状态和数据
   */
  execute: (args: Record<string, unknown>, context?: ToolExecutionContext) => Promise<ToolResult>;
  
  /**
   * 自定义参数验证（可选）
   * 在 schema 验证之后执行，用于业务逻辑验证
   */
  validateInput?: (args: Record<string, unknown>) => Promise<ValidationResult | null>;

  /**
   * 工具消费的实体类型列表（v1.2 扩展 — 语义级工具能力建模）
   * 用于 RoutePlanner 做精确结构化匹配：tool.consumes ⊇ startTypes
   * spec structured-tool-matching：强类型化为 DataEntityType[]
   * 缺失时 ToolRegistrarModule 强验证会拒绝注册
   */
  consumes?: DataEntityType[];

  /**
   * 工具产出的实体类型列表（v1.2 扩展 — 语义级工具能力建模）
   * 用于 RoutePlanner 做精确结构化匹配：tool.produces ⊇ goalTypes
   * spec structured-tool-matching：强类型化为 DataEntityType[]
   * 缺失时 ToolRegistrarModule 强验证会拒绝注册
   */
  produces?: DataEntityType[];
}

/**
 * 工具执行上下文
 * 提供工具执行时的环境信息
 */
export interface ToolExecutionContext {
  /** 工具调用 ID */
  toolCallId?: string;
  /** 当前会话 ID */
  sessionId?: string;
  /** 是否为重试调用 */
  isRetry?: boolean;
  /** 重试次数 */
  retryCount?: number;
  /** 取消信号 */
  abortSignal?: AbortSignal;
  /** 标准输出流式回调 */
  onStdout?: (data: string) => void;
  /** 标准错误流式回调 */
  onStderr?: (data: string) => void;
}

/**
 * 参数验证结果
 */
export interface ValidationResult {
  /** 验证是否通过 */
  valid: boolean;
  /** 验证失败时的错误信息 */
  message?: string;
  /** 错误代码 */
  errorCode?: string;
}

/**
 * 参数 Schema（扩展版）
 * 在 API 版本基础上增加默认值支持
 */
export interface ParameterSchema {
  /** 参数数据类型 */
  type: string;
  
  /** 参数说明 */
  description?: string;
  
  /** 可选枚举值 */
  enum?: string[];
  
  /** 默认值，当参数未提供时使用 */
  default?: unknown;
  
  /** 是否为必需参数 */
  required?: boolean;
}

/**
 * 工具执行结果
 * 封装工具调用的返回数据或错误信息
 */
export interface ToolResult {
  /** 执行是否成功 */
  success: boolean;
  
  /** 返回的数据，可以是任意类型 */
  data: unknown;
  
  /** 错误信息，仅在失败时提供 */
  error?: string;
  
  /** 错误是否可重试 */
  retryable?: boolean;
}

/**
 * 工具执行选项
 */
export interface ToolExecutionOptions {
  /** 执行超时时间（毫秒），默认 30000 */
  timeout?: number;
  /** 最大重试次数，默认 0 */
  maxRetries?: number;
  /** 重试间隔（毫秒），默认 1000 */
  retryDelay?: number;
  /** 取消信号 */
  abortSignal?: AbortSignal;
  /** 标准输出流式回调 */
  onStdout?: (data: string) => void;
  /** 标准错误流式回调 */
  onStderr?: (data: string) => void;
}

/**
 * 工具注册表接口
 * 管理工具的注册、查找和转换
 */
export interface ToolRegistry {
  register(tool: AgentTool): void;
  unregister(name: string): void;
  get(name: string): AgentTool | undefined;
  getAll(): AgentTool[];
  toApiFormat(): Tool[];
}

/**
 * 会话配置
 */
export interface SessionConfig {
  sessionId: string;
  model: string;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 会话消息
 */
export interface SessionMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: Date;
  toolCalls?: ToolCallInfo[];
  toolCallId?: string;
}

/**
 * 工具调用信息
 */
export interface ToolCallInfo {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: string;
}

/**
 * 会话接口
 */
export interface Session {
  id: string;
  config: SessionConfig;
  addMessage(message: SessionMessage): void;
  getMessages(): SessionMessage[];
  clearMessages(): void;
  updateConfig(config: Partial<SessionConfig>): void;
}

/**
 * 任务项状态
 */
export type TaskItemStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

/**
 * 任务项优先级
 */
export type TaskItemPriority = 'high' | 'medium' | 'low';

/**
 * 任务项
 * 用于 Agent 规划和任务追踪
 */
export interface TaskItem {
  /** 任务唯一 ID */
  id: string;
  /** 任务内容描述 */
  content: string;
  /** 任务状态 */
  status: TaskItemStatus;
  /** 优先级 */
  priority: TaskItemPriority;
  /** 创建时间 */
  createdAt: Date;
  /** 完成时间 */
  completedAt?: Date;
}

/**
 * Agent 配置
 */
export interface AgentConfig {
  apiUrl: string;
  defaultModel: string;
  systemPrompt: string;
  maxTokens: number;
  temperature: number;
  maxToolRounds: number;
  memoryDir?: string;
  memoryEnabled?: boolean;
  workspaceDir?: string;
  toolTimeout?: number;
  toolMaxRetries?: number;
  contextWindowSize?: number;
  compactionEnabled?: boolean;
  /**
   * 是否启用状态快照（Part I Task 7）
   * - 默认 true（v1.4 Part III 改为默认启用，确保 Dashboard 状态栈 tab 正常工作）
   * - true 时 WorkflowEngine 维护 stateStack，失败时完整回退
   * @since Part I Task 7
   */
  enableStateSnapshot?: boolean;
  /**
   * 状态栈深度限制（默认 32）
   * @since Part I Task 7
   */
  maxStateStackDepth?: number;
}

/**
 * Agent 事件类型
 *
 * v1.4 Part III 新增（UI 与 Part II 能力对齐）：
 * - execution_log_entry：单条 ExecutionLogEntry（4 步流程每步的进入/退出 + durationMs）
 * - state_stack_update：stateStack push/pop 事件
 * - checkpoint_created：execute-tools 每轮的 ExecutionCheckpoint
 * - efsm_progress：currentIndex / totalCount / originalGoal
 * - verifier_decision：含 hitSource（intermediate / preStanceOutput / output）
 * - last_state_loaded：跨任务衔接恢复信号
 */
export type AgentEventType =
  | 'message'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'tool_call'
  | 'tool_result'
  | 'tool_output'
  | 'error'
  | 'done'
  | 'plan_update'
  | 'flow_step'
  | 'efsm_graph'
  | 'execution_log_entry'
  | 'state_stack_update'
  | 'checkpoint_created'
  | 'efsm_progress'
  | 'verifier_decision'
  | 'verifier_report'
  | 'last_state_loaded'
  | 'rag_retrieval';

export interface StreamDeltaEventData {
  text: string;
}

/**
 * 流程展示事件数据
 * 用于在执行时显示框架设计理念的具体落点
 */
export interface FlowStepEventData {
  /** 设计理念编号（1-14），undefined 表示通用阶段 */
  concept?: number;
  /**
   * 主步骤标识（v1.4 Part III 改为 4 步字符串）
   * - 'capture-input' / 'build-and-call' / 'execute-tools' / 'emit-and-stance'
   * - 旧版 number（1-6）保留为兼容，按映射表转换：
   *   1→capture-input, 2/3/4→build-and-call, 5→execute-tools, 6→emit-and-stance
   */
  step?: 'capture-input' | 'build-and-call' | 'execute-tools' | 'emit-and-stance' | number;
  /** 状态：开始 / 进行中 / 完成 / 失败 */
  status: 'start' | 'progress' | 'done' | 'failed' | 'rollback' | 'alternate';
  /** 理念/步骤的简短标题 */
  title: string;
  /** 理念/步骤的详细描述（来自设计文档原文） */
  description: string;
  /** 当前上下文的关键数据（如锚点 ID、实体类型等），可多行 */
  context?: string[];
}

export interface StreamEndEventData {
  hasToolCalls: boolean;
  fullContent: string;
  finishReason?: string | null;
}

/**
 * EFSM 图可视化事件数据
 * 用于 Web Dashboard 实时显示锚点图、状态流转和实体信息
 */
export interface EFSMGraphEventData {
  /** 事件子类型 */
  kind: 'planned' | 'anchor_status' | 'entity_update' | 'verification' | 'planning_step';
  /** EFSM 定义（kind=planned 时发送完整定义） */
  efsm?: {
    /** 理念 14：Anchor 纯声明式，只有 inputEntities；outputEntity 属于 Transition */
    anchors: Array<{
      id: string;
      name: string;
      inputTypes: string[];
      inputDescriptions: string[];
    }>;
    /** Transition 承载任务操作，拥有 inputEntity 和 outputEntity */
    transitions: Array<{
      from: string;
      to: string;
      name: string;
      inputType: string;
      inputDescription: string;
      outputType: string;
      outputDescription: string;
      availableTools: string[];
      maxRounds: number;
      verifiers: string[];
    }>;
    start: string;
    goal: string;
  };
  /** 锚点状态（kind=anchor_status 时） */
  anchorId?: string;
  anchorStatus?: 'planned' | 'active' | 'done' | 'failed' | 'alternate';
  /** 验证结果（kind=verification 时） */
  verificationResult?: { valid: boolean; reason?: string };
  /** 实体信息（kind=entity_update 时） */
  entity?: {
    id: string;
    type: string;
    summary: string;
    provenance: { anchorId: string; tool?: string; llm?: boolean };
    verified: boolean;
    // v1.4 spec time-aware-stance：可选的 content 和 updatedAt（Stance Tab 用）
    content?: unknown;
    updatedAt?: number;
  };
  /** 当前活跃锚点 ID */
  activeAnchorId?: string;
  /** 规划步骤信息（kind=planning_step 时，展示递归二分过程） */
  planningStep?: {
    /** 递归深度 */
    depth: number;
    /** 起始实体 */
    start: { type: string; summary: string };
    /** 目标实体 */
    goal: { type: string; summary: string };
    /** RoutePlanner 结果 */
    route: { direct: boolean; matchedTools: string[] };
    /** LLM 建议的中间锚点（null 表示 LLM 判断不需要中间锚点） */
    middleSuggestion: { type: string; summary: string; tools: string[] } | null;
    /** 最终决策 */
    decision: 'recurse' | 'direct' | 'fallback' | 'max_depth' | 'invalid_middle' | 'max_segments';
  };
}

// ════════════════════════════════════════════════════════════════
// v1.4 Part III 新增事件数据接口（UI 与 Part II 能力对齐）
// ════════════════════════════════════════════════════════════════

/**
 * ExecutionLogEntry 事件数据
 * 4 步流程每步的进入/退出记录，含 durationMs
 */
export interface ExecutionLogEntryEventData {
  /** 单条 entry 引用 */
  entry: {
    step: 'capture-input' | 'build-and-call' | 'execute-tools' | 'emit-and-stance';
    toolName?: string;
    timestamp: number;
    durationMs?: number;
    roundIndex?: number;
    output?: unknown;
  };
  /** 当前轮次（1-based） */
  currentStepIndex: number;
  /** 总步骤数 */
  totalSteps: number;
}

/**
 * StateStack 更新事件数据
 * stateStack push/pop 时触发
 */
export interface StateStackUpdateEventData {
  /** 操作类型 */
  kind: 'push' | 'pop' | 'overflow_evict';
  /** 涉及的 stateId（push 时是新 state，pop/evict 时是被移除的 state） */
  stateId?: string;
  /** 捕获时间（push 时） */
  capturedAt?: number;
  /** 当前栈深 */
  depth: number;
  /** 栈顶的 stateId（push 后或 pop 后） */
  topStateId?: string;
}

/**
 * ExecutionCheckpoint 创建事件数据
 * execute-tools 每轮循环结束时触发
 */
export interface CheckpointCreatedEventData {
  /** 单条 checkpoint 引用 */
  checkpoint: {
    id: string;
    stepName: string;
    roundIndex: number;
    intermediateIds: string[];
    contextHash: string;
    timestamp: number;
  };
}

/**
 * EFSM 任务进度事件数据
 * 段进度变化时触发
 */
export interface EFSMProgressEventData {
  /** 当前段索引（0-based） */
  currentIndex: number;
  /** 总段数 */
  totalCount: number;
  /** 原始目标描述 */
  originalGoal: string;
}

/**
 * 验证器决策事件数据
 * 验证完成时触发，含 hitSource 标识
 */
export interface VerifierDecisionEventData {
  /** 验证器名称 */
  name: string;
  /** 是否通过 */
  valid: boolean;
  /** 失败原因（valid=false 时有值） */
  reason?: string;
  /** 命中来源（验证输出实体来自哪一层） */
  hitSource?: 'intermediate' | 'preStanceOutput' | 'output';
  /** 实际验证的输出类型 */
  outputType?: string;
}

/**
 * 跨任务衔接加载事件数据
 * loadLastSystemState 后触发
 */
export interface LastStateLoadedEventData {
  /** 加载的 stateId */
  stateId: string;
  /** 原始捕获时间 */
  capturedAt: number;
  /** 数据来源（文件路径） */
  source: string;
  /** 恢复的实体数 */
  entityCount: number;
}

/**
 * Agent 事件
 */
export interface AgentEvent {
  type: AgentEventType;
  data: unknown;
  timestamp?: Date;
}

/**
 * Agent 事件处理器
 */
export interface AgentEventHandler {
  (event: AgentEvent): void;
}
