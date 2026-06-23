import React, { memo, useMemo } from 'react';
import { Box } from 'ink';
import { AssistantMessage } from './AssistantMessage.js';
import { ToolExecution, ToolStatus } from './ToolExecution.js';
import { UserMessage } from './UserMessage.js';

export interface ChatEntry {
  id: string;
  type: 'user' | 'assistant' | 'tool' | 'system';
  text?: string;
  isStreaming?: boolean;
  toolName?: string;
  toolCallId?: string;
  toolStatus?: ToolStatus;
  toolResult?: string;
}

interface ChatLogProps {
  entries: ChatEntry[];
}

/**
 * 单个聊天条目组件 - 高度优化的 memo
 * 
 * 只在以下情况重渲染：
 * 1. entry 引用变化（新增/删除）
 * 2. text 内容变化（流式输出）
 * 3. toolStatus 变化
 */
const ChatEntryItem = memo<{ entry: ChatEntry }>(({ entry }) => {
  switch (entry.type) {
    case 'user':
      return <UserMessage text={entry.text || ''} />;
    case 'assistant':
      return <AssistantMessage text={entry.text || ''} isStreaming={entry.isStreaming} />;
    case 'tool':
      return <ToolExecution name={entry.toolName || ''} status={entry.toolStatus || 'pending'} result={entry.toolResult} />;
    case 'system':
      return (
        <Box marginLeft={2}>
          {'text' in entry && entry.text}
        </Box>
      );
    default:
      return null;
  }
}, (prevProps, nextProps) => {
  // 自定义比较函数，减少不必要的重渲染
  const prev = prevProps.entry;
  const next = nextProps.entry;

  // 基本类型检查
  if (prev.type !== next.type) return false;
  if (prev.id !== next.id) return false;

  // 文本内容比较（只比较引用和长度，不深入比较字符串）
  if (prev.text !== next.text) return false;

  // 工具状态比较
  if ('toolStatus' in prev && 'toolStatus' in next) {
    if (prev.toolStatus !== next.toolStatus) return false;
  }

  // 流式状态比较
  if (prev.isStreaming !== next.isStreaming) return false;

  // 其他属性浅比较
  if (prev.toolName !== next.toolName) return false;
  if (prev.toolCallId !== next.toolCallId) return false;
  if (prev.toolResult !== next.toolResult) return false;

  return true; // 返回 true 表示不需要更新
});

ChatEntryItem.displayName = 'ChatEntryItem';

/**
 * 聊天日志组件 - 优化版本
 *
 * 关键优化：
 * 1. 使用 useMemo 缓存渲染结果
 * 2. 每个子项都有独立的 memo + shouldComponentUpdate
 * 3. 避免在父组件重渲染时影响子组件
 */
export const ChatLog = memo<ChatLogProps>(({ entries }) => {
  // 使用 useMemo 缓存条目列表，避免不必要的重新创建
  const memoizedEntries = useMemo(
    () => entries,
    [entries] // 只有当 entries 数组引用变化时才重新计算
  );

  return (
    <Box flexDirection="column">
      {memoizedEntries.map(entry => (
        <ChatEntryItem key={entry.id} entry={entry} />
      ))}
    </Box>
  );
});

ChatLog.displayName = 'ChatLog';
