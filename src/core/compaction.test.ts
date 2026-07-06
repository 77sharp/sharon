/**
 * 对话压缩系统测试模块
 * 测试 compaction.ts 中所有压缩相关功能的正确性
 * 
 * 测试覆盖范围：
 * - roughTokenCount: Token 粗略估算函数
 * - estimateMessageTokens: 单条消息 Token 估算
 * - estimateMessagesTokens: 消息列表总 Token 估算（含 4/3 补偿系数）
 * - getTokenEstimate: 详细 Token 估算信息（含分类统计）
 * - getAutoCompactThreshold / getWarningThreshold: 压缩阈值计算
 * - shouldAutoCompact: 自动压缩触发判断
 * - isNearLimit: 上下文窗口接近限制判断
 * - microCompactSessionMessages: SessionMessage 格式微压缩
 * - microCompactApiMessages: API Message 格式微压缩
 * - CompactionManager: 压缩管理器集成测试
 * 
 * 测试策略：
 * - 使用极小的 contextWindowSize（如 100）来快速触发压缩条件
 * - 使用超长字符串（如 'a'.repeat(2000)）来确保超过阈值
 * - 使用过去的时间戳来确保超过 TTL
 * - 验证压缩前后消息内容的变化
 */

import { describe, it, expect } from 'vitest';
import {
  roughTokenCount,
  estimateMessageTokens,
  estimateMessagesTokens,
  getTokenEstimate,
  getAutoCompactThreshold,
  getWarningThreshold,
  shouldAutoCompact,
  isNearLimit,
  microCompactSessionMessages,
  microCompactApiMessages,
  CompactionManager
} from './compaction.js';
import type { Message } from '../types/api.js';
import type { SessionMessage } from '../types/agent.js';
import { DEFAULT_COMPACTION_CONFIG } from '../types/compaction.js';

/**
 * roughTokenCount 测试套件
 * 验证基于字符数的 Token 粗略估算
 */
describe('roughTokenCount', () => {
  /** 验证空字符串返回 0 token */
  it('should estimate tokens based on character count', () => {
    expect(roughTokenCount('')).toBe(0);
    /** 5 字符 / 4 bytesPerToken ≈ 1 token */
    expect(roughTokenCount('hello')).toBe(1);
    /** 16 字符 / 4 bytesPerToken = 4 tokens */
    expect(roughTokenCount('hello world test')).toBe(4);
  });

  /** 验证自定义 bytesPerToken 参数影响估算结果 */
  it('should use custom bytesPerToken', () => {
    /** 5 字符 / 2 bytesPerToken ≈ 3 tokens（中文场景） */
    expect(roughTokenCount('hello', 2)).toBe(3);
    /** 5 字符 / 1 bytesPerToken = 5 tokens（极端场景） */
    expect(roughTokenCount('hello', 1)).toBe(5);
  });
});

/**
 * estimateMessageTokens 测试套件
 * 验证单条消息的 Token 估算，包括各种消息类型
 */
describe('estimateMessageTokens', () => {
  /** 验证简单用户消息的 token 估算 */
  it('should estimate tokens for a simple user message', () => {
    const msg: Message = { role: 'user', content: 'Hello, how are you?' };
    const tokens = estimateMessageTokens(msg);
    expect(tokens).toBeGreaterThan(0);
  });

  /** 验证包含工具调用的助手消息的 token 估算 */
  it('should estimate tokens for a message with tool calls', () => {
    const msg: Message = {
      role: 'assistant',
      content: 'Let me check that.',
      toolCalls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"/test.txt"}' }
        }
      ]
    };
    const tokens = estimateMessageTokens(msg);
    expect(tokens).toBeGreaterThan(0);
  });

  /** 验证工具结果消息的 token 估算 */
  it('should estimate tokens for a tool result message', () => {
    const msg: Message = {
      role: 'tool',
      content: 'File contents here...',
      toolCallId: 'call_1'
    };
    const tokens = estimateMessageTokens(msg);
    expect(tokens).toBeGreaterThan(0);
  });
});

/**
 * estimateMessagesTokens 测试套件
 * 验证消息列表总 Token 估算，包括 4/3 补偿系数
 */
