/**
 * 对话压缩系统类型定义模块
 * 定义长对话压缩（Compaction）所需的所有类型接口
 * 
 * 设计参考：
 * - Claude Code: Full Compact（AI 摘要压缩）+ Token 估算 + 自动压缩阈值
 * - OpenClaw: Session Pruning（按时间清除旧工具结果）+ TTL 过期机制
 * 
 * 压缩策略：
 * - micro（微压缩）：轻量级，仅清除过期的工具返回内容，保留最近 N 条
 * - full（完整压缩）：重量级，使用 AI 将旧对话总结为摘要，保留最近几轮
 * - auto（自动）：系统自动判断使用微压缩还是完整压缩
 * 
 * @module types/compaction
 */

/**
 * 压缩策略类型
 * - micro: 微压缩，仅修剪旧工具结果（轻量级，无需 AI 调用）
 * - full: 完整压缩，使用 AI 生成对话摘要（重量级，需要 AI 调用）
 * - auto: 自动选择，先尝试微压缩，不够再完整压缩
 */
export type CompactionStrategy = 'micro' | 'full' | 'auto';

/**
 * 压缩触发方式
 * - auto: 系统自动触发（当 token 使用量超过阈值时）
 * - manual: 用户手动触发（通过 /compact 命令）
 */
export type CompactionTrigger = 'auto' | 'manual';

/**
 * 压缩系统配置
 * 控制压缩行为的所有参数
 */
export interface CompactionConfig {
  /** 上下文窗口大小（token 数），用于计算压缩阈值和百分比 */
  contextWindowSize: number;

  /** 自动压缩缓冲区（token 数）
   * 当 token 使用量超过 contextWindowSize - autoCompactBufferTokens 时触发自动压缩
   * 值越大，越早触发自动压缩 */
  autoCompactBufferTokens: number;

  /** 警告缓冲区（token 数）
   * 当 token 使用量超过 contextWindowSize - warningBufferTokens 时发出警告
   * 通常大于 autoCompactBufferTokens，用于提前提醒用户 */
  warningBufferTokens: number;

  /** 微压缩 TTL（分钟）
   * 工具结果超过此时间后才会被清除
   * 防止清除用户仍在参考的近期工具结果 */
  microCompactTTLMinutes: number;

  /** 微压缩保留最近工具结果数
   * 始终保留最近的 N 条工具结果，即使已超过 TTL */
  microCompactKeepRecent: number;

  /** 完整压缩保留最近消息数
   * 完整压缩时，保留最近的 N 条消息不参与摘要 */
  fullCompactKeepRecentMessages: number;

  /** 摘要最大 token 数
   * 限制 AI 生成的摘要长度，防止摘要本身占用过多上下文 */
  maxSummaryTokens: number;

  /** 是否启用压缩系统
   * 设为 false 时，自动压缩和手动压缩都将被禁用 */
  enabled: boolean;
}

/**
 * 默认压缩配置
 * 适用于 16K 上下文窗口的模型
 */
export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  contextWindowSize: 16384,
  autoCompactBufferTokens: 1500,
  warningBufferTokens: 2000,
  microCompactTTLMinutes: 5,
  microCompactKeepRecent: 3,
  fullCompactKeepRecentMessages: 6,
  maxSummaryTokens: 1024,
  enabled: true
};

/**
 * 压缩结果
 * 记录一次压缩操作的完整信息，用于日志和状态展示
 */
export interface CompactionResult {
  /** 使用的压缩策略 */
  strategy: CompactionStrategy;

  /** 触发方式 */
  trigger: CompactionTrigger;

  /** 压缩前的 token 数 */
  tokensBefore: number;

  /** 压缩后的 token 数 */
  tokensAfter: number;

  /** 节省的 token 数（tokensBefore - tokensAfter） */
  tokensSaved: number;

  /** 被移除的消息数量（完整压缩时有效） */
  messagesRemoved: number;

  /** 保留的消息数量 */
  messagesKept: number;

  /** AI 生成的对话摘要（仅完整压缩时有值） */
  summary?: string;
}

/**
 * Token 估算结果
 * 提供当前消息列表的 token 使用详情
 */
export interface TokenEstimate {
  /** 总 token 数（含 4/3 保守系数） */
  totalTokens: number;

  /** 每条消息的 token 数数组 */
  messageTokens: number[];

  /** 系统提示词占用的 token 数 */
  systemPromptTokens: number;

  /** 工具结果占用的 token 数 */
  toolResultTokens: number;

  /** 上下文窗口使用百分比（0-100） */
  percentUsed: number;
}

/**
 * 压缩事件类型
 * - compact_start: 压缩操作开始
 * - compact_progress: 压缩进度更新
 * - compact_complete: 压缩操作完成
 * - compact_error: 压缩操作出错
 */
export type CompactionEventType = 'compact_start' | 'compact_progress' | 'compact_complete' | 'compact_error';

/**
 * 压缩事件
 * 用于通知外部监听者压缩操作的状态变化
 */
export interface CompactionEvent {
  /** 事件类型 */
  type: CompactionEventType;

  /** 事件数据，内容取决于事件类型 */
  data: unknown;

  /** 事件发生时间 */
  timestamp: Date;
}

/**
 * 压缩事件处理器
 * 注册到 CompactionManager 以接收压缩事件通知
 */
export type CompactionEventHandler = (event: CompactionEvent) => void;
