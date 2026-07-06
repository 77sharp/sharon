/**
 * 对话压缩系统核心模块
 * 实现长对话的上下文压缩，防止超出模型的上下文窗口限制
 * 
 * 设计参考：
 * - Claude Code: compactConversation（AI 摘要压缩）+ roughTokenCount（粗略 token 估算）
 *               + autoCompact（自动压缩阈值触发）+ microCompact（微压缩：清除旧工具结果）
 * - OpenClaw: Session Pruning（按时间清除旧工具结果）+ TTL 过期机制
 * 
 * 压缩策略：
 * 1. 微压缩（Micro Compact）：
 *    - 轻量级操作，无需 AI 调用
 *    - 仅清除超过 TTL 的旧工具返回内容，替换为占位符
 *    - 始终保留最近的 N 条工具结果
 *    - 适用于 token 使用量略超阈值的场景
 * 
 * 2. 完整压缩（Full Compact）：
 *    - 重量级操作，需要调用 AI 生成摘要
 *    - 将旧对话消息发送给 AI 生成结构化摘要
 *    - 保留最近 N 条消息不参与摘要
 *    - 摘要作为系统消息插入对话历史
 *    - 适用于 token 使用量远超阈值的场景
 * 
 * 3. 自动压缩（Auto Compact）：
 *    - 先尝试微压缩，检查是否低于阈值
 *    - 如果微压缩不够，再执行完整压缩
 *    - 完整压缩失败时降级为微压缩结果
 * 
 * Token 估算：
 * - 使用 roughTokenCount（字符数 / bytesPerToken）进行粗略估算
 * - 乘以 4/3 的系数补偿低估偏差
 * - 不依赖 tiktoken 等精确库，避免外部依赖
 * 
 * @module core/compaction
 */

import type { Message } from '../types/api.js';
import type {
  CompactionConfig,
  CompactionResult,
  CompactionEventHandler,
  CompactionEvent,
  TokenEstimate
} from '../types/compaction.js';
import { DEFAULT_COMPACTION_CONFIG } from '../types/compaction.js';
import type { SessionMessage } from '../types/agent.js';
import { ApiClient } from './api-client.js';

/**
 * 工具结果清除后的占位符文本
 * 替换旧工具返回内容，保留消息结构但释放 token 空间
 */
const CLEARED_TOOL_RESULT = '[Old tool result content cleared]';

/**
 * 完整压缩的系统提示词
 * 指导 AI 如何生成对话摘要
 * 
 * 要求：
 * - 保留所有重要事实、决策、用户偏好和关键结果
 * - 简要记录工具调用及其结果
 * - 记录遇到的错误和解决方案
 * - 保持对话流程和上下文连贯性
 * - 使用清晰的结构化格式
 */
const COMPACT_SYSTEM_PROMPT = `You are a conversation summarizer. Your task is to create a concise but comprehensive summary of the conversation so far.

Guidelines:
- Preserve all important facts, decisions, user preferences, and key outcomes
- Keep track of what tools were used and their results (briefly)
- Note any errors encountered and how they were resolved
- Preserve the flow and context needed to continue the conversation
- Be concise but don't lose critical information
- Use clear, structured format with bullet points or sections`;

/**
 * 完整压缩的用户提示词
 * 指导 AI 摘要时关注的重点
 * 
 * 关注维度：
 * 1. 关键信息交换（事实、决策、偏好）
 * 2. 重要的工具调用和结果
 * 3. 当前任务状态和待办工作
 * 4. 遇到的错误或问题
 */
const COMPACT_USER_PROMPT = `Please summarize the following conversation. Focus on:
1. Key information exchanged (facts, decisions, preferences)
2. Important tool calls and their outcomes
3. Current task state and any pending work
4. Any errors or issues encountered

Conversation to summarize:`;

