/**
 * 工作流引擎类型定义模块
 * 定义工作流执行所需的核心类型和接口
 * 支持步骤化执行、条件判断、循环控制等流程控制能力
 */

import type { Message } from '../src/types/api.js';
import type { SessionMessage } from '../src/types/agent.js';
import type { AnchorContext, EntityRepository, ExecutionCheckpoint, ExecutionLogEntry, Snapshot } from '../src/core/anchor/types.js';
import type { Transition } from '../src/core/anchor/types.js';

/**
 * 步骤执行结果联合类型
 * 控制工作流引擎的执行流程走向
 */
export type StepResult =
  | { action: 'continue'; data?: Record<string, unknown> }
  | { action: 'break'; data?: Record<string, unknown> }
  | { action: 'loop'; targetStep?: string; data?: Record<string, unknown> }
  | { action: 'skip'; reason?: string }
  | { action: 'rollback'; target?: 'previous' | string; reason?: string };

/**
 * 工具调用结构（API 返回的 tool_calls 格式）
 */
export interface ToolCallEntry {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

/**
 * 工作流上下文
 * 在各步骤间共享的状态和数据容器
 *
 * P7：原 metadata 中的弱类型字段已提升为类型化字段，
 * 消除 `metadata as string` 弱类型传值。
 */
export interface WorkflowContext {
  /** 用户输入的原始消息 */
  userInput: string;

  /** 当前 API 消息列表（用于 LLM 调用） */
  messages: Message[];

  /** 会话消息列表（用于持久化和展示） */
  sessionMessages: SessionMessage[];

  /** 最终响应文本，由工作流生成 */
  finalResponse: string | null;

  /** 当前轮次计数（用于工具调用循环） */
  roundCount: number;

  /** 最大轮次限制（防止无限循环） */
  maxRounds: number;

  /** 当前轮次是否有工具调用 */
  hasToolCalls: boolean;

  /** 是否使用流式模式输出 */
  isStreaming: boolean;

  /** 中断信号，用于取消正在执行的步骤 */
  abortSignal: AbortSignal | undefined;

  /**
   * 获取模块实例的方法
   * 工作流步骤通过此方法访问已注册的功能模块
   * @param name - 模块名称（如 'api', 'tools', 'session', 'memory' 等）
   */
  getModule: <T>(name: string) => T | undefined;

  /** 当前锚点上下文，单锚点子工作流使用 */
  anchorContext?: AnchorContext;

  /** 当前转换（理念 14：Transition 承载任务操作字段 promptTemplate/availableTools 等） */
  transition?: Transition;

  /** 快照列表，用于 rollback 恢复状态 */
  snapshots: Snapshot[];

  /** 实体仓库，rollback 时用于恢复数据实体 */
  entityRepository?: EntityRepository;

  // ======================================================================
  // 类型化配置字段（原 metadata 弱类型字段）
  // ======================================================================

  /** 当前使用的模型名称 */
  model?: string;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 温度参数 */
  temperature?: number;
  /** 系统提示词基础内容 */
  basePrompt?: string;
  /** 工作空间目录 */
  workspaceDir?: string;
  /** 工具执行超时（毫秒） */
  toolTimeout?: number;
  /** 工具最大重试次数 */
  toolMaxRetries?: number;
  /** 是否启用记忆功能 */
  memoryEnabled?: boolean;
  /** 回复语言设置（如 'zh', 'en'） */
  language?: string;
  /** 上下文窗口大小（token 数） */
  contextWindowSize?: number;

  // ======================================================================
  // 类型化运行时状态字段（原 metadata 弱类型字段）
  // ======================================================================

  /** API 返回的结构化工具调用 */
  toolCalls?: ToolCallEntry[];
  /** 当前轮次的助手回复内容（用于解析文本格式工具调用） */
  assistantContent?: string;
  /** 流式模式累积的完整内容 */
  fullContent?: string;
  /** 流式模式最后的 finish_reason */
  lastFinishReason?: string;

  /** 工具调用历史（去重用）：key = toolName + args 摘要，value = 结果 + 调用次数 */
  toolCallHistory?: Map<string, { result: string; toolName: string; count: number }>;
  /** 按工具名统计调用次数（防止单一工具被过度调用） */
  toolCallCountByName?: Map<string, number>;

  // ======================================================================
  // Part II Task 11：执行轨迹与检查点
  // ======================================================================

  /**
   * 路径执行轨迹（Part II Task 11/12）
   * 由 anchorInnerLoop 4 步流程填充：capture-input / build-and-call /
   * execute-tools / emit-and-stance
   * 每步入口/出口各 1 条 ExecutionLogEntry；execute-tools 每轮工具调用 2 条
   */
  executionLog: ExecutionLogEntry[];

  /**
   * 路径内检查点（Part II Task 11/13）
   * 由 execute-tools 步骤在每轮工具调用结束时 push
   * 【关键】≠ 新锚点（理念 18 边界），仅作为失败回退分析辅助
   */
  checkpoints: ExecutionCheckpoint[];

  // ======================================================================
  // Part II Task 22 治本 D：EFSM 任务进度信号
  // ======================================================================