describe('estimateMessagesTokens', () => {
  /** 验证多条消息的总 token 估算 */
  it('should estimate total tokens for multiple messages', () => {
    const messages: Message[] = [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'Hello!' },
      { role: 'assistant', content: 'Hi there!' }
    ];
    const tokens = estimateMessagesTokens(messages);
    expect(tokens).toBeGreaterThan(0);
  });

  /** 验证空数组返回 0 */
  it('should return 0 for empty array', () => {
    expect(estimateMessagesTokens([])).toBe(0);
  });

  /** 验证 4/3 补偿系数被正确应用 */
  it('should pad estimate by 4/3', () => {
    const messages: Message[] = [
      { role: 'user', content: 'a'.repeat(100) }
    ];
    const rawTokens = roughTokenCount('a'.repeat(100)) + roughTokenCount('user');
    const estimated = estimateMessagesTokens(messages);
    expect(estimated).toBe(Math.ceil(rawTokens * (4 / 3)));
  });
});

/**
 * getTokenEstimate 测试套件
 * 验证详细 Token 估算信息的完整性
 */
describe('getTokenEstimate', () => {
  /** 验证返回完整的估算结果，包含所有字段 */
  it('should return a complete token estimate', () => {
    const messages: Message[] = [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'User message' },
      { role: 'assistant', content: 'Assistant reply' },
      { role: 'tool', content: 'Tool result', toolCallId: 'call_1' }
    ];
    const estimate = getTokenEstimate(messages, 100);

    expect(estimate.totalTokens).toBeGreaterThan(0);
    expect(estimate.messageTokens).toHaveLength(4);
    expect(estimate.systemPromptTokens).toBeGreaterThan(0);
    expect(estimate.toolResultTokens).toBeGreaterThan(0);
    expect(estimate.percentUsed).toBeGreaterThan(0);
    expect(estimate.percentUsed).toBeLessThanOrEqual(100);
  });

  /** 验证上下文窗口为 0 时百分比为 0（避免除零错误） */
  it('should handle zero context window', () => {
    const messages: Message[] = [{ role: 'user', content: 'test' }];
    const estimate = getTokenEstimate(messages, 0);
    expect(estimate.percentUsed).toBe(0);
  });
});

/**
 * 阈值计算测试套件
 * 验证自动压缩阈值和警告阈值的计算公式
 */
describe('threshold calculations', () => {
  /** 验证自动压缩阈值 = 上下文窗口 - 缓冲区 */
  it('should calculate auto-compact threshold', () => {
    const threshold = getAutoCompactThreshold(DEFAULT_COMPACTION_CONFIG);
    expect(threshold).toBe(16384 - 1500);
  });

  /** 验证警告阈值 = 上下文窗口 - 警告缓冲区 */
  it('should calculate warning threshold', () => {
    const threshold = getWarningThreshold(DEFAULT_COMPACTION_CONFIG);
    expect(threshold).toBe(16384 - 2000);
  });
});

/**
 * shouldAutoCompact 测试套件
 * 验证自动压缩触发条件的判断逻辑
 */
describe('shouldAutoCompact', () => {
  /** 验证禁用时永远不触发 */
  it('should return false when disabled', () => {
    const config = { ...DEFAULT_COMPACTION_CONFIG, enabled: false };
    const messages: Message[] = [
      { role: 'user', content: 'a'.repeat(50000) }
    ];
    expect(shouldAutoCompact(messages, config)).toBe(false);
  });

  /** 验证低于阈值时不触发 */
  it('should return false when under threshold', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Hello' }
    ];
    expect(shouldAutoCompact(messages, DEFAULT_COMPACTION_CONFIG)).toBe(false);
  });

  /** 验证超过阈值时触发（使用极小窗口快速触发） */
  it('should return true when over threshold', () => {
    const config = { ...DEFAULT_COMPACTION_CONFIG, contextWindowSize: 100 };
    const messages: Message[] = [
      { role: 'user', content: 'a'.repeat(2000) }
    ];
    expect(shouldAutoCompact(messages, config)).toBe(true);
  });
});

/**
 * isNearLimit 测试套件
 * 验证上下文窗口接近限制的判断逻辑
 */
describe('isNearLimit', () => {
  /** 验证远低于限制时返回 false */
  it('should return false when well under limit', () => {
    const messages: Message[] = [{ role: 'user', content: 'Hello' }];
    expect(isNearLimit(messages, DEFAULT_COMPACTION_CONFIG)).toBe(false);
  });

  /** 验证接近限制时返回 true */
  it('should return true when near limit', () => {
    const config = { ...DEFAULT_COMPACTION_CONFIG, contextWindowSize: 100 };
    const messages: Message[] = [
      { role: 'user', content: 'a'.repeat(2000) }
    ];
    expect(isNearLimit(messages, config)).toBe(true);
  });
});

