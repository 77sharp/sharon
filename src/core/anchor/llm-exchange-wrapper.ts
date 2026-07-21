/**
 * LLM 交互结构化包装器（spec execution-record-review）
 *
 * 概念 19：所有模块的上下文要求结构化的输出。
 * LLMExchangeWrapper 将 LLM 的输入（messages / tools / expectedOutputType）
 * 和输出（content / tool_calls / finish_reason / usage）打包为
 * StructuredLLMExchange，并自动触发：
 * - refusal 模式检测（detectRefusal）
 * - 空响应检测
 * - 截断检测（finish_reason='length'）
 *
 * 此模块为工具类，**不**实现 IModule（无生命周期管理需要），
 * 由 PathExecutionRecorderModule / build-and-call 步骤直接调用。
 *
 * @module core/anchor/llm-exchange-wrapper
 */

import { randomUUID } from 'node:crypto';
import type { Message, Tool, ChatCompletionResponse } from '../../types/api.js';
import {
  detectRefusal,
  type StructuredContextMessage,
  type StructuredLLMExchange,
  type StructuredLLMExchangeMeta,
  type StructuredLLMInput,
  type StructuredLLMOutput,
  type StructuredToolCall,
  type StructuredToolOffered,
} from './execution-types.js';

export interface WrapInputParams {
  round: number;
  messages: Message[];
  tools: Tool[];
  systemPrompt: string;
  expectedOutputType: string;
  startTimestamp: number;
}

export interface WrapOutputParams {
  response: ChatCompletionResponse;
  endTimestamp: number;
  /** 传入 startTimestamp 用于计算 latencyMs */
  startTimestamp: number;
}

/**
 * 将 messages 转换为结构化 contextMessages
 * - 提取 role / content
 * - 尝试从 entityRef 注释中提取实体 ID（如果存在）
 */
function wrapContextMessages(messages: Message[]): StructuredContextMessage[] {
  return messages.map((m) => {
    const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    // 提取 entityRef（约定：若 content 包含 [entity:xxx] 标记则提取）
    let entityRef: string | undefined;
    const refMatch = content.match(/\[entity:([a-zA-Z0-9_-]+)\]/);
    if (refMatch) entityRef = refMatch[1];
    return { role: m.role, content, entityRef };
  });
}

/**
 * 将 Tool[] 转换为结构化 toolsOffered
 */
function wrapTools(tools: Tool[]): StructuredToolOffered[] {
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description || '',
    schema: t.function.parameters,
  }));
}

/**
 * 从 ChatCompletionResponse 提取结构化输出
 */
function wrapResponse(
  response: ChatCompletionResponse,
): { output: StructuredLLMOutput; meta: StructuredLLMExchangeMeta } {
  const choice = response.choices?.[0];
  const message = choice?.message;
  const rawContent = message?.content || '';
  const finishReason = (choice?.finishReason || 'stop') as StructuredLLMOutput['finishReason'];

  const toolCallsRequested: StructuredToolCall[] = (message?.toolCalls || []).map((tc) => ({
    name: tc.function.name,
    arguments: (() => {
      try {
        return tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        return tc.function.arguments;
      }
    })(),
    callId: tc.id,
  }));

  // 尝试解析 rawContent 中的 JSON（如果 LLM 返回 JSON 字符串）
  let parsedStructuredOutput: unknown | undefined;
  if (rawContent.trim().startsWith('{') || rawContent.trim().startsWith('[')) {
    try {
      parsedStructuredOutput = JSON.parse(rawContent);
    } catch {
      // 非 JSON 不强制解析
    }
  }

  const output: StructuredLLMOutput = {
    rawContent,
    toolCallsRequested,
    parsedStructuredOutput,
    finishReason,
  };

  // meta 自动检测
  const truncated = finishReason === 'length';
  const emptyResponse = rawContent.trim().length === 0 && toolCallsRequested.length === 0;
  const refusalDetected = !emptyResponse && detectRefusal(rawContent);

  const meta: StructuredLLMExchangeMeta = {
    refusalDetected,
    emptyResponse,
    tokenUsage: {
      prompt: response.usage?.promptTokens || 0,
      completion: response.usage?.completionTokens || 0,
    },
    truncated,
  };

  return { output, meta };
}

/**
 * 包装 LLM 输入为 StructuredLLMInput
 */
export function buildStructuredInput(params: WrapInputParams): StructuredLLMInput {
  return {
    systemPrompt: params.systemPrompt,
    contextMessages: wrapContextMessages(params.messages),
    toolsOffered: wrapTools(params.tools),
    expectedOutputType: params.expectedOutputType,
  };
}

/**
 * 包装 LLM 输出为 StructuredLLMOutput + meta
 */
export function buildStructuredOutput(response: ChatCompletionResponse): {
  output: StructuredLLMOutput;
  meta: StructuredLLMExchangeMeta;
} {
  return wrapResponse(response);
}

/**
 * 构造完整的 StructuredLLMExchange
 * 调用方需提供 round / startTimestamp，函数会填充 latencyMs / exchangeId。
 */
export function buildExchange(
  round: number,
  input: StructuredLLMInput,
  response: ChatCompletionResponse,
  startTimestamp: number,
): StructuredLLMExchange {
  const endTimestamp = Date.now();
  const { output, meta } = wrapResponse(response);
  return {
    exchangeId: `exch_${randomUUID().slice(0, 8)}`,
    round,
    timestamp: startTimestamp,
    latencyMs: endTimestamp - startTimestamp,
    input,
    output,
    meta,
  };
}

/**
 * LLMExchangeWrapper 类
 * 提供面向对象的接口，方便在 recorder 中使用
 */
export class LLMExchangeWrapper {
  /**
   * 包装一次 LLM 调用
   * @param round 轮次（1-based）
   * @param input 结构化输入
   * @param response API 响应
   * @param startTimestamp 调用开始时间戳
   */
  wrap(
    round: number,
    input: StructuredLLMInput,
    response: ChatCompletionResponse,
    startTimestamp: number,
  ): StructuredLLMExchange {
    return buildExchange(round, input, response, startTimestamp);
  }

  /**
   * 构造 LLM 输入的便捷方法
   */
  buildInput(params: WrapInputParams): StructuredLLMInput {
    return buildStructuredInput(params);
  }
}

export default LLMExchangeWrapper;
