import React, { useState, useEffect, useCallback, memo, useRef } from 'react';
import { Box, Text, useInput, useApp, useStdin } from 'ink';
import { ChatLog, ChatEntry } from './ChatLog.js';
import { StatusBar, SpinnerMode } from './StatusBar.js';
import { ToolStatus } from './ToolExecution.js';
import { StreamAssembler } from '../stream-assembler.js';
import { RenderManager } from '../render-manager.js';
import { Agent } from '../../core/agent.js';
import type { AgentEvent } from '../../types/index.js';
import readline from 'node:readline';

interface AppProps {
  agent: Agent;
}

const WelcomeBanner: React.FC<{ agent: Agent }> = ({ agent }) => {
  const memStatus = agent.isMemoryEnabled() ? '✅' : '❌';
  const planStatus = agent.isPlanningEnabled() ? '✅' : '❌';
  const compactStatus = agent.isCompactionEnabled() ? '✅' : '❌';

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color="green" bold>╔══════════════════════════════════════════════╗</Text>
      <Text color="green" bold>║           Sharon - AI Assistant            ║</Text>
      <Text color="green" bold>║     Powered by llama.cpp Server (TUI)       ║</Text>
      <Text color="green" bold>╚══════════════════════════════════════════════╝</Text>
      <Box marginTop={1}>
        <Text dimColor>Memory: {memStatus}  Planning: {planStatus}  Compaction: {compactStatus}</Text>
      </Box>
      <Text dimColor>Type your message and press Enter to chat.</Text>
      <Text dimColor>Type /help for available commands.</Text>
    </Box>
  );
};

