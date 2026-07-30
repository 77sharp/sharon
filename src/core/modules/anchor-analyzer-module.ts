/**
 * 情景状态锚点分析器模块（理念 9）
 *
 * 封装 AnchorAnalyzer 为 IModule，纳入模块注册中心统一管理生命周期。
 * 通过 getAnalyzer() 获取分析器实例，用于分析锚点对应的数据实体。
 *
 * @module core/modules/anchor-analyzer-module
 */

import type { IModule, ModuleContext } from '../module-registry.js';
import { AnchorAnalyzer } from '../anchor/anchor-analyzer.js';
import type { GoalPredictionLLM } from '../anchor/anchor-analyzer.js';
import type {
  DataEntity,
  EntityRepository,
  UserEntityContent,
  SystemStanceContent,
} from '../anchor/types.js';
import type { LlmModule } from './llm-module.js';
import type { EntitySearchResult, EntityManagerModule } from './entity-manager-module.js';
import type { EntityModule } from './entity-module.js';
import type { ToolRegistrarModule, ToolCapability } from './tool-registrar-module.js';

/**
 * 实体摘要项：用于 LLM 推 0b 时知道 0a 全景
 * - 关键实体（user_entity / system_stance / user_input）含完整 content
 * - 其它实体只列 type/id/summary（让 LLM 知道存在但 token 受控）
 */
export interface EntitySummaryItem {
  type: string;
  id: string;
  summary: string;
  content?: unknown;
}

/** 0a 全景摘要（设计哲学：3 部分） */
export interface StateSummary {
  /** 第 1 部分：基本实体（关键实体 FULL content） */
  keyEntities: EntitySummaryItem[];
  /** 第 2 部分：实体目录（所有实体概要） */
  entityDirectory: EntitySummaryItem[];
  /** 第 3 部分：RAG 检索的最相关实体（按 query 关键词，含 content） */
  ragRelevant: Array<EntitySummaryItem & { relevanceScore: number; reason: string }>;
  /** 摘要统计 */
  stats: {
    totalEntities: number;
    keyEntityCount: number;
    ragCount: number;
  };
}

/** 关键实体类型（content 必须完整传给 LLM） */
const KEY_ENTITY_TYPES = new Set(['user_input', 'user_entity', 'system_stance']);

/**
 * 构造 0a 基本摘要（同步；不包含 RAG）
 *
 * 包含设计哲学 3 部分的**前 2 部分**：
 * - 第 1 部分：基本实体（user_input / user_entity / system_stance）含完整 content
 * - 第 2 部分：实体目录（所有实体）
 *
 * 第 3 部分（RAG 检索）需要 async 调用 enrichSummaryWithRag() 补充。
 */
export function buildBasicStateSummary(startEntities: DataEntity[]): StateSummary {
  const keyEntities: EntitySummaryItem[] = [];
  const entityDirectory: EntitySummaryItem[] = [];

  for (const e of startEntities) {
    const item: EntitySummaryItem = {
      type: e.type,
      id: e.id,
      summary: typeof e.summary === 'string' ? e.summary : '',
    };
    // 实体目录（所有实体都加）
    entityDirectory.push(item);
    // 第 1 部分：关键实体含 content
    if (KEY_ENTITY_TYPES.has(e.type)) {
      keyEntities.push({ ...item, content: e.content });
    }
  }

  return {
    keyEntities,
    entityDirectory,
    ragRelevant: [],
    stats: {
      totalEntities: startEntities.length,
      keyEntityCount: keyEntities.length,
      ragCount: 0,
    },
  };
}

/**
 * 第 3 部分：用 EntityManagerModule 的 RAG 检索补充相关实体
 *
 * 复用已有的 RAG-lite（关键词召回 + LLM 精排），避免重复实现。
 * - 检索结果按相关性降序
 * - 过滤已在 keyEntities / entityDirectory 的实体
 * - top N 默认 3（不传 maxResults 时）
 *
 * @returns 新的 StateSummary，ragRelevant 字段被填充
 */
export async function enrichSummaryWithRag(
  summary: StateSummary,
  query: string,
  entityManager: Pick<EntityManagerModule, 'search'>,
  repository: EntityRepository,
  maxResults: number = 3,
): Promise<StateSummary> {
  if (!query || query.trim().length === 0) return summary;

  const results: EntitySearchResult[] = await entityManager.search(query, repository, maxResults);

  // 过滤已在 keyEntities / entityDirectory 的实体（避免重复展示）
  const existingIds = new Set([
    ...summary.keyEntities.map((e) => e.id),
    ...summary.entityDirectory.map((e) => e.id),
  ]);

  const ragRelevant = results
    .filter((r) => !existingIds.has(r.entity.id))
    .map((r) => ({
      type: r.entity.type,
      id: r.entity.id,
      summary: typeof r.entity.summary === 'string' ? r.entity.summary : '',
      content: r.entity.content, // RAG 检索到的实体含 content
      relevanceScore: r.score,
      reason: r.reason,
    }));

  return {
    ...summary,
    ragRelevant,
    stats: {
      ...summary.stats,
      ragCount: ragRelevant.length,
    },
  };
}