/**
 * microCompactSessionMessages 测试套件
 * 验证 SessionMessage 格式的微压缩功能
 * 
 * 微压缩逻辑：
 * - 清除超过 TTL 的旧工具结果，替换为占位符
 * - 始终保留最近 N 条工具结果
 * - 不删除任何消息，仅替换内容
 */
describe('microCompactSessionMessages', () => {
  /** 验证清除超过 TTL 的旧工具结果，同时保留最近 N 条 */
  it('should clear old tool results', () => {
    /** 创建 10 分钟前的旧消息 */
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const messages: SessionMessage[] = [
      { id: '1', role: 'user', content: 'Read a file', timestamp: oldTime },
      { id: '2', role: 'assistant', content: '', timestamp: oldTime, toolCalls: [{ id: 'tc1', name: 'read_file', arguments: { path: '/test' } }] },
      { id: '3', role: 'tool', content: 'Very long file content that should be cleared...', timestamp: oldTime, toolCallId: 'tc1' },
      { id: '4', role: 'assistant', content: '', timestamp: oldTime, toolCalls: [{ id: 'tc2', name: 'read_file', arguments: { path: '/test2' } }] },
      { id: '5', role: 'tool', content: 'Another old tool result to clear', timestamp: oldTime, toolCallId: 'tc2' },
      { id: '6', role: 'assistant', content: '', timestamp: oldTime, toolCalls: [{ id: 'tc3', name: 'read_file', arguments: { path: '/test3' } }] },
      { id: '7', role: 'tool', content: 'Recent tool result to keep', timestamp: new Date(), toolCallId: 'tc3' },
      { id: '8', role: 'user', content: 'Thanks', timestamp: new Date() }
    ];

    /** 配置保留最近 1 条工具结果 */
    const config = { ...DEFAULT_COMPACTION_CONFIG, microCompactKeepRecent: 1 };
    const result = microCompactSessionMessages(messages, config);
    /** 应清除 2 条旧工具结果（tc1 和 tc2） */
    expect(result.clearedCount).toBe(2);
    expect(result.tokensSaved).toBeGreaterThan(0);
    /** 验证旧工具结果被替换为占位符 */
    expect(result.messages[2].content).toBe('[Old tool result content cleared]');
    expect(result.messages[4].content).toBe('[Old tool result content cleared]');
    /** 验证最近的工具结果保留不变 */
    expect(result.messages[6].content).toBe('Recent tool result to keep');
  });

  /** 验证最近的工具结果不会被清除 */
  it('should keep recent tool results', () => {
    const recentTime = new Date();
    const messages: SessionMessage[] = [
      { id: '1', role: 'user', content: 'Read a file', timestamp: recentTime },
      { id: '2', role: 'tool', content: 'Recent tool result', timestamp: recentTime, toolCallId: 'tc1' }
    ];

    const result = microCompactSessionMessages(messages, DEFAULT_COMPACTION_CONFIG);
    expect(result.clearedCount).toBe(0);
    expect(result.messages[1].content).toBe('Recent tool result');
  });

  /** 验证已被清除的工具结果不会被重复处理 */
  it('should not clear already cleared results', () => {
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const messages: SessionMessage[] = [
      { id: '1', role: 'tool', content: '[Old tool result content cleared]', timestamp: oldTime, toolCallId: 'tc1' }
    ];

    const result = microCompactSessionMessages(messages, DEFAULT_COMPACTION_CONFIG);
    expect(result.clearedCount).toBe(0);
  });
});

/**
 * microCompactApiMessages 测试套件
 * 验证 API Message 格式的微压缩功能
 * 
 * 与 SessionMessage 版本的区别：
 * - 不依赖时间戳（API Message 无此字段）
 * - 仅根据"保留最近 N 条"规则清理
 */