/**
 * 粗略 Token 计数
 * 基于字符数的快速估算，不依赖 tiktoken 等精确库
 * 
 * 估算公式：字符数 / bytesPerToken
 * - 英文文本约 4 字节/token
 * - 中文文本约 2-3 字节/token
 * - 默认使用 4 作为保守估计
 * 
 * @param text - 要估算的文本
 * @param bytesPerToken - 每个 token 对应的字节数，默认 4
 * @returns 估算的 token 数量
 */
export function roughTokenCount(text: string, bytesPerToken: number = 4): number {
  return Math.round(text.length / bytesPerToken);
}

/**
 * 估算单条消息的 token 数
 * 统计消息中所有文本内容的 token 估算值
 * 
 * 计算范围：
 * - 角色名称（role）
 * - 消息正文（content）
 * - 工具调用的函数名和参数（toolCalls）
 * - 工具调用 ID（toolCallId）
 * - 工具调用的固定开销（每条 +4 token）
 * 
 * @param message - 要估算的消息对象
 * @returns 估算的 token 数量
 */
export function estimateMessageTokens(message: Message): number {
  let tokens = 0;

  tokens += roughTokenCount(message.role);

  if (message.content) {
    tokens += roughTokenCount(message.content);
  }

  if (message.toolCalls) {
    for (const tc of message.toolCalls) {
      tokens += roughTokenCount(tc.function.name);
      tokens += roughTokenCount(tc.function.arguments);
      tokens += 4;
    }
  }

  if (message.toolCallId) {
    tokens += roughTokenCount(message.toolCallId);
  }

  return tokens;
}

/**
 * 估算消息列表的总 token 数
 * 对所有消息的 token 求和，并乘以 4/3 的补偿系数
 * 
 * 补偿系数说明：
 * roughTokenCount 倾向于低估实际 token 数（因为未考虑特殊 token、
 * BPE 编码效率等因素），乘以 4/3 可以更接近真实值
 * 
 * @param messages - 消息列表
 * @returns 估算的总 token 数量
 */
export function estimateMessagesTokens(messages: Message[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return Math.ceil(total * (4 / 3));
}

/**
 * 获取详细的 Token 估算信息
 * 提供按类别分解的 token 使用统计
 * 
 * 返回信息包括：
 * - totalTokens: 总 token 数（含补偿系数）
 * - messageTokens: 每条消息的 token 数组
 * - systemPromptTokens: 系统提示词占用的 token
 * - toolResultTokens: 工具结果占用的 token
 * - percentUsed: 占上下文窗口的百分比
 * 
 * @param messages - 消息列表
 * @param contextWindowSize - 上下文窗口大小（token 数）
 * @returns 详细的 Token 估算结果
 */
export function getTokenEstimate(
  messages: Message[],
  contextWindowSize: number
): TokenEstimate {
  const messageTokens = messages.map(m => estimateMessageTokens(m));
  const totalTokens = Math.ceil(
    messageTokens.reduce((sum, t) => sum + t, 0) * (4 / 3)
  );

  let systemPromptTokens = 0;
  let toolResultTokens = 0;

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemPromptTokens += estimateMessageTokens(msg);
    }
    if (msg.role === 'tool') {
      toolResultTokens += estimateMessageTokens(msg);
    }
  }

  const percentUsed =
    contextWindowSize > 0
      ? Math.round((totalTokens / contextWindowSize) * 100)
      : 0;

  return {
    totalTokens,
    messageTokens,
    systemPromptTokens,
    toolResultTokens,
    percentUsed
  };
}

/**
 * 计算自动压缩阈值
 * 当 token 使用量达到此阈值时触发自动压缩
 * 
 * 阈值 = 上下文窗口大小 - 自动压缩缓冲区
 * 缓冲区越大，越早触发压缩，留出更多安全空间
 * 
 * @param config - 压缩配置
 * @returns 自动压缩阈值（token 数）
 */
export function getAutoCompactThreshold(config: CompactionConfig): number {
  return config.contextWindowSize - config.autoCompactBufferTokens;
}

