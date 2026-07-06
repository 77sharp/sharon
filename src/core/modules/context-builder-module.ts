/**
 * 通用上下文构造模块（理念 7：每个锚点自己的上下文设计）
 *
 * P1 阶段：收敛实体→消息的映射逻辑，作为统一上下文构造能力。
 * P5 阶段：在此模块内实现基于 importance + 依赖距离 + token 预算的实体选择与裁剪。
 *
 * @module core/modules/context-builder-module
 */

import type { IModule, ModuleContext } from '../module-registry.js';
import type { PromptModule } from '../module-registry.js';
import type { AgentTool } from '../../types/agent.js';
import type { Message } from '../../types/api.js';
import type { DataEntity } from '../anchor/types.js';

/** 数据实体 → API 消息映射 */
export function entityToMessage(entity: DataEntity): Message | undefined {
  const textContent =
    typeof entity.content === 'string' ? entity.content : JSON.stringify(entity.content);

  switch (entity.type) {
    case 'user_input':
      return { role: 'user', content: textContent };
    case 'draft_output':
      return { role: 'assistant', content: textContent };
    case 'tool_result':
      return { role: 'tool', content: textContent, toolCallId: entity.id };
    case 'intermediate_data': {
      if (entity.content && typeof entity.content === 'object') {
        const record = entity.content as Record<string, unknown>;
        if (record.role === 'assistant') {
          const msg: Message = {
            role: 'assistant',
            content:
              typeof record.content === 'string' ? record.content : JSON.stringify(record.content),
          };
          if (record.toolCalls) {
            msg.toolCalls = record.toolCalls as Message['toolCalls'];
          }
          return msg;
        }
      }
      return { role: 'assistant', content: textContent };
    }
    default:
      return { role: 'user', content: textContent };
  }
}

/**
 * 通用上下文构造模块
 * P1: 提供实体→消息映射与系统提示词构建门面
 * P5: 增加基于重要性的实体选择与 token 预算裁剪
 */
export class ContextBuilderModule implements IModule {
  readonly name = 'context';

  private prompt: PromptModule | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    this.prompt = ctx.getModule<PromptModule>('prompt') ?? null;
  }

  /** 获取 PromptModule（供需要直接操作 Section 的场景使用） */
  getPromptBuilder(): PromptModule | null {
    return this.prompt;
  }

  /** 构建系统提示词（委托 PromptModule，P5 在此基础上扩展锚点级裁剪） */
  async buildSystemPrompt(options: {
    basePrompt?: string;
    tools?: AgentTool[];
    model?: string;
    workspaceDir?: string;
    language?: string;
    memoryDir?: string;
    memoryEnabled?: boolean;
    planningEnabled?: boolean;
  }): Promise<string> {
    if (!this.prompt) throw new Error('ContextBuilderModule not initialized');
    return this.prompt.buildSystemPrompt(options);
  }

  /** 将一组实体组装为 API 消息序列 */
  buildMessagesFromEntities(entities: DataEntity[]): Message[] {
    const messages: Message[] = [];
    for (const entity of entities) {
      const msg = entityToMessage(entity);
      if (msg) messages.push(msg);
    }
    return messages;
  }

  /** 单实体 → 消息（暴露给步骤直接使用） */
  entityToMessage(entity: DataEntity): Message | undefined {
    return entityToMessage(entity);
  }
}

export default ContextBuilderModule;
