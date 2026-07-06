/**
 * API 客户端模块
 * 封装与 llama.cpp 服务器的所有 HTTP 交互
 * 支持 OpenAI API 兼容格式的聊天补全、模型管理等功能
 * 
 * @module core/api-client
 */

import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ModelListResponse,
  ServerStatus,
  Message
} from '../types/api.js';

function toSnakeCase(str: string): string {
  return str.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
}

function toCamelCase(str: string): string {
  return str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function transformKeys(obj: unknown, transformer: (key: string) => string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(item => transformKeys(item, transformer));
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    result[transformer(key)] = transformKeys(value, transformer);
  }
  return result;
}

function toApiFormat(obj: unknown): unknown {
  return transformKeys(obj, toSnakeCase);
}

function fromApiFormat(obj: unknown): unknown {
  return transformKeys(obj, toCamelCase);
}

/**
 * API 客户端类
 * 提供与 llama.cpp 服务器通信的所有方法
 * 
 * @example
 * ```typescript
 * const client = new ApiClient('http://localhost:7333');
 * const response = await client.chat({ messages, model: 'test' });
 * ```
 */
export class ApiClient {
  /** API 服务器基础 URL（不含尾部斜杠） */
  private baseUrl: string;

  /** OpenAI 兼容的聊天/模型端点基础 URL */
  private chatBaseUrl: string;

  /**
   * 创建 API 客户端实例
   * @param baseUrl - API 服务器地址，默认为 http://localhost:7333
   */
  constructor(baseUrl: string = 'http://localhost:7333') {
    // 移除末尾斜杠以保持 URL 一致性
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.chatBaseUrl = this.baseUrl;
  }

  /**
   * 解析聊天端点 URL
   * 如果状态接口返回了 llamaPort，则使用对应的 llama-server 地址
   */
  private resolveChatBaseUrl(status: ServerStatus): void {
    if (status.llamaPort) {
      const host = status.llamaHost || 'localhost';
      this.chatBaseUrl = `http://${host}:${status.llamaPort}`;
    }
  }

  /**
   * 获取服务器运行状态
   * 检查服务器是否正常运行以及当前加载的模型
   * @returns 包含运行状态和当前模型信息的服务器状态对象
   * @throws 当请求失败时抛出错误
   * 
   * @example
   * ```typescript
   * const status = await client.getStatus();
   * console.log(status.running); // true/false
   * console.log(status.model);   // 当前模型名称
   * ```
   */
  async getStatus(): Promise<ServerStatus> {
    const response = await fetch(`${this.baseUrl}/api/status`);
    if (!response.ok) {
      throw new Error(`Failed to get status: ${response.status}`);
    }
    const status = (await response.json()) as ServerStatus;
    this.resolveChatBaseUrl(status);
    return status;
  }

  /**
   * 获取可用模型列表
   * 查询服务器支持的所有模型
   * @returns 包含模型信息数组的响应对象
   * @throws 当请求失败时抛出错误
   * 
   * @example
   * ```typescript
   * const models = await client.getModels();
   * models.data.forEach(model => {
   *   console.log(model.id);
   * });
   * ```
   */
  async getModels(): Promise<ModelListResponse> {
    const response = await fetch(`${this.chatBaseUrl}/v1/models`);
    if (!response.ok) {
      throw new Error(`Failed to get models: ${response.status}`);
    }
    return fromApiFormat(await response.json()) as ModelListResponse;
  }