/**
 * 计算警告阈值
 * 当 token 使用量达到此阈值时发出警告
 * 
 * 警告阈值通常高于自动压缩阈值，用于提前提醒用户
 * 
 * @param config - 压缩配置
 * @returns 警告阈值（token 数）
 */
export function getWarningThreshold(config: CompactionConfig): number {
  return config.contextWindowSize - config.warningBufferTokens;
}

/**
 * 判断是否应该自动压缩
 * 当 token 使用量超过自动压缩阈值时返回 true
 * 
 * 判断条件：
 * 1. 压缩系统已启用（config.enabled === true）
 * 2. token 使用量 >= 自动压缩阈值
 * 
 * @param messages - 当前消息列表
 * @param config - 压缩配置
 * @returns 是否应该执行自动压缩
 */
export function shouldAutoCompact(
  messages: Message[],
  config: CompactionConfig
): boolean {
  if (!config.enabled) return false;

  const estimate = getTokenEstimate(messages, config.contextWindowSize);
  const threshold = getAutoCompactThreshold(config);

  return estimate.totalTokens >= threshold;
}

/**
 * 判断是否接近上下文窗口限制
 * 当 token 使用量超过警告阈值时返回 true
 * 
 * 用于在 UI 中显示警告，提示用户考虑手动压缩
 * 
 * @param messages - 当前消息列表
 * @param config - 压缩配置
 * @returns 是否接近限制
 */
export function isNearLimit(
  messages: Message[],
  config: CompactionConfig
): boolean {
  const estimate = getTokenEstimate(messages, config.contextWindowSize);
  const threshold = getWarningThreshold(config);
  return estimate.totalTokens >= threshold;
}

/**
 * 微压缩：SessionMessage 版本
 * 清除超过 TTL 的旧工具结果，保留最近 N 条
 * 
 * 执行逻辑：
 * 1. 收集所有工具结果消息的索引
 * 2. 标记最近 N 条工具结果为"保留"（不清理）
 * 3. 遍历所有工具结果，超过 TTL 且不在保留集的替换为占位符
 * 4. 统计节省的 token 数和清理的消息数
 * 
 * 注意事项：
 * - 不会删除任何消息，仅替换工具结果内容为占位符
 * - 保留最近 N 条确保当前对话上下文完整
 * - TTL 基于消息时间戳和当前时间的差值计算
 * 
 * @param messages - SessionMessage 格式的消息列表
 * @param config - 压缩配置
 * @returns 压缩结果：新消息列表、节省的 token 数、清理的消息数
 */
export function microCompactSessionMessages(
  messages: SessionMessage[],
  config: CompactionConfig
): { messages: SessionMessage[]; tokensSaved: number; clearedCount: number } {
  const now = Date.now();
  const ttlMs = config.microCompactTTLMinutes * 60 * 1000;
  const keepRecent = Math.max(1, config.microCompactKeepRecent);

  const toolResultIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'tool') {
      toolResultIndices.push(i);
    }
  }

  const keepSet = new Set(toolResultIndices.slice(-keepRecent));

  let tokensSaved = 0;
  let clearedCount = 0;
  const result: SessionMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (
      msg.role === 'tool' &&
      !keepSet.has(i) &&
      msg.content !== CLEARED_TOOL_RESULT
    ) {
      const age = now - msg.timestamp.getTime();
      if (age > ttlMs) {
        const originalTokens = roughTokenCount(msg.content);
        tokensSaved += originalTokens;
        clearedCount++;
        result.push({
          ...msg,
          content: CLEARED_TOOL_RESULT
        });
        continue;
      }
    }

    result.push(msg);
  }

  return { messages: result, tokensSaved, clearedCount };
}

