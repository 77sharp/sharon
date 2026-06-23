import React, { useState, useEffect, memo } from 'react';
import { Box, Text } from 'ink';

export type SpinnerMode = 'idle' | 'thinking' | 'streaming' | 'tool_running';

interface StatusBarProps {
  mode: SpinnerMode;
  modelName?: string;
}

const THINKING_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export const StatusBar = memo<StatusBarProps>(({ mode, modelName }) => {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (mode === 'idle') return;
    const timer = setInterval(() => {
      setFrame(f => (f + 1) % THINKING_FRAMES.length);
    }, 80);
    return () => clearInterval(timer);
  }, [mode]);

  if (mode === 'idle') {
    return null;
  }

  const spinner = THINKING_FRAMES[frame];
  const label = mode === 'thinking' ? 'Thinking...' : mode === 'streaming' ? 'Writing...' : 'Running tool...';
  const icon = mode === 'thinking' ? '🤔' : mode === 'streaming' ? '✨' : '🔧';

  return (
    <Box marginTop={1}>
      <Text color="yellow">{spinner} </Text>
      <Text>{icon} {label}</Text>
      {modelName && <Text dimColor> [{modelName}]</Text>}
    </Box>
  );
});

StatusBar.displayName = 'StatusBar';