/**
 * 锚点分析器模块
 * 提供情景状态锚点的数据实体分析能力
 */
export class AnchorAnalyzerModule implements IModule {
  readonly name = 'anchor-analyzer';

  private ctx: ModuleContext | null = null;

  private analyzer: AnchorAnalyzer | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    const llm = ctx.getModule<LlmModule>('llm');
    const entityManager = ctx.getModule<EntityManagerModule>('entity-manager');
    const entityModule = ctx.getModule<EntityModule>('entity');
    // 缓存 repository 给闭包用（如果 entity-module 未注册则用 null 跳过 RAG）
    const repository: EntityRepository | null = entityModule
      ? entityModule.getRepository()
      : null;
    // 缓存 tool-registrar 给闭包用（用于 LLM prompt 注入工具能力清单）
    // spec structured-tool-matching：能力驱动的状态推断
    const toolRegistrar = ctx.getModule<ToolRegistrarModule>('tool-registrar');
    const toolCapabilities: ToolCapability[] = toolRegistrar
      ? safeDescribeCapabilities(toolRegistrar)
      : [];
    const goalLLM: GoalPredictionLLM | undefined = llm ? {
      // 理念 9：LLM 推 0b 时必须看到 0a 全景（实体目录 + 关键实体 FULL content + RAG 相关实体）
      // 之前只看到 user_entity + system_stance，会漏推 file/document modification
      predictGoalEntity: async (input: string, startEntities?: DataEntity[]) => {
        // 第 1 步：构造基本摘要（关键实体 + 实体目录）
        let stateSummary = startEntities ? buildBasicStateSummary(startEntities) : null;
        // 第 2 步：用 RAG 检索补充最相关的非关键实体（理念 9 第 3 部分）
        if (stateSummary && entityManager && repository) {
          try {
            stateSummary = await enrichSummaryWithRag(
              stateSummary,
              input,
              entityManager,
              repository,
              3, // top 3 RAG 结果
            );
          } catch {
            // RAG 失败时回退到基本摘要
          }
        }
        const prompt = `You are analyzing a natural-language task. Given the current 0a state and the user input, predict what NEW entities (additions) will exist in 0b.

0a 状态摘要（3 部分）:
${stateSummary ? JSON.stringify(stateSummary, null, 2) : '[]'}

User input: ${input}

Available tool capabilities (spec structured-tool-matching — 能力驱动的状态推断):
${buildToolCapabilitySummary(toolCapabilities)}

Predict additions: what entirely NEW entities will exist in 0b that don't exist in 0a?
- DO NOT return "draft_output" — that is always predicted by the local code for any task.
- DO NOT push additions for entities that already exist in 0a (they become modifications).
- If the task is simple dialogue / greeting / casual chat with no special output type, return:
  {"type": null, "summary": "simple dialogue, no extra goal entity needed"}
- 软约束：优先选有工具 produces 的实体类型（见上表），但允许标记"无工具可处理"的目标为不可达。

Respond with ONLY a JSON object: {"type": "entity_type", "summary": "brief description of the goal"}

Valid entity types: file, document, tool_result, intermediate_data

IMPORTANT:
- Look at 0a state summary (3 parts) before predicting:
  - keyEntities: MUST see these (they always exist). DO NOT push additions duplicating them.
  - entityDirectory: shows ALL entities in 0a. If an entity type already exists, do NOT push that type as addition.
  - ragRelevant: shows most relevant non-key entities (with content). DO NOT duplicate these.
- If 0a already has a 'file' entity, do NOT push 'file' addition for the same path.
- If 0a has 'tool_result', the new tool call is a 'tool_result' addition, not a new entity type.`;
        try {
          const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 128 });
          if (result && typeof result === 'object' && 'type' in result) {
            const r = result as { type: string | null; summary?: string };
            // LLM 返回 type: null → 简单对话，无需额外目标
            if (r.type === null) {
              return null;
            }
            return { type: r.type, summary: r.summary || `Goal: ${r.type}` };
          }
        } catch {
          // LLM 失败时返回 null
        }
        return null;
      },

      // 理念 10：LLM 推断 0a→0b 的 user_entity + system_stance 状态差异
      // 必须基于 0a 全景摘要（实体目录 + 关键实体 FULL content + RAG 相关实体）
      predictEntityStateDiff: async (input: string, startEntities: unknown[]) => {
        const entities = startEntities as DataEntity[];
        // 第 1 步：构造基本摘要
        let stateSummary = buildBasicStateSummary(entities);
        // 第 2 步：用 RAG 检索补充相关实体（关键实体 + 输入文本检索）
        if (entityManager && repository) {
          try {
            const ragQuery = input || (stateSummary.keyEntities[0]?.summary ?? '');
            stateSummary = await enrichSummaryWithRag(
              stateSummary,
              ragQuery,
              entityManager,
              repository,
              3,
            );
          } catch {
            // RAG 失败时回退到基本摘要
          }
        }
        const startUserEntity = entities.find((e) => e.type === 'user_entity');
        const startSystemStance = entities.find((e) => e.type === 'system_stance');
        const prompt = `You are analyzing a natural-language task. Predict the EXPECTED state after the task completes — what fields should advance, what should stay.

0a 状态摘要（3 部分）:
${JSON.stringify(stateSummary, null, 2)}

User input: ${input}

Available tool capabilities (spec structured-tool-matching — 能力驱动的状态推断):
${buildToolCapabilitySummary(toolCapabilities)}

Current 0a user_entity (FULL content):
${JSON.stringify((startUserEntity?.content ?? {}) as UserEntityContent, null, 2)}

Current 0a system_stance (FULL content):
${JSON.stringify((startSystemStance?.content ?? {}) as SystemStanceContent, null, 2)}

Respond with ONLY a JSON object:
{
  "userEntityDiff": {
    "currentIntent": "what the user's intent is AFTER the task is resolved (e.g. 'question answered' or 'request fulfilled'). If unchanged, set to the same as the current currentIntent.",
    "pendingQuestion": "the resolved question text, or null/undefined if no longer pending",
    "resolvedAt": a unix timestamp (number) marking when the intent was resolved, or null/undefined
  },
  "systemStanceDiff": {
    "tone": "tone to use for the response (e.g. 'friendly', 'formal'). If unchanged, set to the same as current tone.",
    "persona": "persona to use, or omit if unchanged"
  }
}

IMPORTANT:
- Look at 0a entity list (stateSummary) to understand what else exists. If a 'file' entity exists, the user may be asking about it.
- Only include fields that should change. Omit unchanged fields.
- If a field is included and should reset (e.g. pendingQuestion → null), set it to null.
- This represents the DIFF, not the full new state — fields you omit are unchanged from 0a.`;

        try {
          const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 256 });
          if (result && typeof result === 'object') {
            const r = result as {
              userEntityDiff?: Partial<UserEntityContent>;
              systemStanceDiff?: Partial<SystemStanceContent>;
            };
            return {
              userEntityDiff: r.userEntityDiff ?? {},
              systemStanceDiff: r.systemStanceDiff ?? {},
            };
          }
        } catch {
          // LLM 失败时返回 null
        }
        return null;
      },
    } : undefined;
    this.analyzer = new AnchorAnalyzer(goalLLM);
  }

  /** 获取 AnchorAnalyzer 实例 */
  getAnalyzer(): AnchorAnalyzer {
    if (!this.analyzer) {
      throw new Error('AnchorAnalyzerModule not initialized. Call initialize() first.');
    }
    return this.analyzer;
  }

  /** 获取模块上下文（供需要跨模块访问的场景使用） */
  getContext(): ModuleContext {
    if (!this.ctx) {
      throw new Error('AnchorAnalyzerModule not initialized. Call initialize() first.');
    }
    return this.ctx;
  }
}

