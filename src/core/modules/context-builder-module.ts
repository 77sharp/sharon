/**
 * 通用上下文构造模块（理念 7：每个锚点自己的上下文设计）
 *
 * buildForAnchor：基于 importance + 依赖距离 + token 预算为单个锚点构造上下文。
 * 让 ImportanceScorer 真正参与上下文裁剪，取代"按 type 全塞"。
 *
 * @module core/modules/context-builder-module
 */

import type { IModule, ModuleContext } from '../module-registry.js';
import type { PromptModule, ToolModule } from '../module-registry.js';
import type { AgentTool } from '../../types/agent.js';
import type { Message } from '../../types/api.js';
import type { Anchor, Transition, DataEntity } from '../anchor/types.js';
import { ImportanceScorer } from '../anchor/importance-scorer.js';

/** 数据实体 → API 消息映射 */
export function entityToMessage(entity: DataEntity): Message | undefined {
  const textContent =
    typeof entity.content === 'string' ? entity.content : JSON.stringify(entity.content);

  switch (entity.type) {
    case 'user_input':
      return { role: 'user', content: textContent };
    case 'draft_output':
    case 'final_output':
      // final_output 是上一轮 draft_output 经 stance 转换后的最终输出（理念 1：跨任务状态衔接）
      // 作为 assistant 消息呈现，使 LLM 能正确回忆上一轮的回复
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

/** 粗略 token 估算：1 token ≈ 4 字符 */
function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

/** buildForAnchor 输入（理念 14：Transition 承载任务操作字段） */
export interface BuildForAnchorParams {
  /** 当前转换（承载 promptTemplate / availableTools / maxRounds / verifiers） */
  transition: Transition;
  /** 当前锚点（承载输入/输出实体需求信息） */
  anchor: Anchor;
  entities: DataEntity[];
  tokenBudget: number;
  systemStance?: DataEntity;
  basePrompt?: string;
  model?: string;
  workspaceDir?: string;
  language?: string;
}

/** buildForAnchor 输出 */
export interface BuiltContext {
  system: string;
  messages: Message[];
}

/**
 * 通用上下文构造模块
 */
export class ContextBuilderModule implements IModule {
  readonly name = 'context';

  private ctx: ModuleContext | null = null;
  private prompt: PromptModule | null = null;
  private scorer = new ImportanceScorer();

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    this.prompt = ctx.getModule<PromptModule>('prompt') ?? null;
  }

  /** 获取 PromptModule */
  getPromptBuilder(): PromptModule | null {
    return this.prompt;
  }

  /** 构建系统提示词（委托 PromptModule） */
  async buildSystemPrompt(options: {
    basePrompt?: string;
    tools?: AgentTool[];
    model?: string;
    workspaceDir?: string;
    language?: string;
    memoryDir?: string;
    memoryEnabled?: boolean;
  }): Promise<string> {
    if (!this.prompt) throw new Error('ContextBuilderModule not initialized');
    return this.prompt.buildSystemPrompt(options);
  }

  /**
   * 为单个锚点构造上下文（理念 7：per-anchor 上下文设计；理念 14：Transition 承载工具/提示词）
   * 1. 按 transition.availableTools 过滤工具，构建系统提示词
   * 2. 附带锚点目标指引（transition.promptTemplate）
   * 3. 按 importance + 依赖距离排序实体，在 token 预算内选取并组装消息
   */
  async buildForAnchor(params: BuildForAnchorParams): Promise<BuiltContext> {
    const { transition, anchor, entities, tokenBudget, systemStance } = params;

    // 1. 工具过滤（理念 14：从 Transition 读取）
    const allTools = this.fetchTools();
    const allowed = new Set(transition.availableTools);
    const selectedTools =
      allowed.size === 0
        ? []
        : allTools.filter((t) => allowed.has(t.name));

    // 2. 系统提示词
    const baseSystem = await this.buildSystemPrompt({
      basePrompt: params.basePrompt,
      tools: selectedTools,
      model: params.model,
      workspaceDir: params.workspaceDir,
      language: params.language,
    });

    // 3. 锚点目标指引（理念 14：从 Transition 读取 promptTemplate）
    const guidance = transition.promptTemplate
      ? `\n\n# Anchor Goal\n${transition.promptTemplate}`
      : '';
    const stanceDirective = systemStance
      ? `\n\n# Stance\n${typeof systemStance.content === 'string' ? systemStance.content : JSON.stringify(systemStance.content)}`
      : '';

    // Part II Task 22 治本 C：Transition Context Header
    // 让 LLM 在累积上下文（来自前段 transition）面前，明确知道"现在该做什么"。
    // 实测：7 段路径时 LLM 迷失原始任务目标（filem↔tool_result 反复横跳），
    // 关键原因是没有清晰的"当前段目标"信号。
    const transitionContext = this.buildTransitionContextHeader(transition, anchor);

    const system = baseSystem + transitionContext + guidance + stanceDirective;

    // 4. 按 importance 排序实体
    const repoLike = {
      findById: (id: string) => entities.find((e) => e.id === id),
    };
    const scored = this.scorer.scoreAll(entities, repoLike);
    const sorted = this.scorer.sortByImportance(scored);

    // 5. 在 token 预算内组装消息
    const messages: Message[] = [];
    let used = estimateTokens(system);
    for (const entity of sorted) {
      const msg = entityToMessage(entity);
      if (!msg) continue;
      const t = estimateTokens(msg.content || '');
      if (used + t > tokenBudget) continue; // 超预算则跳过该实体
      messages.push(msg);
      used += t;
    }

    return { system, messages };
  }

  /**
   * 构建 Transition Context Header（Part II Task 22 治本 C）
   *
   * 在 LLM 系统提示词中注入"当前 transition 上下文"区块，让模型在面对累积的
   * session 消息（前段 transition 的工具结果 + assistant 回复）时，
   * 仍能明确知道"现在该做什么"。
   *
   * 包含 4 个关键信号：
   * 1. INPUT 类型（transition.inputEntity）
   * 2. OUTPUT 类型（transition.outputEntity）
   * 3. 可用工具列表（transition.availableTools）
   * 4. 关键提示：忽略前段累积的无关上下文，专注当前段目标
   *
   * 实测：7 段路径时 LLM 迷失原始任务目标（file↔tool_result 反复横跳），
   * 主要原因是没有清晰的"当前段目标"信号——这正是本方法要解决的。
   */
  private buildTransitionContextHeader(transition: Transition, anchor: Anchor): string {
    const inputDesc = transition.inputEntity?.type || 'unknown';
    const outputDesc = transition.outputEntity?.type || 'unknown';
    const tools = transition.availableTools?.length
      ? transition.availableTools.join(', ')
      : '(none — intrinsic)';
    const anchorLabel = anchor.name || '?';

    // 精简版本（Part II Task 22：保持头部简短以保留 token 预算给实际上下文）
    return `\n\n# Transition ${anchorLabel}\n` +
      `INPUT: ${inputDesc} | OUTPUT: ${outputDesc} | TOOLS: ${tools} | ROUNDS: ${transition.maxRounds ?? 5}\n` +
      `Focus on THIS input→output. Earlier messages are reference only. Use ONLY the listed tools.`;
  }

  /** 将一组实体组装为 API 消息序列（无预算裁剪，供简单场景使用） */
  buildMessagesFromEntities(entities: DataEntity[]): Message[] {
    const messages: Message[] = [];
    for (const entity of entities) {
      const msg = entityToMessage(entity);
      if (msg) messages.push(msg);
    }
    return messages;
  }

  /** 单实体 → 消息 */
  entityToMessage(entity: DataEntity): Message | undefined {
    return entityToMessage(entity);
  }

  /** 上下文压缩（P5 占位：委托 CompactionModule 或简单截断，P7 完善） */
  async compact(messages: Message[], budget: number): Promise<Message[]> {
    if (messages.length <= 1) return messages;
    const kept: Message[] = [];
    let used = 0;
    // 保留首条 system 与最近的消息
    for (const m of messages) {
      const t = estimateTokens(m.content || '');
      if (used + t > budget && kept.length > 1) break;
      kept.push(m);
      used += t;
    }
    return kept;
  }

  private fetchTools(): AgentTool[] {
    const toolModule = this.ctx?.getModule<ToolModule>('tools');
    return toolModule ? toolModule.getManager().getAll() : [];
  }
}

export default ContextBuilderModule;