/**
 * 微压缩：API Message 版本
 * 清除旧工具结果，不依赖时间戳（API Message 无时间戳字段）
 * 
 * 与 SessionMessage 版本的区别：
 * - 不使用 TTL 判断（API Message 没有时间戳）
 * - 仅根据"保留最近 N 条"规则清理
 * - 适用于发送给 API 前的快速压缩
 * 
 * @param messages - API Message 格式的消息列表
 * @param config - 压缩配置
 * @returns 压缩结果：新消息列表、节省的 token 数、清理的消息数
 */
export function microCompactApiMessages(
  messages: Message[],
  config: CompactionConfig
): { messages: Message[]; tokensSaved: number; clearedCount: number } {
  const keepRecent = Math.max(1, config.microCompactKeepRecent);

  const toolResultIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'tool') {
      toolResultIndices.push(i);
    }
  }

  const keepSet = new Set(toolResultIndices.slice(-keepRecent));

  let tokensSaved = 0;
  let clearedCount = 0;
  const result: Message[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (
      msg.role === 'tool' &&
      !keepSet.has(i) &&
      msg.content !== CLEARED_TOOL_RESULT
    ) {
      const originalTokens = roughTokenCount(msg.content || '');
      tokensSaved += originalTokens;
      clearedCount++;
      result.push({
        ...msg,
        content: CLEARED_TOOL_RESULT
      });
      continue;
    }

    result.push(msg);
  }

  return { messages: result, tokensSaved, clearedCount };
}

/**
 * 完整压缩：使用 AI 生成对话摘要
 * 将旧对话消息发送给 AI 生成结构化摘要，替换原始消息
 * 
 * 执行流程：
 * 1. 计算压缩前的 token 数
 * 2. 确定分割点：保留最近 N 条消息，其余参与摘要
 * 3. 格式化旧消息为文本（用户/助手/工具结果）
 * 4. 调用 AI API 生成摘要
 * 5. 将摘要作为系统消息插入，与最近消息合并
 * 6. 计算压缩后的 token 数
 * 
 * 工具结果截断策略：
 * - 超过 500 字符的工具结果会被截断
 * - 保留前 250 字符和后 250 字符，中间用 "...[truncated]..." 标记
 * - 防止过长的工具结果占用摘要请求的 token
 * 
 * @param messages - API Message 格式的消息列表
 * @param apiClient - API 客户端实例，用于调用 AI 生成摘要
 * @param model - 使用的模型名称
 * @param config - 压缩配置
 * @param customInstructions - 可选的自定义摘要指令
 * @param onEvent - 可选的事件回调，用于通知压缩进度
 * @returns 压缩结果：摘要文本、保留的消息列表、压缩前后 token 数
 * @throws 当 AI API 调用失败时抛出错误
 */
