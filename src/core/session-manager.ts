/**
 * 会话管理模块
 * 管理对话会话的生命周期、消息历史和配置
 * 支持多会话管理和消息的增删查操作
 * 
 * @module core/session-manager
 */

import { randomUUID } from 'node:crypto';
import type {
  Session,
  SessionConfig,
  SessionMessage,
  ToolCallInfo
} from '../types/agent.js';

/**
 * 会话管理器类
 * 管理单个对话会话的状态和消息历史
 * 实现 Session 接口，提供完整的会话操作功能
 * 
 * @example
 * ```typescript
 * const session = new SessionManager({ model: 'test-model' });
 * session.addMessage(createUserMessage('你好'));
 * const messages = session.getMessages();
 * ```
 */
export class SessionManager implements Session {
  /** 会话唯一标识符 */
  id: string;
  
  /** 会话配置信息 */
  config: SessionConfig;
  
  /** 消息历史存储（私有，通过方法访问） */
  private messages: SessionMessage[] = [];

  /**
   * 创建新会话实例
   * @param config - 可选的初始配置，未提供的字段将使用默认值
   */
  constructor(config?: Partial<SessionConfig>) {
    // 生成或使用指定的会话 ID
    this.id = config?.sessionId || randomUUID();
    
    // 合并默认配置和用户提供的配置
    this.config = {
      sessionId: this.id,
      model: config?.model || 'Qwen3.5-9B-Q4_K_M',  // 默认模型
      systemPrompt: config?.systemPrompt || '',          // 默认无系统提示
      maxTokens: config?.maxTokens || 4096,              // 默认最大 token 数
      temperature: config?.temperature || 0.7,           // 默认温度参数
      createdAt: config?.createdAt || new Date(),        // 创建时间
      updatedAt: new Date()                              // 更新时间初始化为当前时间
    };
  }

  /**
   * 添加消息到会话
   * 自动更新会话的最后修改时间
   * @param message - 要添加的消息对象
   */
  addMessage(message: SessionMessage): void {
    this.messages.push(message);
    this.config.updatedAt = new Date();
  }

  /**
   * 获取所有消息
   * 返回消息数组的副本，防止外部直接修改内部状态
   * @returns 消息数组副本
   */
  getMessages(): SessionMessage[] {
    return [...this.messages];
  }

  /**
   * 清空所有消息
   * 保留会话配置，仅删除消息历史
   */
  clearMessages(): void {
    this.messages = [];
    this.config.updatedAt = new Date();
  }

  /**
   * 更新会话配置
   * 合并新的配置项到现有配置中
   * @param config - 要更新的配置项（部分更新）
   */
  updateConfig(config: Partial<SessionConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * 获取消息总数
   * @returns 当前会话中的消息数量
   */
  getMessageCount(): number {
    return this.messages.length;
  }

  /**
   * 获取最近 N 条消息
   * 用于实现上下文窗口限制，只保留最近的对话
   * @param n - 要获取的消息数量
   * @returns 最近 N 条消息组成的数组
   */
  getLastNMessages(n: number): SessionMessage[] {
    return this.messages.slice(-n);
  }

  /**
   * 按角色筛选消息
   * 获取特定角色的所有消息
   * @param role - 要筛选的角色类型 (user/assistant/system/tool)
   * @returns 匹配指定角色的消息数组
   */
  getMessagesByRole(role: SessionMessage['role']): SessionMessage[] {
    return this.messages.filter((m) => m.role === role);
  }

  /**
   * 替换所有消息
   * 用于压缩系统替换消息列表
   * @param newMessages - 新的消息数组
   */
  replaceMessages(newMessages: SessionMessage[]): void {
    this.messages = [...newMessages];
    this.config.updatedAt = new Date();
  }

  /**
   * 获取工具结果消息数量
   * @returns 工具结果消息的数量
   */
  getToolResultCount(): number {
    return this.messages.filter(m => m.role === 'tool').length;
  }

  /**
   * 获取消息的粗略 token 估算
   * 基于字符数的简单估算
   * @returns 估算的 token 数量
   */
  estimateTokenCount(): number {
    let totalChars = 0;
    for (const msg of this.messages) {
      totalChars += msg.content.length;
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          totalChars += tc.name.length + JSON.stringify(tc.arguments).length;
        }
      }
    }
    return Math.ceil(totalChars / 4 * (4 / 3));
  }
}