export default AnchorAnalyzerModule;

// === spec structured-tool-matching：能力驱动的状态推断 ===

/**
 * 安全地从 ToolRegistrarModule 获取工具能力清单
 * 注册表可能未注册或调用失败，回退到空数组
 */
function safeDescribeCapabilities(
  toolRegistrar: ToolRegistrarModule,
): ToolCapability[] {
  try {
    const caps = toolRegistrar.describeCapabilities();
    return Array.isArray(caps) ? caps : [];
  } catch {
    return [];
  }
}

/**
 * 把工具能力清单格式化为 LLM prompt 友好的字符串
 * spec structured-tool-matching：能力驱动的状态推断
 * LLM 推 0b 时能参考现有工具能产生/消费哪些实体类型，
 * 优先选有工具 produce 的目标类型（软约束，不强制）。
 */
export function buildToolCapabilitySummary(
  capabilities: ToolCapability[],
): string {
  if (capabilities.length === 0) {
    return '(no tool capabilities registered)';
  }
  const lines: string[] = [];
  for (const c of capabilities) {
    const consumes = (c.consumes ?? []).join(', ') || '(none)';
    const produces = (c.produces ?? []).join(', ') || '(none)';
    lines.push(`- ${c.name} (${c.kind}): consumes=[${consumes}], produces=[${produces}]`);
  }
  return lines.join('\n');
}
