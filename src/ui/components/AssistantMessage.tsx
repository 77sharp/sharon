import React, { memo, useRef, useEffect, useState } from 'react';
import { Box, Text } from 'ink';

interface AssistantMessageProps {
  text: string;
  isStreaming?: boolean;
}

/**
 * 优化的助手消息组件
 * 
 * 关键优化点：
 * 1. 使用 React.memo 避免不必要的重渲染
 * 2. 文本变化时保持布局稳定（不改变外部容器尺寸）
 */
export const AssistantMessage = memo<AssistantMessageProps>(({ text, isStreaming = false }) => {
  if (!text) return null;

  return (
    <Box flexDirection="row" marginTop={0}>
      <Box minWidth={2}>
        <Text color="magenta">✨</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1}>
        <Text color="magenta" bold>Sharon:</Text>
        <Text>{text}{isStreaming ? '▊' : ''}</Text>
      </Box>
    </Box>
  );
});

AssistantMessage.displayName = 'AssistantMessage';