export async function fullCompactMessages(
  messages: Message[],
  apiClient: ApiClient,
  model: string,
  config: CompactionConfig,
  customInstructions?: string,
  onEvent?: CompactionEventHandler
): Promise<{
  summary: string;
  keptMessages: Message[];
  tokensBefore: number;
  tokensAfter: number;
}> {
  const tokensBefore = estimateMessagesTokens(messages);

  const keepRecent = Math.max(2, config.fullCompactKeepRecentMessages);
  if (messages.length <= keepRecent + 1) {
    return {
      summary: '',
      keptMessages: messages,
      tokensBefore,
      tokensAfter: tokensBefore
    };
  }

  const splitIndex = messages.length - keepRecent;
  const messagesToSummarize = messages.slice(0, splitIndex);
  const recentMessages = messages.slice(splitIndex);

  onEvent?.({
    type: 'compact_start',
    data: { strategy: 'full', messageCount: messagesToSummarize.length },
    timestamp: new Date()
  });

  const userParts: string[] = [COMPACT_USER_PROMPT];

  if (customInstructions) {
    userParts.push(`\nAdditional instructions: ${customInstructions}`);
  }

  userParts.push('\n---\n');

  for (const msg of messagesToSummarize) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      userParts.push(`[User]: ${msg.content || ''}`);
    } else if (msg.role === 'assistant') {
      let text = msg.content || '';
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const toolDescs = msg.toolCalls.map(
          tc => `${tc.function.name}(${tc.function.arguments})`
        );
        text += ` [Called tools: ${toolDescs.join(', ')}]`;
      }
      userParts.push(`[Assistant]: ${text}`);
    } else if (msg.role === 'tool') {
      const contentStr = msg.content || '';
      const truncated =
        contentStr.length > 500
          ? contentStr.slice(0, 250) + '...[truncated]...' + contentStr.slice(-250)
          : contentStr;
      userParts.push(`[Tool Result (${msg.toolCallId || ''})]: ${truncated}`);
    }
  }

  const summaryMessages: Message[] = [
    { role: 'system', content: COMPACT_SYSTEM_PROMPT },
    { role: 'user', content: userParts.join('\n') }
  ];

  try {
    const response = await apiClient.chat({
      messages: summaryMessages,
      model,
      maxTokens: config.maxSummaryTokens,
      temperature: 0.3
    });

    const summary = response.choices[0]?.message?.content || '';

    onEvent?.({
      type: 'compact_complete',
      data: { summaryLength: summary.length },
      timestamp: new Date()
    });

    const summaryMessage: Message = {
      role: 'system',
      content: `[Conversation Summary]\n${summary}`
    };

    const keptMessages = [summaryMessage, ...recentMessages];
    const tokensAfter = estimateMessagesTokens(keptMessages);

    return {
      summary,
      keptMessages,
      tokensBefore,
      tokensAfter
    };
  } catch (error) {
    onEvent?.({
      type: 'compact_error',
      data: error instanceof Error ? error.message : String(error),
      timestamp: new Date()
    });
    throw error;
  }
}

/**
 * 压缩管理器类
 * 统一管理对话压缩的所有操作，提供高级 API
 * 
 * 核心功能：
 * - getTokenEstimate: 获取当前 token 使用估算
 * - shouldAutoCompact: 判断是否需要自动压缩
 * - isNearLimit: 判断是否接近上下文窗口限制
 * - microCompact: 执行微压缩
 * - fullCompact: 执行完整压缩
 * - autoCompact: 自动选择压缩策略（先微压缩，不够再完整压缩）
 * - getStatus: 获取完整的压缩状态信息
 * 
 * 事件系统：
 * 支持 onEvent 注册事件处理器，监听压缩开始、完成、错误等事件
 * 
 * @example
 * ```typescript
 * const manager = new CompactionManager({ contextWindowSize: 16384 });
 * manager.onEvent(event => console.log(event.type, event.data));
 * 
 * if (manager.shouldAutoCompact(messages)) {
 *   const result = await manager.autoCompact(messages, sessionMessages, apiClient, model);
 *   console.log(`Saved ${result.result?.tokensSaved} tokens`);
 * }
 * ```
 */
export class CompactionManager {
  /** 压缩配置 */
  private config: CompactionConfig;
  
  /** 事件处理器集合 */
  private eventHandlers: Set<CompactionEventHandler> = new Set();
  
  /** 上次压缩时间戳（毫秒） */
  private lastCompactTime: number = 0;

  /**
   * 创建压缩管理器实例
   * @param config - 可选的部分配置，未提供的字段使用默认值
   */
  constructor(config?: Partial<CompactionConfig>) {
    this.config = { ...DEFAULT_COMPACTION_CONFIG, ...config };
  }

  /**
   * 获取当前配置的副本
   * @returns 压缩配置对象
   */
  getConfig(): CompactionConfig {
    return { ...this.config };
  }

