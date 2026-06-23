import React, { memo } from 'react';
import { Box, Text } from 'ink';

interface UserMessageProps {
  text: string;
}

export const UserMessage = memo<UserMessageProps>(({ text }) => {
  return (
    <Box flexDirection="row">
      <Box minWidth={2}>
        <Text color="cyan">👤</Text>
      </Box>
      <Text>
        <Text color="cyan" bold>You: </Text>
        <Text>{text}</Text>
      </Text>
    </Box>
  );
});

UserMessage.displayName = 'UserMessage';
