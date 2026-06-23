import React, { memo } from 'react';
import { Box, Text } from 'ink';

export type ToolStatus = 'pending' | 'running' | 'success' | 'error';

interface ToolExecutionProps {
  name: string;
  status: ToolStatus;
  result?: string;
}

export const ToolExecution = memo<ToolExecutionProps>(({ name, status, result }) => {
  const statusIcon = status === 'pending' ? '⏳' : status === 'running' ? '🔧' : status === 'success' ? '✅' : '❌';
  const statusText = status === 'pending' ? 'pending' : status === 'running' ? 'running' : status === 'success' ? 'done' : 'failed';
  const color = status === 'error' ? 'red' : status === 'success' ? 'green' : 'yellow';

  return (
    <Box flexDirection="column" marginLeft={2}>
      <Box flexDirection="row">
        <Text>{statusIcon} </Text>
        <Text color={color} bold>{name}</Text>
        <Text dimColor> ({statusText})</Text>
      </Box>
      {result && status !== 'running' && (
        <Box marginLeft={2}>
          <Text dimColor>{result.length > 200 ? result.substring(0, 200) + '...' : result}</Text>
        </Box>
      )}
    </Box>
  );
});

ToolExecution.displayName = 'ToolExecution';