  /**
   * 切换当前使用的模型
   * 动态切换服务器加载的模型（热切换）
   * @param modelName - 要切换到的目标模型名称
   * @throws 当切换失败时抛出错误
   * 
   * @example
   * ```typescript
   * await client.switchModel('llama-2-7b');
   * ```
   */
  async switchModel(modelName: string): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelName })
    });
    if (!response.ok) {
      throw new Error(`Failed to switch model: ${response.status}`);
    }
  }

  /**
   * 发送非流式聊天补全请求
   * 同步等待完整响应后返回
   * @param request - 聊天补全请求参数
   * @returns 完整的聊天补全响应，包含生成的消息和使用统计
   * @throws 当 API 返回错误时抛出包含错误信息的异常
   * 
   * @example
   * ```typescript
   * const response = await client.chat({
   *   messages: [{ role: 'user', content: '你好' }],
   *   model: 'test-model',
   *   maxTokens: 1000
   * });
   * console.log(response.choices[0].message.content);
   * ```
   */
  async chat(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const apiRequest = toApiFormat({
      ...request,
      stream: false
    });

    const response = await fetch(`${this.chatBaseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(apiRequest)
    });

    if (!response.ok) {
      const error = await response.json() as { error?: { message?: string } };
      throw new Error(error.error?.message || `API error: ${response.status}`);
    }

    const rawData = await response.json();
    return fromApiFormat(rawData) as ChatCompletionResponse;
  }

  /**
   * 发送流式聊天补全请求
   * 使用异步生成器逐块返回生成的内容，适合实时显示
   * 基于 SSE (Server-Sent Events) 协议实现流式传输
   * 
   * @param request - 聊天补全请求参数
   * @returns 异步生成器，逐步 yield 文本内容片段
   * @throws 当请求失败或响应体不可读时抛出错误
   * 
   * @example
   * ```typescript
   * for await (const chunk of client.chatStream({ messages })) {
   *   process.stdout.write(chunk);  // 实时输出
   * }
   * ```
   */
  async *chatStream(
    request: ChatCompletionRequest,
    abortSignal?: AbortSignal
  ): AsyncGenerator<string | { type: string; data: unknown }, void, unknown> {
    const apiRequest = toApiFormat({
      ...request,
      stream: true
    });

    const response = await fetch(`${this.chatBaseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(apiRequest),
      signal: abortSignal
    });

    if (!response.ok) {
      let message = `API error: ${response.status}`;
      try {
        const error = await response.json() as { error?: { message?: string } };
        if (error.error?.message) {
          message = error.error.message;
        }
      } catch {
        // 响应体不是 JSON，使用默认错误信息
      }
      throw new Error(message);
    }

    // 获取响应体的可读流
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('No response body');
    }

    // 如果请求已被取消，立即释放 reader
    if (abortSignal?.aborted) {
      reader.releaseLock();
      throw new Error('Request was aborted');
    }

    // 使用 TextDecoder 解码二进制数据
    const decoder = new TextDecoder();

    // 缓冲区用于处理跨块的数据片段
    let buffer = '';
    const activeToolCallIndices = new Set<number>();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');

        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();

          if (!trimmed || !trimmed.startsWith('data: ') || trimmed === '[DONE]') continue;

          try {
            const rawData = JSON.parse(trimmed.slice(6));
            const data = fromApiFormat(rawData) as ChatCompletionChunk;
            const choice = data.choices[0];
            if (!choice) continue;

            const content = choice.delta?.content;
            if (content) {
              yield content;
            }

            const toolCalls = choice.delta?.toolCalls;
            if (toolCalls) {
              for (const tc of toolCalls) {
                const index = tc.index ?? 0;

                if (tc.id && tc.function?.name) {
                  activeToolCallIndices.add(index);
                  yield {
                    type: 'tool_call_start',
                    data: { id: tc.id, name: tc.function.name, index }
                  };
                }

                if (tc.function?.arguments) {
                  yield {
                    type: 'tool_call_delta',
                    data: { arguments: tc.function.arguments, index }
                  };
                }
              }
            }

            if (choice.finishReason) {
              for (const index of activeToolCallIndices) {
                yield { type: 'tool_call_end', data: { index } };
              }
              activeToolCallIndices.clear();
              yield { type: 'stream_finish', data: { finishReason: choice.finishReason } };
            }
          } catch {
            // 忽略无法解析的 SSE 行，保持流式不中断
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * 构建完整的消息列表
   * 将系统提示、历史消息和用户输入组合成 API 所需的消息格式
   * 
   * @param userMessage - 当前用户输入的消息
   * @param history - 对话历史消息数组
   * @param systemPrompt - 可选的系统提示词
   * @returns 格式化后的消息数组，顺序为：系统提示 -> 历史消息 -> 用户消息
   * 
   * @example
   * ```typescript
   * const messages = client.buildMessages(
   *   '你好',
   *   [{ role: 'assistant', content: '有什么可以帮您？' }],
   *   '你是一个有用的助手'
   * );
   * // 结果: [system消息, assistant消息, user消息]
   * ```
   */
  buildMessages(
    userMessage: string,
    history: Message[],
    systemPrompt?: string
  ): Message[] {
    const messages: Message[] = [];

    // 如果提供了系统提示词，首先添加系统消息
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }

    // 添加对话历史
    messages.push(...history);

    // 最后添加当前用户消息
    messages.push({ role: 'user', content: userMessage });

    return messages;
  }
}

export default ApiClient;
