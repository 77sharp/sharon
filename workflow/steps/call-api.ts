/**
 * 步骤：调用 AI API
 * 支持非流式和流式两种模式，返回 AI 响应内容或工具调用
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type { ApiModule, SessionModule } from '../../src/core/module-registry.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';

export async function callApi(ctx: WorkflowContext): Promise<StepResult> {
  const api = ctx.getModule<ApiModule>('api');
  const session = ctx.getModule<SessionModule>('session');
  if (!api || !session) {
    return { action: 'break', data: { error: 'Required modules not found' } };
  }

  const client = api.getClient();
  const model = ctx.metadata.model as string || '';
  const maxTokens = (ctx.metadata.maxTokens as number) || 4096;
  const temperature = (ctx.metadata.temperature as number) || 0.7;

  // 获取所有可用的工具定义
  const toolModule = ctx.getModule<import('../../src/core/module-registry.js').ToolModule>('tools');
  const tools = toolModule ? toolModule.getManager().toApiFormat() : [];

  if (ctx.isStreaming) {
    // ===== 流式模式 =====
    let fullContent = '';
    const activeToolCalls = new Map<number, { id: string; name: string; arguments: string }>();
    const toolCallsAccum: Array<{ id: string; name: string; arguments: string }> = [];
    let lastFinishReason = '';

    for await (const chunk of client.chatStream({
      messages: ctx.messages,
      model,
      maxTokens,
      temperature,
      tools: tools.length > 0 ? tools : undefined
    }, ctx.abortSignal)) {
      if (typeof chunk === 'string') {
        fullContent += chunk;
        const onStreamDelta = ctx.metadata.onStreamDelta as ((text: string) => void) | undefined;
        onStreamDelta?.(chunk);
      } else if (typeof chunk === 'object' && chunk !== null && 'type' in chunk) {
        const ev = chunk as { type: string; data?: unknown };
        if (ev.type === 'tool_call_start') {
          const data = ev.data as { id?: string; name?: string; index?: number } | undefined;
          const idx = data?.index ?? 0;
          activeToolCalls.set(idx, {
            id: data?.id || `call_${Date.now()}_${idx}`,
            name: data?.name || '',
            arguments: ''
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

    ctx.metadata.fullContent = fullContent;
    ctx.metadata.lastFinishReason = lastFinishReason;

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
          arguments: args
        });
      }
      ctx.metadata.toolCalls = parsedToolCalls.map(tc => ({
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
      }));

      const { createAssistantMessage } = await import('../../src/core/session-manager.js');
      const assistantMsg = createAssistantMessage(fullContent, parsedToolCalls);
      session.getManager().addMessage(assistantMsg);

      // 单锚点模式：记录助手工具调用意图为中间实体
      if (ctx.anchorContext) {
        const toolCallEntity = createDataEntity({
          type: 'intermediate_data',
          content: {
            role: 'assistant',
            content: fullContent,
            toolCalls: ctx.metadata.toolCalls,
          },
          provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
          summary: `Assistant tool call: ${parsedToolCalls.map(tc => tc.name).join(', ')}`,
        });
        ctx.anchorContext.addEntity(toolCallEntity);
      }
    } else {
      ctx.hasToolCalls = false;
      ctx.finalResponse = fullContent;
      ctx.metadata.assistantContent = fullContent;

      const { createAssistantMessage } = await import('../../src/core/session-manager.js');
      const assistantMsg = createAssistantMessage(fullContent);
      session.getManager().addMessage(assistantMsg);

      // 单锚点模式：将最终回复保存为 draft_output 输出实体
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

  } else {
    // ===== 非流式模式 =====
    const response = await client.chat({
      messages: ctx.messages,
      model,
      maxTokens,
      temperature,
      tools: tools.length > 0 ? tools : undefined
    });

    const choice = response.choices[0];
    if (!choice) {
      return { action: 'break', data: { error: 'No response from model' } };
    }

    const message = choice.message;
    const hasToolCalls = choice.finishReason === 'tool_calls' && !!message.toolCalls;

    if (hasToolCalls && message.toolCalls) {
      ctx.hasToolCalls = true;
      ctx.metadata.toolCalls = message.toolCalls;
      ctx.metadata.assistantContent = message.content || '';

      // 将带工具调用的助手消息加入会话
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
            arguments: args
          };
        })
      );
      session.getManager().addMessage(assistantMsg);

      // 单锚点模式：记录助手工具调用意图为中间实体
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
      ctx.metadata.assistantContent = ctx.finalResponse;

      // 将普通文本回复加入会话
      const { createAssistantMessage } = await import('../../src/core/session-manager.js');
      const assistantMsg = createAssistantMessage(ctx.finalResponse);
      session.getManager().addMessage(assistantMsg);

      // 单锚点模式：将最终回复保存为 draft_output 输出实体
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
  }

  return { action: 'continue' };
}
