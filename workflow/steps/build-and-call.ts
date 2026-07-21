/**
 * 步骤：build-and-call（Part II Task 19 + 19.6/19.7 旧 6 步文件清理）
 *
 * 重构后 4 步流程的第 2 步：构建提示词 + 检查压缩 + 调用 LLM
 *
 * 职责（合并 build-prompt + check-compact + call-api 三大子阶段）：
 * 1. 通过 ContextBuilderModule 构造上下文（per-anchor 实体选择 + token 预算）
 * 2. 附加 memory/skill sections
 * 3. 估算 token 使用量，必要时自动压缩
 * 4. 调用 AI API（非流式 / 流式），将最终产物保存为 draft_output 实体
 *
 * 边界：
 * - 此步骤为路径内执行步骤（肌肉），不是新锚点
 * - executionLog 记录 LLM 调用耗时（durationMs > 0）
 *
 * 重构说明：
 * - 旧 6 步实现已删除（build-prompt.ts / check-compact.ts / call-api.ts）
 * - 本文件内联原 3 个步骤的核心逻辑
 */

import type { WorkflowContext, StepResult } from '../types.js';
import type { Tool, ChatCompletionResponse } from '../../src/types/api.js';
import type {
  PromptModule, MemoryModule, SkillModule,
  CompactionModule, ApiModule, SessionModule, ToolModule,
} from '../../src/core/module-registry.js';
import type { ContextBuilderModule } from '../../src/core/modules/context-builder-module.js';
import type { DataEntity, Transition } from '../../src/core/anchor/types.js';
import type { PathExecutionRecorderModule } from '../../src/core/modules/path-execution-recorder-module.js';
import {
  buildExchange,
  buildStructuredInput,
} from '../../src/core/anchor/llm-exchange-wrapper.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';

/** 内禀能力名（不是真实工具，路径上的"自身能力"） */
const INTRINSIC_CAPS = new Set(['generate_final_output']);

/**
 * 规格 execution-record-review：将 LLM 响应包装为 StructuredLLMExchange 并推入 recorder
 * - 若 ctx.executionRecord 未设置（无 recorder 接入），静默跳过
 * - 通过 round 计数器确保每轮 LLM 调用都有一条独立记录
 */
function recordLLMCall(
  ctx: WorkflowContext,
  response: ChatCompletionResponse,
  startTimestamp: number,
  expectedOutputType: string,
  tools: Tool[],
): void {
  const recorder = ctx.getModule<PathExecutionRecorderModule>('path-execution-recorder');
  if (!recorder || !ctx.executionRecord) return;

  const round = ctx.executionRecord.llmExchanges.length + 1;
  const input = buildStructuredInput({
    round,
    messages: ctx.messages,
    tools,
    systemPrompt: ctx.messages.find((m) => m.role === 'system')?.content || '',
    expectedOutputType,
    startTimestamp,
  });
  const exchange = buildExchange(round, input, response, startTimestamp);
  recorder.recordLLMExchange(ctx, exchange);
}

/**
 * 阶段 1：构建提示词
 * 通过 ContextBuilderModule 构造上下文，附加 memory/skill sections，组装 messages
 */