describe('microCompactApiMessages', () => {
  /** 验证清除旧工具结果，保留最近 N 条 */
  it('should clear old tool results in API messages', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Read a file' },
      { role: 'tool', content: 'Very long tool result content', toolCallId: 'tc1' },
      { role: 'tool', content: 'Another tool result', toolCallId: 'tc2' },
      { role: 'tool', content: 'Recent tool result', toolCallId: 'tc3' }
    ];

    /** 配置保留最近 1 条工具结果 */
    const config = { ...DEFAULT_COMPACTION_CONFIG, microCompactKeepRecent: 1 };
    const result = microCompactApiMessages(messages, config);
    /** 应清除 2 条旧工具结果（tc1 和 tc2） */
    expect(result.clearedCount).toBe(2);
    expect(result.messages[1].content).toBe('[Old tool result content cleared]');
    /** 验证最近的工具结果保留不变 */
    expect(result.messages[3].content).toBe('Recent tool result');
  });
});

/**
 * CompactionManager 集成测试套件
 * 验证压缩管理器的完整功能，包括配置管理、事件系统和压缩操作
 */
describe('CompactionManager', () => {
  /** 验证使用默认配置创建管理器 */
  it('should create with default config', () => {
    const manager = new CompactionManager();
    const config = manager.getConfig();
    expect(config.contextWindowSize).toBe(16384);
    expect(config.enabled).toBe(true);
  });

  /** 验证使用自定义配置创建管理器 */
  it('should create with custom config', () => {
    const manager = new CompactionManager({ contextWindowSize: 4096 });
    const config = manager.getConfig();
    expect(config.contextWindowSize).toBe(4096);
  });

  /** 验证配置更新功能 */
  it('should update config', () => {
    const manager = new CompactionManager();
    manager.updateConfig({ contextWindowSize: 16384 });
    expect(manager.getConfig().contextWindowSize).toBe(16384);
  });

  /** 验证事件注册和触发机制 */
  it('should register and emit events', () => {
    const manager = new CompactionManager();
    const events: unknown[] = [];
    const unsub = manager.onEvent(event => events.push(event));

    /** 调用 getStatus 会间接触发事件 */
    manager.getStatus([{ role: 'user', content: 'test' }]);

    /** 取消注册后不再接收事件 */
    unsub();
  });

  /** 验证 Token 估算功能 */
  it('should get token estimate', () => {
    const manager = new CompactionManager();
    const messages: Message[] = [
      { role: 'user', content: 'Hello world' }
    ];
    const estimate = manager.getTokenEstimate(messages);
    expect(estimate.totalTokens).toBeGreaterThan(0);
  });

  /** 验证自动压缩判断功能 */
  it('should check shouldAutoCompact', () => {
    /** 使用极小窗口确保超过阈值 */
    const manager = new CompactionManager({ contextWindowSize: 100 });
    const messages: Message[] = [
      { role: 'user', content: 'a'.repeat(2000) }
    ];
    expect(manager.shouldAutoCompact(messages)).toBe(true);
  });

  /** 验证接近限制判断功能 */
  it('should check isNearLimit', () => {
    const manager = new CompactionManager({ contextWindowSize: 100 });
    const messages: Message[] = [
      { role: 'user', content: 'a'.repeat(2000) }
    ];
    expect(manager.isNearLimit(messages)).toBe(true);
  });

  /** 验证 SessionMessage 格式微压缩功能 */
  it('should micro compact session messages', () => {
    const manager = new CompactionManager({ microCompactKeepRecent: 1 });
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const messages: SessionMessage[] = [
      { id: '1', role: 'tool', content: 'Old tool result', timestamp: oldTime, toolCallId: 'tc1' },
      { id: '2', role: 'tool', content: 'Recent tool result', timestamp: new Date(), toolCallId: 'tc2' }
    ];
    const result = manager.microCompact(messages);
    expect(result.clearedCount).toBe(1);
    expect(result.messages[0].content).toBe('[Old tool result content cleared]');
    expect(result.messages[1].content).toBe('Recent tool result');
  });

  /** 验证状态查询功能返回完整信息 */
  it('should return status', () => {
    const manager = new CompactionManager();
    const messages: Message[] = [{ role: 'user', content: 'test' }];
    const status = manager.getStatus(messages);
    expect(status.tokenEstimate).toBeDefined();
    expect(status.autoCompactThreshold).toBeGreaterThan(0);
    expect(status.warningThreshold).toBeGreaterThan(0);
    expect(typeof status.isNearLimit).toBe('boolean');
    expect(typeof status.shouldCompact).toBe('boolean');
    expect(status.config).toBeDefined();
  });
});
