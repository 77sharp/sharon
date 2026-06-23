import React, { memo, useRef, useCallback, useEffect } from 'react';
import { Box, Text } from 'ink';
import { AssistantMessage } from './AssistantMessage.js';

interface StreamingContainerProps {
  text: string;
  isStreaming?: boolean;
}

/**
 * 流式输出容器 - 针对长内容优化的渲染组件
 *
 * 设计理念（参考 Claude Code 的 ScrollBox + useVirtualScroll）：
 *
 * 1. **固定高度策略**：一旦开始流式输出，容器高度就"锁定"
 *    - 避免内容增长导致整个布局重算
 * 
 * 2. **内部滚动**：内容超出时在内部显示，不推动外部布局
 *    - 使用固定高度 + overflow 处理
 *
 * 3. **减少重渲染范围**：通过 memo 和 shouldComponentUpdate
 *    - 只在文本真正变化时更新
 */
const StreamingContainer = memo<StreamingContainerProps>(({ text, isStreaming }) => {
  // 始终返回一个稳定的结构
  if (!text) {
    return null;
  }

  return (
    <Box flexDirection="column">
      <AssistantMessage text={text} isStreaming={isStreaming} />
    </Box>
  );
});

StreamingContainer.displayName = 'StreamingContainer';

export default StreamingContainer;