async function buildPromptPhase(ctx: WorkflowContext): Promise<StepResult> {
  const prompt = ctx.getModule<PromptModule>('prompt');
  if (!prompt) {
    return { action: 'break', data: { error: 'PromptModule not found' } };
  }

  if (!ctx.anchorContext) {
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  const contextBuilder = ctx.getModule<ContextBuilderModule>('context');
  if (!contextBuilder) {
    return { action: 'break', data: { error: 'ContextBuilderModule not found' } };
  }

  // 理念 14：Transition 承载任务操作字段，若无则使用默认值
  const transition: Transition = ctx.transition ?? {
    from: '',
    to: ctx.anchorContext.anchor.id,
    name: `->${ctx.anchorContext.anchor.id}`,
    action: async (actx) => actx,
    inputEntity: ctx.anchorContext.anchor.inputEntities[0] ?? { type: 'user_input', mustExist: true, description: 'input' },
    outputEntity: { type: 'draft_output', mustExist: false, description: 'draft output' },
    promptTemplate: 'Transform input into draft_output.',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
  };

  // 理念 10：每个锚点拥有各自的用户实体与系统立场实体
  const entities: DataEntity[] = [
    ctx.anchorContext.userEntity,
    ...ctx.anchorContext.getInputEntities(),
    ...ctx.anchorContext.getIntermediateEntities(),
  ];
  const tokenBudget = ctx.contextWindowSize ?? 2048;
  const built = await contextBuilder.buildForAnchor({
    transition,
    anchor: ctx.anchorContext.anchor,
    entities,
    tokenBudget,
    systemStance: ctx.anchorContext.systemStanceEntity,
    basePrompt: ctx.basePrompt,
    model: ctx.model,
    workspaceDir: ctx.workspaceDir,
    language: ctx.language,
    // Part II Task 22 治本 D：传递 EFSM 任务进度
    efsmProgress: ctx.efsmProgress,
  });

  // 附加 memory/skill sections
  const memory = ctx.getModule<MemoryModule>('memory');
  let memorySection = '';
  if (memory && ctx.memoryEnabled === true) {
    try { memorySection = await memory.getManager().buildSystemPromptSection(); } catch { /* ignore */ }
  }
  const skill = ctx.getModule<SkillModule>('skill');
  let skillSection = '';
  if (skill) skillSection = skill.getManager().buildSkillsPrompt();

  const parts = [built.system];
  if (memorySection) parts.push(memorySection);
  if (skillSection) parts.push(skillSection);

  ctx.messages.length = 0;
  ctx.messages.push({ role: 'system', content: parts.join('\n\n') });
  ctx.messages.push(...built.messages);

  // 防止 prefill 错误：llama.cpp 的 enable_thinking 不允许消息列表最后一条是 assistant
  const lastMsg = ctx.messages[ctx.messages.length - 1];
  if (lastMsg && (lastMsg.role === 'assistant' || lastMsg.role === 'tool')) {
    ctx.messages.push({
      role: 'user',
      content: '请根据以上上下文继续执行当前任务。',
    });
  }

  return { action: 'continue' };
}

/**
 * 阶段 2：检查并执行压缩
 * 估算当前消息列表的 token 数，如果超过阈值则触发自动压缩
 */
async function checkCompactPhase(ctx: WorkflowContext): Promise<StepResult> {
  const compaction = ctx.getModule<CompactionModule>('compaction');
  if (!compaction) {
    return { action: 'continue' };
  }

  const manager = compaction.getManager();

  if (!manager.shouldAutoCompact(ctx.messages)) {
    return { action: 'continue' };
  }

  const api = ctx.getModule<ApiModule>('api');
  if (!api) {
    return { action: 'continue' };
  }

  const model = ctx.model || '';
  if (!model) {
    return { action: 'continue' };
  }

  try {
    const apiClient = api.getClient();
    const sessionMsgs = ctx.sessionMessages;
    const result = await manager.autoCompact(
      ctx.messages,
      sessionMsgs,
      apiClient,
      model
    );

    if (result.result) {
      ctx.messages.length = 0;
      ctx.messages.push(...result.apiMessages);
      ctx.sessionMessages = result.sessionMessages;
    }
  } catch {
    // 压缩失败不阻塞流程
  }

  return { action: 'continue' };
}

/**
 * 阶段 3：调用 AI API（支持非流式和流式）
 * 返回 AI 响应内容或工具调用
 */
async function callApiPhase(ctx: WorkflowContext): Promise<StepResult> {
  const api = ctx.getModule<ApiModule>('api');
  const session = ctx.getModule<SessionModule>('session');
  if (!api || !session) {
    return { action: 'break', data: { error: 'Required modules not found' } };
  }
  if (!ctx.anchorContext) {
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  const client = api.getClient();
  const model = ctx.model || '';
  const maxTokens = ctx.maxTokens || 4096;
  const temperature = ctx.temperature || 0.7;

  // 获取所有可用的工具定义
  const toolModule = ctx.getModule<ToolModule>('tools');
  let tools = toolModule ? toolModule.getManager().toApiFormat() : [];

  // 理念 14：transition 指定了 availableTools 时，只传对应工具给 LLM
  if (ctx.transition?.availableTools && ctx.transition.availableTools.length > 0) {
    const realToolNames = ctx.transition.availableTools.filter((n) => !INTRINSIC_CAPS.has(n));
    if (realToolNames.length > 0) {
      const allowed = new Set(realToolNames);
      tools = tools.filter((t: { function?: { name?: string } }) => allowed.has(t.function?.name || ''));
    }
    // 如果 availableTools 只包含内禀能力，保留所有真实工具
  }

  const callStartTs = Date.now();
  const expectedOutputType = ctx.transition?.outputEntity?.type || 'draft_output';

  if (ctx.isStreaming) {
    await callApiStreaming(ctx, client, model, maxTokens, temperature, tools, session);
    // 规格 execution-record-review：流式调用构造合成 response 并记录到 recorder
    const synthResponse: ChatCompletionResponse = {
      id: `stream-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: ctx.fullContent || ctx.assistantContent || '',
          ...(ctx.toolCalls && ctx.toolCalls.length > 0 ? {
            toolCalls: ctx.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function' as const,
              function: { name: tc.function.name, arguments: tc.function.arguments },
            })),
          } : {}),
        },
        finishReason: ((['stop', 'tool_calls', 'length'] as const).includes(ctx.lastFinishReason as 'stop' | 'tool_calls' | 'length')
          ? (ctx.lastFinishReason as 'stop' | 'tool_calls' | 'length')
          : 'stop'),
      }],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
    recordLLMCall(ctx, synthResponse, callStartTs, expectedOutputType, tools);
  } else {
    const response = await callApiNonStreaming(
      ctx, client, model, maxTokens, temperature, tools, session,
    );
    if (response) {
      recordLLMCall(ctx, response, callStartTs, expectedOutputType, tools);
    }
  }

  return { action: 'continue' };
}

/** 流式调用 LLM */
async function callApiStreaming(
  ctx: WorkflowContext,
  client: import('../../src/core/api-client.js').ApiClient,
  model: string,
  maxTokens: number,
  temperature: number,
  tools: Tool[],
  session: SessionModule,
): Promise<void> {
  let fullContent = '';
  const activeToolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  const toolCallsAccum: Array<{ id: string; name: string; arguments: string }> = [];
  let lastFinishReason = '';

  for await (const chunk of client.chatStream({
    messages: ctx.messages,
    model,
    maxTokens,
    temperature,
    tools: tools.length > 0 ? tools : undefined,
  }, ctx.abortSignal)) {
    if (typeof chunk === 'string') {
      fullContent += chunk;
      ctx.onStreamDelta?.(chunk);
    } else if (typeof chunk === 'object' && chunk !== null && 'type' in chunk) {
      const ev = chunk as { type: string; data?: unknown };
      if (ev.type === 'tool_call_start') {
        const data = ev.data as { id?: string; name?: string; index?: number } | undefined;
        const idx = data?.index ?? 0;
        activeToolCalls.set(idx, {
          id: data?.id || `call_${Date.now()}_${idx}`,
          name: data?.name || '',
          arguments: '',
        });
      } else if (ev.type === 'tool_call_delta') {
        const data = ev.data as { arguments?: string; index?: number } | undefined;
        const idx = data?.index ?? 0;
        const tc = activeToolCalls.get(idx);
        if (tc && data?.arguments) {
          tc.arguments += data.arguments;
        }
      } else if (ev.type === 'tool_call_end') {
        const data = ev.data as { index?: number } | undefined;
        const idx = data?.index ?? 0;
        const tc = activeToolCalls.get(idx);
        if (tc) {
          toolCallsAccum.push(tc);
          activeToolCalls.delete(idx);
        }
      } else if (ev.type === 'stream_finish') {
        const finishData = ev.data as { finishReason: string } | undefined;
        lastFinishReason = finishData?.finishReason || '';
      }
    }
  }

  ctx.fullContent = fullContent;
  ctx.lastFinishReason = lastFinishReason;

  if (toolCallsAccum.length > 0) {
    ctx.hasToolCalls = true;
    const parsedToolCalls = [];
    for (const tc of toolCallsAccum) {
      let args: Record<string, unknown> = {};
      try {
        args = tc.arguments ? JSON.parse(tc.arguments) as Record<string, unknown> : {};
      } catch {
        args = { raw: tc.arguments };
      }
      parsedToolCalls.push({
        id: tc.id,
        name: tc.name,
        arguments: args,
      });
    }
    ctx.toolCalls = parsedToolCalls.map(tc => ({
      id: tc.id,
      type: 'function' as const,
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
    }));

    const { createAssistantMessage } = await import('../../src/core/session-manager.js');
    const assistantMsg = createAssistantMessage(fullContent, parsedToolCalls);
    session.getManager().addMessage(assistantMsg);

    if (ctx.anchorContext) {
      const toolCallEntity = createDataEntity({
        type: 'intermediate_data',
        content: {
          role: 'assistant',
          content: fullContent,
          toolCalls: ctx.toolCalls,
        },
        provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
        summary: `Assistant tool call: ${parsedToolCalls.map(tc => tc.name).join(', ')}`,
      });
      ctx.anchorContext.addEntity(toolCallEntity);
    }
  } else {
    ctx.hasToolCalls = false;
    ctx.finalResponse = fullContent;
    ctx.assistantContent = fullContent;

    const { createAssistantMessage } = await import('../../src/core/session-manager.js');
    const assistantMsg = createAssistantMessage(fullContent);
    session.getManager().addMessage(assistantMsg);

    if (ctx.anchorContext) {
      const draftOutput = createDataEntity({
        type: 'draft_output',
        content: fullContent,
        provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
        summary: `Draft output: ${fullContent.slice(0, 100)}`,
      });
      ctx.anchorContext.setOutput(draftOutput);
    }
  }
}

/** 非流式调用 LLM */
async function callApiNonStreaming(
  ctx: WorkflowContext,
  client: import('../../src/core/api-client.js').ApiClient,
  model: string,
  maxTokens: number,
  temperature: number,
  tools: Tool[],
  session: SessionModule,
): Promise<ChatCompletionResponse | null> {
  const response = await client.chat({
    messages: ctx.messages,
    model,
    maxTokens,
    temperature,
    tools: tools.length > 0 ? tools : undefined,
  });

  const choice = response.choices[0];
  if (!choice) {
    throw new Error('No response from model');
  }

  const message = choice.message;
  const hasToolCalls = choice.finishReason === 'tool_calls' && !!message.toolCalls;

  if (hasToolCalls && message.toolCalls) {
    ctx.hasToolCalls = true;
    ctx.toolCalls = message.toolCalls;
    ctx.assistantContent = message.content || '';

    const { createAssistantMessage } = await import('../../src/core/session-manager.js');
    const assistantMsg = createAssistantMessage(
      message.content || '',
      message.toolCalls.map(tc => {
        let args: Record<string, unknown> = {};
        try {
          args = tc.function.arguments ? JSON.parse(tc.function.arguments) as Record<string, unknown> : {};
        } catch {
          args = { raw: tc.function.arguments };
        }
        return {
          id: tc.id,
          name: tc.function.name,
          arguments: args,
        };
      }),
    );
    session.getManager().addMessage(assistantMsg);

    if (ctx.anchorContext) {
      const toolCallEntity = createDataEntity({
        type: 'intermediate_data',
        content: {
          role: 'assistant',
          content: message.content || '',
          toolCalls: message.toolCalls,
        },
        provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
        summary: `Assistant tool call: ${message.toolCalls.map(tc => tc.function.name).join(', ')}`,
      });
      ctx.anchorContext.addEntity(toolCallEntity);
    }
  } else {
    ctx.hasToolCalls = false;
    ctx.finalResponse = message.content || '';
    ctx.assistantContent = ctx.finalResponse;

    const { createAssistantMessage } = await import('../../src/core/session-manager.js');
    const assistantMsg = createAssistantMessage(ctx.finalResponse);
    session.getManager().addMessage(assistantMsg);

    if (ctx.anchorContext) {
      const draftOutput = createDataEntity({
        type: 'draft_output',
        content: ctx.finalResponse,
        provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
        summary: `Draft output: ${ctx.finalResponse.slice(0, 100)}`,
      });
      ctx.anchorContext.setOutput(draftOutput);
    }
  }
  // 规格 execution-record-review：返回 response 供调用方记录到 recorder
  return response;
}

/**
 * build-and-call 主入口（4 步流程的第 2 步）
 *
 * 顺序：
 * 1. buildPromptPhase：构建提示词
 * 2. checkCompactPhase：检查并执行压缩
 * 3. callApiPhase：调用 AI API
 * 4. 记录 executionLog
 */
export async function buildAndCall(ctx: WorkflowContext): Promise<StepResult> {
  const startTs = Date.now();

  // 执行轨迹：步骤入口
  const entryIn = {
    step: 'build-and-call' as const,
    timestamp: startTs,
    input: { messageCount: ctx.messages?.length ?? 0 },
  };
  ctx.executionLog.push(entryIn);

  // v1.4 Part III：emit execution_log_entry 事件（步骤入口）
  ctx.emit?.('execution_log_entry', {
    entry: entryIn,
    currentStepIndex: ctx.executionLog.length - 1,
    totalSteps: ctx.executionLog.length,
  });

  // 阶段 1：构建提示词
  const buildResult = await buildPromptPhase(ctx);
  if (buildResult.action === 'break') {
    return buildResult;
  }

  // 阶段 2：检查并执行压缩
  await checkCompactPhase(ctx);

  // 阶段 3：调用 AI API
  const callResult = await callApiPhase(ctx);

  // 执行轨迹：步骤出口
  const entryOut = {
    step: 'build-and-call' as const,
    timestamp: Date.now(),
    input: { messageCount: ctx.messages?.length ?? 0 },
    output: {
      hasToolCalls: ctx.hasToolCalls,
      finalResponseLength: (ctx.finalResponse || ctx.assistantContent || '').length,
    },
    durationMs: Date.now() - startTs,
  };
  ctx.executionLog.push(entryOut);

  // v1.4 Part III：emit execution_log_entry 事件（步骤出口）
  ctx.emit?.('execution_log_entry', {
    entry: entryOut,
    currentStepIndex: ctx.executionLog.length - 1,
    totalSteps: ctx.executionLog.length,
  });

  return callResult;
}

// 保留旧名称作为 alias
export { buildAndCall as buildPromptAndCall };

export const STEP_NAME = 'build-and-call' as const;

export default buildAndCall;
