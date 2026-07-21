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
import { emitExtensionEvent } from '../flow-display.js';
import type { EntityModule } from './entity-module.js';
import type { EntityManagerModule } from './entity-manager-module.js';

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
  /**
   * EFSM 任务进度（Part II Task 22 治本 D：避免 LLM 在多段路径中迷失方向）
   * - currentIndex: 当前是第几段（0-based）
   * - totalCount:   总段数
   * - originalGoal: 原始任务目标（让 LLM 知道"整体要做什么"）
   */
  efsmProgress?: {
    currentIndex: number;
    totalCount: number;
    originalGoal?: string;
  };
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

    // v1.4 Part III：emit efsm_progress 事件（EFSM 任务进度变化时触发）
    if (params.efsmProgress) {
      try {
        emitExtensionEvent('efsm_progress', {
          currentIndex: params.efsmProgress.currentIndex,
          totalCount: params.efsmProgress.totalCount,
          originalGoal: params.efsmProgress.originalGoal || '',
        });
      } catch {
        // ignore
      }
    }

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

    // Part II Task 22 治本 D：EFSM 任务进度信号
    // 在多段路径中告诉 LLM 整体进度（当前段/总段/原始目标），
    // 防止"我已经走到第几了"的认知漂移。
    // 实测：LLM 在累积上下文过载后会忘记原始任务目标。
    const progressContext = this.buildEFSMProgressContext(params.efsmProgress);

    const system = baseSystem + transitionContext + progressContext + guidance + stanceDirective;

    // 4. 按 importance 排序实体
    // Part II Task 17 集成：从 transition.inputEntity / outputEntity 构造 taskContext，
    // 让"当前 anchor 任务"相关的实体评分更高（×1.5），
    // 无关实体（×0.5）在 token 预算紧张时被优先裁剪。

    // 理念 11：在评分前用 RAG-lite 检索语义相关实体补充到候选池
    // 从 transition.outputEntity.description 或 promptTemplate 构建查询，
    // 从实体仓库中检索相关但未被包含的实体
    let enrichedEntities = entities;
    {
      const entityManager = this.ctx?.getModule<EntityManagerModule>('entity-manager');
      const entityModule = this.ctx?.getModule<EntityModule>('entity');
      if (entityManager && entityModule) {
        try {
          const query = transition.outputEntity?.description
            || transition.promptTemplate
            || '';
          if (query.length > 2) {
            const results = await entityManager.search(query, entityModule.getRepository(), 5);
            if (results.length > 0) {
              const existingIds = new Set(enrichedEntities.map((e) => e.id));
              const additions: DataEntity[] = [];
              for (const r of results) {
                if (!existingIds.has(r.entity.id)) {
                  additions.push(r.entity);
                  existingIds.add(r.entity.id);
                }
              }
              if (additions.length > 0) {
                enrichedEntities = [...enrichedEntities, ...additions];
                try {
                  emitExtensionEvent('rag_retrieval', {
                    query: query.slice(0, 100),
                    retrieved: additions.map((e) => ({ id: e.id, type: e.type, summary: e.summary.slice(0, 50) })),
                    count: additions.length,
                  });
                } catch {
                  // ignore
                }
              }
            }
          }
        } catch {
          // RAG 检索失败不影响上下文构建
        }
      }
    }

    const repoLike = {
      findById: (id: string) => enrichedEntities.find((e) => e.id === id),
    };
    const taskContext = {
      startTypes: new Set<DataEntity['type']>(
        transition.inputEntity ? [transition.inputEntity.type] : [],
      ),
      goalTypes: new Set<DataEntity['type']>(
        transition.outputEntity ? [transition.outputEntity.type] : [],
      ),
    };
    const scored = this.scorer.scoreAll(enrichedEntities, repoLike, taskContext);
    const sorted = this.scorer.sortByImportance(scored);

    // 5. 在 token 预算内组装消息
    // Part II 治本修复：tokenBudget 仅约束 messages 部分（实体消息累计），
    // 不应吞掉 system prompt 的固定开销——否则给业务太小（如 budget=30）时，
    // 哪怕高 importance 的实体也装不下，等于"任务相关评分"形同虚设。
    // system prompt 的体量由 buildSystemPrompt 自身控制（外部总 token 由调用方约束）。
    const messages: Message[] = [];
    let used = 0;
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

  /**
   * 构建 EFSM 任务进度上下文（Part II Task 22 治本 D）
   *
   * 在多段路径中向 LLM 注入"我现在走到第几段、还剩几段、原始目标是什么"。
   *
   * 为什么需要：
   * 实测 7 段路径时 LLM 会在累积上下文过载后忘记原始任务目标，
   * 表现为：先返回 final_output、再回头要求重新搜索、再返回 final_output……
   * 根本原因：模型没有"任务进度锚点"，面对长 session 上下文时上下文漂移。
   *
   * 缓解策略：
   * - 显示"当前段 3/5"
   * - 提示"原始目标"在 system 顶部持续可见
   * - 提醒 LLM：单段执行不应跨越到下段（即不要直接产出 final_output，
   *   应产出当前段 outputEntity.type 要求的实体）
   */
  private buildEFSMProgressContext(
    progress?: { currentIndex: number; totalCount: number; originalGoal?: string },
  ): string {
    if (!progress) return '';
    const { currentIndex, totalCount, originalGoal } = progress;
    if (totalCount <= 1) return ''; // 单段路径无需进度信号

    // 人类友好：1-based 显示
    const displayIdx = currentIndex + 1;
    const originalGoalLine = originalGoal
      ? `\nORIGINAL TASK: ${originalGoal}\n`
      : '';

    return `\n\n# Task Progress\n` +
      `Segment ${displayIdx}/${totalCount}${originalGoalLine}` +
      `Complete ONLY the current segment's goal. Do NOT jump to the final output unless this is the last segment.`;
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
