/**
 * 通用 LLM 工具模块（理念 7：LLM 作为流式上下文工具，在规划/抽取/上下文设计/stance 等点被调用）
 *
 * 把散落在 Agent 里的 apiClient.chat 收敛为统一能力。任何需要 LLM 的模块/工作流
 * 都通过本模块调用，从而可替换后端（llama.cpp / OpenAI 兼容 / Mock）而编排不变。
 *
 * @module core/modules/llm-module
 */

import type { IModule, ModuleContext } from '../module-registry.js';
import type { ApiClient } from '../api-client.js';
import type { Message, Tool, ChatCompletionResponse } from '../../types/api.js';

/** LLM 请求参数 */
export interface LlmRequest {
  messages: Message[];
  tools?: Tool[];
  model?: string;
  maxTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
}

/** 流式 chunk：文本片段或工具调用事件 */
export type LlmChunk = string | { type: string; data: unknown };

/**
 * 通用 LLM 模块
 * 包装 ApiClient，提供非流式/流式/结构化抽取三种统一能力
 */
export class LlmModule implements IModule {
  readonly name = 'llm';

  private client: ApiClient | null = null;
  private defaultModel = '';

  async initialize(ctx: ModuleContext): Promise<void> {
    // 依赖 ApiModule（必须在之后注册）
    const api = ctx.getModule<{ name: string; getClient(): ApiClient }>('api');
    this.client = api?.getClient() ?? null;
    this.defaultModel = (ctx.config.model as string) || '';
  }

  /** 获取底层 ApiClient（供需要状态接口等的高级场景使用） */
  getClient(): ApiClient {
    if (!this.client) throw new Error('LlmModule not initialized');
    return this.client;
  }

  /** 设置默认模型 */
  setDefaultModel(model: string): void {
    this.defaultModel = model;
  }

  getDefaultModel(): string {
    return this.defaultModel;
  }

  /** 非流式对话 */
  async chat(req: LlmRequest): Promise<ChatCompletionResponse> {
    return this.getClient().chat({
      messages: req.messages,
      model: req.model || this.defaultModel,
      maxTokens: req.maxTokens,
      temperature: req.temperature,
      tools: req.tools,
    });
  }

  /** 流式对话 */
  async *chatStream(req: LlmRequest): AsyncGenerator<LlmChunk, void, unknown> {
    yield* this.getClient().chatStream(
      {
        messages: req.messages,
        model: req.model || this.defaultModel,
        maxTokens: req.maxTokens,
        temperature: req.temperature,
        tools: req.tools,
      },
      req.abortSignal,
    );
  }

  /**
   * 结构化抽取：用提示词调用 chat，从返回内容中提取首个 JSON 数组/对象
   * 用于实体抽取、规划候选生成等需要结构化输出的场景
   */
  async extract(req: {
    prompt: string;
    temperature?: number;
    maxTokens?: number;
  }): Promise<unknown> {
    const resp = await this.chat({
      messages: [{ role: 'user', content: req.prompt }],
      temperature: req.temperature ?? 0.1,
      maxTokens: req.maxTokens ?? 1024,
    });
    const content = resp.choices[0]?.message?.content || '';
    const match = content.match(/\[[\s\S]*\]|\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export default LlmModule;