/**
 * 会话存储类
 * 管理多个会话实例的集中存储
 * 支持创建、查找、删除和列举会话
 * 
 * @example
 * ```typescript
 * const store = new SessionStore();
 * const session1 = store.create({ model: 'model-a' });
 * const session2 = store.create({ model: 'model-b' });
 * console.log(store.getCount()); // 2
 * ```
 */
export class SessionStore {
  /** 会话映射表，以会话 ID 为键 */
  private sessions: Map<string, SessionManager> = new Map();

  /**
   * 创建新会话并添加到存储
   * @param config - 可选的会话配置
   * @returns 新创建的会话管理器实例
   */
  create(config?: Partial<SessionConfig>): SessionManager {
    const session = new SessionManager(config);
    this.sessions.set(session.id, session);
    return session;
  }

  /**
   * 根据 ID 获取会话
   * @param id - 会话 ID
   * @returns 对应的会话实例，如果不存在则返回 undefined
   */
  get(id: string): SessionManager | undefined {
    return this.sessions.get(id);
  }

  /**
   * 删除指定会话
   * @param id - 要删除的会话 ID
   * @returns 如果成功删除返回 true，如果会话不存在返回 false
   */
  remove(id: string): boolean {
    return this.sessions.delete(id);
  }

  /**
   * 获取所有会话
   * @returns 包含所有会话的数组
   */
  getAll(): SessionManager[] {
    return Array.from(this.sessions.values());
  }

  /**
   * 清空所有会话
   * 移除存储中的所有会话实例
   */
  clear(): void {
    this.sessions.clear();
  }

  /**
   * 获取会话总数
   * @returns 当前存储的会话数量
   */
  getCount(): number {
    return this.sessions.size;
  }
}

/**
 * 生成消息唯一标识符
 * 使用 UUID 的前 8 位作为短 ID，便于日志查看
 * @returns 格式为 "msg_xxxxxxxx" 的消息 ID
 * @private
 */
function createMessageId(): string {
  return `msg_${randomUUID().slice(0, 8)}`;
}

/**
 * 创建用户消息
 * 工厂函数，用于快速构建用户角色消息
 * @param content - 用户输入的内容文本
 * @returns 格式化的用户消息对象
 * 
 * @example
 * ```typescript
 * const msg = createUserMessage('帮我写段代码');
 * // { id: 'msg_a1b2c3d4', role: 'user', content: '...', timestamp: Date }
 * ```
 */
export function createUserMessage(content: string): SessionMessage {
  return {
    id: createMessageId(),
    role: 'user',
    content,
    timestamp: new Date()
  };
}

/**
 * 创建助手消息
 * 工厂函数，用于快速构建 AI 助手响应消息
 * @param content - 助手生成的回复内容
 * @param toolCalls - 可选的工具调用列表（当助手请求调用工具时）
 * @returns 格式化的助手消息对象
 * 
 * @example
 * ```typescript
 * // 普通文本响应
 * const msg = createAssistantMessage('这是我的回答');
 * 
 * // 带工具调用的响应
 * const msgWithTools = createAssistantMessage('', [toolCallInfo]);
 * ```
 */
export function createAssistantMessage(
  content: string,
  toolCalls?: ToolCallInfo[]
): SessionMessage {
  return {
    id: createMessageId(),
    role: 'assistant',
    content,
    timestamp: new Date(),
    toolCalls
  };
}

/**
 * 创建工具结果消息
 * 工厂函数，用于构建工具执行结果的响应消息
 * @param toolCallId - 关联的工具调用 ID（必须与对应的助手消息匹配）
 * @param result - 工具执行的返回结果字符串
 * @returns 格式化的工具消息对象
 * 
 * @example
 * ```typescript
 * const toolResult = createToolResultMessage('call_123', '{"output": "success"}');
 * ```
 */
export function createToolResultMessage(
  toolCallId: string,
  result: string
): SessionMessage {
  return {
    id: createMessageId(),
    role: 'tool',
    content: result,
    timestamp: new Date(),
    toolCallId
  };
}

export default SessionStore;