  /**
   * EFSM 任务进度（由 runAnchorChain / driveEFSM 在执行每个 transition 前注入）
   * - currentIndex: 当前是第几段（0-based）
   * - totalCount:   总段数
   * - originalGoal: 原始任务目标（让 LLM 在多段路径中始终记得"整体要做什么"）
   *
   * 【治本作用】LLM 在累积上下文过载后会迷失原始任务目标。
   * 把进度信号注入到 system prompt 头部，使 LLM 持续看到"我在第几段、还剩几段"，
   * 避免"我是不是已经完成了"等认知漂移。
   */
  efsmProgress?: {
    currentIndex: number;
    totalCount: number;
    originalGoal?: string;
  };

  // ======================================================================
  // spec execution-record-review：执行记录字段
  // ======================================================================

  /**
   * 当前 transition 的执行记录（spec execution-record-review）
   * 由 PathExecutionRecorderModule 在 anchorInnerLoop 4 步流程中填充。
   * 下游步骤（build-and-call / execute-tools / emit-and-stance）将其 output
   * 追加到当前 transition 的 record。
   * - 初始为 undefined，进入 anchorInnerLoop 时由 recorder 创建
   * - 步骤间通过 ctx.executionRecord 共享当前 record 引用
   */
  executionRecord?: import('../src/core/anchor/execution-types.js').PathExecutionRecord;

  // ======================================================================
  // 类型化回调字段（原 metadata 弱类型字段）
  // ======================================================================

  /** 流式输出增量回调 */
  onStreamDelta?: (text: string) => void;
  /** 工具调用开始回调 */
  onToolCallStart?: (name: string, args: Record<string, unknown>) => void;
  /** 工具调用结果回调 */
  onToolResult?: (name: string, result: unknown) => void;
  /**
   * 通用事件发射回调（v1.4 Part III 新增）
   * 步骤可通过此回调向 engine 转发任意事件（如 execution_log_entry / checkpoint_created）
   * - type: 事件类型
   * - data: 事件数据
   */
  emit?: (type: string, data: unknown) => void;

  /** 扩展元数据（仅用于真正的动态扩展，核心字段已类型化） */
  metadata: Record<string, unknown>;
}

/**
 * 单个工作流步骤
 * 定义工作流中的最小执行单元
 */
export interface WorkflowStep {
  /** 步骤名称，用于标识和日志记录 */
  name: string;

  /**
   * 步骤执行函数
   * @param ctx - 当前工作流上下文
   * @returns 执行结果，决定后续流程走向
   */
  execute: (ctx: WorkflowContext) => Promise<StepResult>;

  /**
   * 条件判断函数（可选）
   * 返回 false 时跳过此步骤的执行
   * @param ctx - 当前工作流上下文
   * @returns 是否应该执行此步骤
   */
  condition?: (ctx: WorkflowContext) => boolean | Promise<boolean>;

  /** 步骤描述，用于文档和调试 */
  description?: string;
}

/**
 * 工作流定义
 * 由有序步骤组成的完整执行流程
 */
export interface Workflow {
  /** 工作流名称 */
  name: string;

  /** 有序的步骤列表，按顺序执行 */
  steps: WorkflowStep[];

  /** 工作流描述 */
  description?: string;

  /** 元数据，存储额外的配置信息 */
  metadata?: Record<string, unknown>;
}

/**
 * 工作流引擎配置
 * 控制引擎的全局行为和限制
 */
export interface WorkflowEngineConfig {
  /** 最大执行步数限制（防止死循环），默认 1000 */
  maxSteps?: number;

  /** 是否启用调试日志输出，默认 false */
  debug?: boolean;
}

// ======================================================================
// Part II Task 19：anchorInnerLoop 4 步重构
// ======================================================================

/**
 * anchorInnerLoop 步骤名联合类型（Part II Task 19）
 *
 * 重构后流程（4 步）：
 * - capture-input     （原 receive-input + 创建/更新 userEntity）
 * - build-and-call    （原 build-prompt + check-compact + call-api 合并）
 * - execute-tools     （保持不变）
 * - emit-and-stance   （原 emit-response + 立场转换 合并）
 */
export type AnchorInnerLoopStepName =
  | 'capture-input'
  | 'build-and-call'
  | 'execute-tools'
  | 'emit-and-stance';

/**
 * 4 步流程的完整列表（供 anchorInnerLoop 引用）
 */
export const ANCHOR_INNER_LOOP_STEPS: readonly AnchorInnerLoopStepName[] = [
  'capture-input',
  'build-and-call',
  'execute-tools',
  'emit-and-stance',
] as const;

/**
 * 旧 6 步名到新 4 步名的兼容映射（避免破坏现有测试 / Dashboard）
 * - receive-input   → capture-input
 * - build-prompt    → build-and-call
 * - check-compact   → build-and-call
 * - call-api        → build-and-call
 * - execute-tools   → execute-tools
 * - emit-response   → emit-and-stance
 */
export const LEGACY_STEP_NAME_MAP: Record<string, AnchorInnerLoopStepName> = {
  'receive-input': 'capture-input',
  'build-prompt': 'build-and-call',
  'check-compact': 'build-and-call',
  'call-api': 'build-and-call',
  'execute-tools': 'execute-tools',
  'emit-response': 'emit-and-stance',
};
