import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';

interface InputAreaProps {
  onSubmit: (input: string) => void;
  isActive: boolean;
  placeholder?: string;
}

export const InputArea: React.FC<InputAreaProps> = ({ onSubmit, isActive, placeholder: _placeholder = 'Type a message...' }) => {
  const [input, setInput] = useState('');

  useInput((char, key) => {
    if (!isActive) return;

    if (key.return) {
      if (input.trim()) {
        onSubmit(input.trim());
        setInput('');
      }
    } else if (key.backspace) {
      setInput(prev => prev.slice(0, -1));
    } else if (key.escape) {
      setInput('');
    } else if (!key.ctrl && !key.meta) {
      setInput(prev => prev + char);
    }
  });

  if (!isActive) return null;

  return (
    <Box>
      <Text color="cyan" bold>👤 You: </Text>
      <Text>{input}</Text>
      <Text dimColor>▊</Text>
    </Box>
  );
};