  /**
   * 更新配置
   * 合并新配置到现有配置中
   * @param config - 要更新的配置项
   */
  updateConfig(config: Partial<CompactionConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * 注册事件处理器
   * @param handler - 事件处理函数
   * @returns 取消注册的函数
   */
  onEvent(handler: CompactionEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /**
   * 发射压缩事件
   * 通知所有已注册的事件处理器
   * @param event - 压缩事件对象
   */
  private emitEvent(event: CompactionEvent): void {
    this.eventHandlers.forEach(handler => handler(event));
  }

  /**
   * 获取 Token 估算信息
   * @param messages - 当前消息列表
   * @returns Token 估算结果
   */
  getTokenEstimate(messages: Message[]): TokenEstimate {
    return getTokenEstimate(messages, this.config.contextWindowSize);
  }

  /**
   * 判断是否应该自动压缩
   * @param messages - 当前消息列表
   * @returns 是否需要自动压缩
   */
  shouldAutoCompact(messages: Message[]): boolean {
    return shouldAutoCompact(messages, this.config);
  }

  /**
   * 判断是否接近上下文窗口限制
   * @param messages - 当前消息列表
   * @returns 是否接近限制
   */
  isNearLimit(messages: Message[]): boolean {
    return isNearLimit(messages, this.config);
  }

  /**
   * 执行微压缩
   * 清除超过 TTL 的旧工具结果
   * 
   * @param messages - SessionMessage 格式的消息列表
   * @returns 压缩结果
   */
  microCompact(messages: SessionMessage[]): {
    messages: SessionMessage[];
    tokensSaved: number;
    clearedCount: number;
  } {
    return microCompactSessionMessages(messages, this.config);
  }

  /**
   * 执行完整压缩
   * 使用 AI 生成对话摘要，手动触发
   * 
   * @param messages - API Message 格式的消息列表
   * @param apiClient - API 客户端实例
   * @param model - 使用的模型名称
   * @param customInstructions - 可选的自定义摘要指令
   * @returns 压缩结果
   */
  async fullCompact(
    messages: Message[],
    apiClient: ApiClient,
    model: string,
    customInstructions?: string
  ): Promise<CompactionResult> {
    const tokensBefore = estimateMessagesTokens(messages);

    const result = await fullCompactMessages(
      messages,
      apiClient,
      model,
      this.config,
      customInstructions,
      event => this.emitEvent(event)
    );

    const tokensAfter = result.tokensAfter;
    this.lastCompactTime = Date.now();

    return {
      strategy: 'full',
      trigger: 'manual',
      tokensBefore,
      tokensAfter,
      tokensSaved: tokensBefore - tokensAfter,
      messagesRemoved: messages.length - result.keptMessages.length,
      messagesKept: result.keptMessages.length,
      summary: result.summary
    };
  }

  /**
   * 自动压缩
   * 根据当前 token 使用量自动选择压缩策略
   * 
   * 执行流程：
   * 1. 检查是否需要自动压缩（token 是否超过阈值）
   * 2. 先执行微压缩（API 消息和 Session 消息同时压缩）
   * 3. 检查微压缩后是否低于阈值
   * 4. 如果低于阈值，返回微压缩结果
   * 5. 如果仍超阈值，执行完整压缩
   * 6. 完整压缩失败时，降级返回微压缩结果
   * 
   * @param messages - API Message 格式的消息列表
   * @param sessionMessages - SessionMessage 格式的消息列表
   * @param apiClient - API 客户端实例
   * @param model - 使用的模型名称
   * @returns 包含压缩后的消息和压缩结果的对象
   */
  async autoCompact(
    messages: Message[],
    sessionMessages: SessionMessage[],
    apiClient: ApiClient,
    model: string
  ): Promise<{
    apiMessages: Message[];
    sessionMessages: SessionMessage[];
    result: CompactionResult | null;
  }> {
    if (!this.shouldAutoCompact(messages)) {
      return { apiMessages: messages, sessionMessages, result: null };
    }

    this.emitEvent({
      type: 'compact_start',
      data: { strategy: 'auto', tokenCount: estimateMessagesTokens(messages) },
      timestamp: new Date()
    });

    const microResult = microCompactApiMessages(messages, this.config);
    const microSessionResult = microCompactSessionMessages(
      sessionMessages,
      this.config
    );

    const tokensAfterMicro = estimateMessagesTokens(microResult.messages);

    if (tokensAfterMicro < getAutoCompactThreshold(this.config)) {
      const tokensBefore = estimateMessagesTokens(messages);
      this.lastCompactTime = Date.now();

      const result: CompactionResult = {
        strategy: 'micro',
        trigger: 'auto',
        tokensBefore,
        tokensAfter: tokensAfterMicro,
        tokensSaved: tokensBefore - tokensAfterMicro,
        messagesRemoved: 0,
        messagesKept: microResult.messages.length,
      };

      this.emitEvent({
        type: 'compact_complete',
        data: result,
        timestamp: new Date()
      });

      return {
        apiMessages: microResult.messages,
        sessionMessages: microSessionResult.messages,
        result
      };
    }

    try {
      const fullResult = await fullCompactMessages(
        messages,
        apiClient,
        model,
        this.config,
        undefined,
        event => this.emitEvent(event)
      );

      this.lastCompactTime = Date.now();

      const tokensBefore = estimateMessagesTokens(messages);
      const compactionResult: CompactionResult = {
        strategy: 'full',
        trigger: 'auto',
        tokensBefore,
        tokensAfter: fullResult.tokensAfter,
        tokensSaved: tokensBefore - fullResult.tokensAfter,
        messagesRemoved: messages.length - fullResult.keptMessages.length,
        messagesKept: fullResult.keptMessages.length,
        summary: fullResult.summary
      };

      const sessionSummary: SessionMessage = {
        id: `compact_${Date.now()}`,
        role: 'system',
        content: `[Conversation Summary]\n${fullResult.summary}`,
        timestamp: new Date()
      };

      const keepRecent = Math.max(2, this.config.fullCompactKeepRecentMessages);
      const keptSessionMessages = sessionMessages.slice(-keepRecent);
      const newSessionMessages = [sessionSummary, ...keptSessionMessages];

      return {
        apiMessages: fullResult.keptMessages,
        sessionMessages: newSessionMessages,
        result: compactionResult
      };
    } catch (error) {
      this.emitEvent({
        type: 'compact_error',
        data: error instanceof Error ? error.message : String(error),
        timestamp: new Date()
      });

      const tokensBefore = estimateMessagesTokens(messages);
      return {
        apiMessages: microResult.messages,
        sessionMessages: microSessionResult.messages,
        result: {
          strategy: 'micro',
          trigger: 'auto',
          tokensBefore,
          tokensAfter: tokensAfterMicro,
          tokensSaved: tokensBefore - tokensAfterMicro,
          messagesRemoved: 0,
          messagesKept: microResult.messages.length,
        }
      };
    }
  }

  /**
   * 获取上次压缩时间
   * @returns 上次压缩的时间戳（毫秒），从未压缩过返回 0
   */
  getLastCompactTime(): number {
    return this.lastCompactTime;
  }

  /**
   * 获取完整的压缩状态信息
   * 用于 UI 展示当前上下文使用情况和压缩状态
   * 
   * @param messages - 当前消息列表
   * @returns 包含 token 估算、阈值、压缩建议等的状态对象
   */
  getStatus(messages: Message[]): {
    tokenEstimate: TokenEstimate;
    autoCompactThreshold: number;
    warningThreshold: number;
    isNearLimit: boolean;
    shouldCompact: boolean;
    lastCompactTime: number;
    config: CompactionConfig;
  } {
    return {
      tokenEstimate: this.getTokenEstimate(messages),
      autoCompactThreshold: getAutoCompactThreshold(this.config),
      warningThreshold: getWarningThreshold(this.config),
      isNearLimit: this.isNearLimit(messages),
      shouldCompact: this.shouldAutoCompact(messages),
      lastCompactTime: this.lastCompactTime,
      config: { ...this.config }
    };
  }
}