export const App: React.FC<AppProps> = ({ agent }) => {
  const { exit } = useApp();
  const { isRawModeSupported } = useStdin();

  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [spinnerMode, setSpinnerMode] = useState<SpinnerMode>('idle');
  const [isProcessing, setIsProcessing] = useState(false);
  const [commandOutput, setCommandOutput] = useState<string | null>(null);
  const [showWelcome, setShowWelcome] = useState(true);
  const [inputBuffer, setInputBuffer] = useState('');

  // 渲染管理器 - 协调 Ink 和原生终端输出
  const renderManager = useRef(new RenderManager('✨ Sharon: '));
  
  const streamAssembler = useRef(new StreamAssembler());
  const streamRunCounter = useRef(0);
  const isRunning = useRef(true);
  
  // 使用 ref 跟踪最新状态，避免闭包中的过期值
  const spinnerModeRef = useRef<SpinnerMode>('idle');

  const addEntry = useCallback((entry: ChatEntry) => {
    setEntries(prev => [...prev, entry]);
  }, []);

  useEffect(() => {
    const unsubscribe = agent.onEvent((event: AgentEvent) => {
      switch (event.type) {
        case 'thinking':
          streamRunCounter.current++;
          if (spinnerModeRef.current !== 'thinking') {
            spinnerModeRef.current = 'thinking';
            setSpinnerMode('thinking');
            
            // 初始化原生流式输出区域
            renderManager.current.startStreaming();
          }
          break;

        case 'stream_delta': {
          const data = event.data as { text: string };
          const displayText = streamAssembler.current.ingestDelta(`run-${streamRunCounter.current}`, data.text);
          
          if (displayText !== null) {
            // 🔑 关键改进：直接写入终端，不经过 React 状态！
            renderManager.current.updateStreamText(displayText);
          }
          
          if (spinnerModeRef.current !== 'streaming') {
            spinnerModeRef.current = 'streaming';
            setSpinnerMode('streaming');
          }
          break;
        }

        case 'stream_end': {
          const data = event.data as { hasToolCalls: boolean; fullContent: string; finishReason?: string | null };
          const finalText = streamAssembler.current.finalize(`run-${streamRunCounter.current}`, data.hasToolCalls, data.fullContent, data.finishReason);

          if (data.hasToolCalls) {
            // 工具调用场景：清理原生输出
            renderManager.current.clearStreamArea();
          } else {
            // 正常结束：将最终文本添加到历史消息
            const textToAdd = finalText !== null ? finalText : data.fullContent;
            
            // 先结束原生流式输出
            renderManager.current.endStreaming(textToAdd);
            
            // 清理原生输出区域（内容已移交 Ink 管理）
            setTimeout(() => {
              renderManager.current.clearStreamArea();
              
              if (textToAdd) {
                addEntry({
                  id: `assistant-${Date.now()}`,
                  type: 'assistant',
                  text: textToAdd,
                });
              } else if (data.fullContent.length > 0) {
                addEntry({
                  id: `system-warn-${Date.now()}`,
                  type: 'system',
                  text: '⚠️ The model only generated internal reasoning without a visible response. Try asking again or use a different model.',
                });
              }
            }, 100); // 小延迟让用户看到最终文本
          }

          if (data.finishReason === 'length') {
            addEntry({
              id: `system-warn-${Date.now()}`,
              type: 'system',
              text: '⚠️ Response truncated (hit max token limit). Type "continue" or use /model to check settings.',
            });
          }
          break;
        }

        case 'tool_call': {
          const toolData = event.data as { id?: string; name: string; arguments: string } | Array<{ id?: string; name: string; arguments: string }>;
          const calls = Array.isArray(toolData) ? toolData : [toolData];
          for (const call of calls) {
            addEntry({
              id: call.id || `tool-${call.name}-${Date.now()}`,
              type: 'tool',
              toolName: call.name,
              toolCallId: call.id,
              toolStatus: 'running' as ToolStatus,
            });
          }
          spinnerModeRef.current = 'tool_running';
          setSpinnerMode('tool_running');
          break;
        }

        case 'tool_result': {
          const resultData = event.data as { id?: string; name: string; success: boolean; result: string };
          setEntries(prev => {
            let idx: number;
            if (resultData.id) {
              idx = prev.findIndex(e => e.toolCallId === resultData.id);
            } else {
              idx = [...prev].reverse().findIndex(
                e => e.type === 'tool' && e.toolName === resultData.name && e.toolStatus === 'running'
              );
              if (idx !== -1) {
                idx = prev.length - 1 - idx;
              }
            }
            if (idx === -1) return prev;
            const updated = [...prev];
            updated[idx] = {
              ...updated[idx],
              toolStatus: resultData.success ? ('success' as ToolStatus) : ('error' as ToolStatus),
              toolResult: resultData.result,
            };
            return updated;
          });
          break;
        }

        case 'error': {
          const errorMsg = typeof event.data === 'string' ? event.data : String(event.data);
          renderManager.current.clearStreamArea();
          addEntry({
            id: `system-error-${Date.now()}`,
            type: 'system',
            text: `❌ Error: ${errorMsg}`,
          });
          break;
        }

        case 'done':
          spinnerModeRef.current = 'idle';
          setSpinnerMode('idle');
          setIsProcessing(false);
          break;
      }
    });

    return unsubscribe;
  }, [agent, addEntry]);

  const processSlashCommand = useCallback(async (input: string): Promise<string | null> => {
    const [command, ...args] = input.slice(1).split(/\s+/);

    switch (command.toLowerCase()) {
      case 'help':
      case '?':
        return `Available Commands:
  /help, /?     - Show this help message
  /clear       - Clear the current conversation history
  /reset       - Reset the entire session
  /tools       - List all available tools
  /model       - Show the current model in use
  /model list  - List available models on the server
  /model switch <name> - Switch to a different model
  /memory      - Show memory status
  /memory on   - Enable memory system
  /memory off  - Disable memory system
  /memory list - List memory files
  /memory search <query> - Search memories
  /tasks       - Show task list
  /tasks on    - Enable planning system
  /tasks off   - Disable planning system
  /tasks clear - Clear all tasks
  /compact     - Compress conversation to save context space
  /compact on  - Enable auto-compaction
  /compact off - Disable auto-compaction
  /compact status - Show compaction status
  /context     - Show current context/token usage
  /abort       - Abort current operation
  /quit, /q    - Exit Sharon`;

      case 'clear':
        agent.clearSession();
        setEntries([]);
        renderManager.current.clearStreamArea();
        return '✅ Conversation cleared.';

      case 'reset':
        agent.resetSession();
        setEntries([]);
        renderManager.current.clearStreamArea();
        return '✅ Session reset.';

      case 'tools': {
        const tools = agent.getTools().getAll();
        if (tools.length === 0) return 'No tools available.';
        const lines = tools.map(t => `  🔧 ${t.name}\n     ${t.description}`);
        return `Available Tools:\n\n${lines.join('\n\n')}`;
      }

      case 'model':
        return await handleModelCommand(args);

      case 'memory':
        return await handleMemoryCommand(args);

      case 'tasks':
      case 'task':
        return await handleTaskCommand(args);

      case 'compact':
        return await handleCompactCommand(args);

      case 'context':
        return handleContextCommand();

      case 'abort':
        if (agent.isAgentRunning()) {
          agent.abort();
          renderManager.current.clearStreamArea();
          return '⚠️ Operation aborted.';
        }
        return 'No operation in progress.';

      case 'quit':
      case 'exit':
      case 'q':
        isRunning.current = false;
        exit();
        return null;

      default:
        return `Unknown command: /${command}. Type /help for available commands.`;
    }
  }, [agent, exit, addEntry]);

  const handleModelCommand = async (args: string[]): Promise<string> => {
    const subCmd = (args[0] || '').toLowerCase();

    switch (subCmd) {
      case '':
        return `Current model: ${agent.getConfig().defaultModel}`;

      case 'list': {
        try {
          const models = await agent.getAvailableModels();
          if (models.length === 0) return 'No models available on the server.';
          const currentModel = agent.getConfig().defaultModel;
          const lines = models.map(m => {
            const marker = m.id === currentModel ? ' ← current' : '';
            return `  📦 ${m.id}${marker}`;
          });
          return `Available Models:\n\n${lines.join('\n')}`;
        } catch (error) {
          return `❌ Failed to list models: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      case 'switch': {
        const modelName = args.slice(1).join(' ');
        if (!modelName) return 'Usage: /model switch <model-name>';
        try {
          const oldModel = agent.getConfig().defaultModel;
          await agent.switchModel(modelName);
          return `✅ Model switched: ${oldModel} → ${modelName}`;
        } catch (error) {
          return `❌ Failed to switch model: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      default:
        return `Unknown model sub-command: ${subCmd}\nUsage: /model [list|switch <model-name>]`;
    }
  };

  const handleMemoryCommand = async (args: string[]): Promise<string> => {
    const subCmd = (args[0] || '').toLowerCase();

    switch (subCmd) {
      case '':
      case 'status': {
        const enabled = agent.isMemoryEnabled();
        const memory = agent.getMemory();
        const config = memory.getConfig();
        let statusText = `Memory System: ${enabled ? '✅ Enabled' : '❌ Disabled'}\nMemory Directory: ${config.memoryDir}`;
        try {
          const status = await memory.getStatus();
          statusText += `\nInitialized: ${status.initialized ? 'Yes' : 'No'}`;
          statusText += `\nMemory Files: ${status.dailyNoteCount + (status.entrypointExists ? 1 : 0)}`;
        } catch {
          statusText += '\nMemory Files: (unable to read)';
        }
        return statusText;
      }

      case 'on':
        agent.enableMemory();
        return '✅ Memory system enabled.';

      case 'off':
        agent.disableMemory();
        return '✅ Memory system disabled.';

      case 'list': {
        try {
          const files = await agent.getMemory().listFiles();
          if (files.length === 0) return 'No memory files found.';
          const lines = files.map(f => {
            const size = f.size < 1024 ? `${f.size} B` : `${(f.size / 1024).toFixed(1)} KB`;
            return `  📄 ${f.path} (${size})`;
          });
          return `Memory Files:\n\n${lines.join('\n')}`;
        } catch (error) {
          return `Failed to list memory files: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      case 'search': {
        const query = args.slice(1).join(' ');
        if (!query) return 'Usage: /memory search <query>';
        try {
          const results = await agent.getMemory().search(query);
          if (results.length === 0) return 'No matching memories found.';
          const lines = results.map(r => {
            const typeTag = r.type ? `[${r.type}]` : '';
            return `  ${typeTag} ${r.filePath} (score: ${r.score.toFixed(2)})\n    ${r.snippet.split('\n')[0]}`;
          });
          return `Found ${results.length} result(s):\n\n${lines.join('\n')}`;
        } catch (error) {
          return `Search failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      default:
        return `Unknown memory sub-command: ${subCmd}\nUsage: /memory [status|on|off|list|search <query>]`;
    }
  };

  const handleTaskCommand = async (args: string[]): Promise<string> => {
    const subCmd = (args[0] || '').toLowerCase();

    switch (subCmd) {
      case '':
      case 'list':
        return agent.getTaskSummary();

      case 'on':
        agent.enablePlanning();
        return '✅ Planning system enabled.';

      case 'off':
        agent.disablePlanning();
        return '✅ Planning system disabled.';

      case 'clear': {
        const tasks = agent.getTasks().list();
        for (const t of tasks) {
          agent.getTasks().remove(t.id);
        }
        return '✅ All tasks cleared.';
      }

      default:
        return `Unknown task sub-command: ${subCmd}\nUsage: /tasks [list|on|off|clear]`;
    }
  };

  const handleCompactCommand = async (args: string[]): Promise<string> => {
    const subCmd = (args[0] || '').toLowerCase();

    switch (subCmd) {
      case '':
      case 'now': {
        try {
          const customInstructions = args.length > 1 ? args.slice(1).join(' ') : undefined;
          const result = await agent.compact(customInstructions);
          return `✅ Compaction complete:\n   Strategy: ${result.strategy}\n   Tokens: ${result.tokensBefore} → ${result.tokensAfter} (saved ${result.tokensSaved})\n   Messages: kept ${result.messagesKept}, removed ${result.messagesRemoved}`;
        } catch (error) {
          return `❌ Compaction failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      case 'on':
        agent.enableCompaction();
        return '✅ Auto-compaction enabled.';

      case 'off':
        agent.disableCompaction();
        return '✅ Auto-compaction disabled.';

      case 'status': {
        const status = agent.getCompactionStatus();
        const estimate = status.tokenEstimate;
        let text = `Compaction Status:\n  Enabled: ${agent.isCompactionEnabled() ? '✅' : '❌'}`;
        text += `\n  Context Window: ${status.config.contextWindowSize} tokens`;
        text += `\n  Auto-compact Threshold: ${status.autoCompactThreshold} tokens`;
        text += `\n  Current Usage: ${estimate.totalTokens} tokens (${estimate.percentUsed}%)`;
        text += `\n  Near Limit: ${status.isNearLimit ? '⚠️ Yes' : '✅ No'}`;
        text += `\n  Should Compact: ${status.shouldCompact ? '⚠️ Yes' : '✅ No'}`;
        if (status.lastCompactTime > 0) {
          const ago = Math.round((Date.now() - status.lastCompactTime) / 1000);
          text += `\n  Last Compact: ${ago}s ago`;
        }
        return text;
      }

      default:
        return `Unknown compact sub-command: ${subCmd}\nUsage: /compact [now|on|off|status]`;
    }
  };

  const handleContextCommand = (): string => {
    const status = agent.getCompactionStatus();
    const estimate = status.tokenEstimate;
    const barWidth = 30;
    const usedWidth = Math.min(barWidth, Math.round((estimate.percentUsed / 100) * barWidth));
    const bar = '█'.repeat(usedWidth) + '░'.repeat(barWidth - usedWidth);

    let text = `Context Usage:\n  [${bar}] ${estimate.percentUsed}%`;
    text += `\n  Total Tokens: ~${estimate.totalTokens} / ${status.config.contextWindowSize}`;
    text += `\n  System Prompt: ~${estimate.systemPromptTokens} tokens`;
    text += `\n  Tool Results: ~${estimate.toolResultTokens} tokens`;
    text += `\n  Auto-compact at: ~${status.autoCompactThreshold} tokens`;

    if (status.isNearLimit) {
      text += '\n  ⚠️  Context is near the limit. Consider using /compact.';
    } else if (status.shouldCompact) {
      text += '\n  🔴 Context exceeds auto-compact threshold!';
    } else {
      text += '\n  ✅ Context usage is healthy.';
    }
    return text;
  };

  const handleSubmit = useCallback(async (input: string) => {
    if (showWelcome) setShowWelcome(false);
    setCommandOutput(null);

    if (input.startsWith('/')) {
      if (input.toLowerCase() === '/quit' || input.toLowerCase() === '/exit' || input.toLowerCase() === '/q') {
        isRunning.current = false;
        exit();
        return;
      }

      const result = await processSlashCommand(input);
      if (result !== null) {
        setCommandOutput(result);
      }
      return;
    }

    if (isProcessing || agent.isAgentRunning()) {
      setCommandOutput('⏳ Please wait for the current response... (or type /abort to cancel)');
      return;
    }

    addEntry({
      id: `user-${Date.now()}`,
      type: 'user',
      text: input,
    });

    setIsProcessing(true);
    streamAssembler.current.clear(`run-${streamRunCounter.current}`);

    try {
      for await (const _ of agent.sendMessageStream(input)) {
      }
    } catch (error) {
      renderManager.current.clearStreamArea();
      addEntry({
        id: `system-error-${Date.now()}`,
        type: 'system',
        text: `❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      });
      setIsProcessing(false);
      spinnerModeRef.current = 'idle';
      setSpinnerMode('idle');
    }
  }, [agent, isProcessing, showWelcome, exit, processSlashCommand, addEntry]);

  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;

  useEffect(() => {
    if (!isRawModeSupported) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stderr,
      });

      const prompt = () => {
        rl.question('👤 You: ', (answer) => {
          const input = answer.trim();
          if (input) {
            handleSubmitRef.current(input);
          }
          if (isRunning.current) prompt();
        });
      };

      prompt();

      return () => {
        isRunning.current = false;
        rl.close();
      };
    }
  }, [isRawModeSupported]);

  useInput((char, key) => {
    if (!isRawModeSupported) return;

    if (key.return) {
      if (inputBuffer.trim()) {
        handleSubmitRef.current(inputBuffer.trim());
      }
      setInputBuffer('');
    } else if (key.backspace) {
      setInputBuffer(prev => prev.slice(0, -1));
    } else if (key.escape) {
      setInputBuffer('');
    } else if (key.ctrl && char === 'c') {
      if (agent.isAgentRunning()) {
        agent.abort();
      } else {
        isRunning.current = false;
        exit();
      }
    } else if (!key.ctrl && !key.meta) {
      setInputBuffer(prev => prev + char);
    }
  });

  return (
    <Box flexDirection="column">
      {showWelcome && <WelcomeBanner agent={agent} />}
      <ChatLog entries={entries} />
      {/* 流式输出现在由 NativeStreamOutput 直接管理，不经过 React */}
      <StatusBar mode={spinnerMode} modelName={agent.getConfig().defaultModel} />
      {commandOutput && (
        <Box marginLeft={2} marginTop={1}>
          <Text>{commandOutput}</Text>
        </Box>
      )}
      {spinnerMode === 'idle' && !isProcessing && (
        <Box>
          <Text color="cyan" bold>👤 You: </Text>
          <Text>{inputBuffer}</Text>
          <Text dimColor>▊</Text>
        </Box>
      )}
    </Box>
  );
};
