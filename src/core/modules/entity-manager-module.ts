/**
 * 实体管理器模块（理念 11：实体管理器 + RAG 检索）
 *
 * 职责：
 * 1. 实体生命周期管理 — 长期任务中清理低价值实体（非破坏性归档）
 * 2. RAG-lite 语义检索 — 关键词召回 + LLM 精排，为规划器/上下文构建器提供相关实体
 * 3. 与路线规划器协作 — 在规划前补充语义相关但类型不同的实体
 *
 * 设计要点：
 * - 清理策略：非破坏性（归档到 _archive/ 而非删除），可恢复
 * - 清理依据：重要性评分 × 衰减因子 + 依赖活跃性检查
 * - RAG 检索：阶段1 关键词召回（快）→ 阶段2 LLM 精排（准），适合本地小模型
 * - 不引入 embedding 依赖，复用已有 LlmModule
 *
 * @module core/modules/entity-manager-module
 */

import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { IModule, ModuleContext } from '../module-registry.js';
import type { DataEntity, DataEntityType, EntityRepository } from '../anchor/types.js';
import type { EntityModule } from './entity-module.js';
import type { LlmModule } from './llm-module.js';
import { ImportanceScorer } from '../anchor/importance-scorer.js';

/** 受保护类型：永不被清理 */
const PROTECTED_TYPES = new Set<DataEntityType>([
  'user_input',
  'system_stance',
  'user_profile',
]);

/** 清理阈值：分数低于此值的实体可被归档 */
const DEFAULT_EVICT_THRESHOLD = 0.15;

/** 归档目录名 */
const ARCHIVE_DIR = '_archive';

/** 关键词召回的最大候选数 */
const MAX_KEYWORD_CANDIDATES = 20;

/** 停用词集合（用于关键词提取） */
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'must', 'can', 'to', 'of', 'in', 'for',
  'on', 'at', 'by', 'with', 'from', 'as', 'into', 'through', 'during',
  'and', 'or', 'but', 'if', 'then', 'else', 'when', 'where', 'why',
  'how', 'all', 'each', 'every', 'both', 'few', 'more', 'most',
  'other', 'some', 'such', 'no', 'not', 'only', 'own', 'same',
  'so', 'than', 'too', 'very', 'just', 'this', 'that', 'these', 'those',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she', 'it',
  'they', 'them', 'their', 'what', 'which', 'who', 'whom',
  // 中文停用词
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们',
  '和', '与', '或', '但', '如果', '那么', '因为', '所以',
  '这', '那', '这些', '那些', '什么', '哪个', '谁',
  '可以', '能', '会', '要', '不', '没', '有',
  '把', '被', '让', '使', '给', '为', '对', '关于',
]);

/** 搜索结果 */
export interface EntitySearchResult {
  entity: DataEntity;
  score: number;
  reason: string;
}

/** 任务上下文（用于相关性评分和清理判断） */
export interface EntityManagerTaskContext {
  /** 起始锚点实体类型集合 */
  startTypes: Set<DataEntityType>;
  /** 目标锚点实体类型集合 */
  goalTypes: Set<DataEntityType>;
  /** 任务描述文本 */
  taskDescription?: string;
}

/**
 * 实体管理器模块
 *
 * 实现理念 11 中"配合实体管理器、rag检索"的要求：
 * - 在路线规划前为规划器提供语义相关实体（enrichStartEntities）
 * - 在锚点链完成后清理低价值实体（evictIrrelevant）
 * - 在上下文构建时提供语义检索能力（search）
 */
export class EntityManagerModule implements IModule {
  readonly name = 'entity-manager';

  private ctx: ModuleContext | null = null;
  private scorer: ImportanceScorer;
  private evictThreshold: number;
  private maxArchiveDir: string | null = null;

  constructor(options?: { evictThreshold?: number }) {
    this.scorer = new ImportanceScorer();
    this.evictThreshold = options?.evictThreshold ?? DEFAULT_EVICT_THRESHOLD;
  }

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    const workspaceDir = (ctx.config.workspaceDir as string) || '.';
    this.maxArchiveDir = path.join(workspaceDir, '.sharon', 'entities', ARCHIVE_DIR);
    try {
      await fs.mkdir(this.maxArchiveDir, { recursive: true });
    } catch {
      // 目录创建失败不阻断流程
    }
  }

  // ====================================================================
  // 实体生命周期管理
  // ====================================================================

  /**
   * 判断实体是否应该被清理（归档）
   *
   * 清理条件（全部满足才归档）：
   * 1. 非受保护类型
   * 2. 没有被活跃实体依赖
   * 3. 重要性 × 任务相关性 低于阈值
   */
  shouldEvict(
    entity: DataEntity,
    taskContext: EntityManagerTaskContext,
    repository: EntityRepository,
    protectedEntityIds?: Set<string>,
  ): boolean {
    // 1. 受保护类型不清理
    if (PROTECTED_TYPES.has(entity.type)) return false;

    // 2. 被 lastSystemState 保护的不清理（跨任务衔接）
    if (protectedEntityIds?.has(entity.id)) return false;

    // 3. 被其他实体依赖的不清理
    const dependents = repository.findByDependency(entity.id);
    if (dependents.length > 0) return false;

    // 4. 重要性评分
    const importance = this.scorer.score(entity, repository, {
      startTypes: taskContext.startTypes,
      goalTypes: taskContext.goalTypes,
    });

    return importance < this.evictThreshold;
  }

  /**
   * 清理无关实体（非破坏性：归档到 _archive/）
   *
   * 在锚点链完成后调用，清理长期任务中累积的低价值实体。
   *
   * @param taskContext 当前任务上下文
   * @param repository 实体仓库
   * @param protectedEntityIds 受保护实体 ID 集合（如 lastSystemState 中的实体）
   * @returns 归档的实体数量
   */
  async evictIrrelevant(
    taskContext: EntityManagerTaskContext,
    repository: EntityRepository,
    protectedEntityIds?: Set<string>,
  ): Promise<number> {
    const allEntities = repository.getAll();
    let evictedCount = 0;

    for (const entity of allEntities) {
      if (!this.shouldEvict(entity, taskContext, repository, protectedEntityIds)) {
        continue;
      }

      // 归档而非删除：写归档文件，再从仓库移除
      await this.archiveEntity(entity);
      await repository.remove(entity.id);
      evictedCount++;
    }

    return evictedCount;
  }

  /**
   * 归档实体到磁盘（非破坏性）
   * 将实体 JSON 写入 _archive/<timestamp>_<id>.json
   */
  private async archiveEntity(entity: DataEntity): Promise<void> {
    if (!this.maxArchiveDir) return;
    try {
      const fileName = `${Date.now()}_${entity.id}.json`;
      const filePath = path.join(this.maxArchiveDir, fileName);
      await fs.writeFile(filePath, JSON.stringify(entity, null, 2), 'utf-8');
    } catch {
      // 归档失败不阻断流程
    }
  }

  /**
   * 获取当前任务相关的活跃实体
   *
   * 排除应被清理的实体，返回其余实体列表。
   */
  getActiveEntities(
    taskContext: EntityManagerTaskContext,
    repository: EntityRepository,
    protectedEntityIds?: Set<string>,
  ): DataEntity[] {
    return repository.getAll().filter(
      (entity) => !this.shouldEvict(entity, taskContext, repository, protectedEntityIds),
    );
  }

  // ====================================================================
  // RAG-lite 语义检索
  // ====================================================================

  /**
   * 从查询文本中提取关键词
   * 支持：
   * - 英文：按空白和标点分割，过滤停用词
   * - 中文：提取 2-3 字 CJK bigram/trigram（中文无空格分词）
   */
  private extractKeywords(query: string): string[] {
    const lower = query.toLowerCase();
    // 按空白和标点分割英文/数字 token
    const tokens = lower.split(/[\s,.;:!?()[\]{}'"`~@#$%^&*+=|\\/<>]+/);
    const keywords = tokens.filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

    // 中文 bigram/trigram 提取：从 CJK 字符序列中提取 2-3 字子串
    const cjkRegex = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
    const cjkMatches = lower.match(cjkRegex);
    if (cjkMatches) {
      for (const segment of cjkMatches) {
        if (segment.length >= 2) {
          // 提取 bigram
          for (let i = 0; i <= segment.length - 2; i++) {
            const bigram = segment.slice(i, i + 2);
            if (!STOP_WORDS.has(bigram)) {
              keywords.push(bigram);
            }
          }
          // 提取 trigram（更精确）
          if (segment.length >= 3) {
            for (let i = 0; i <= segment.length - 3; i++) {
              const trigram = segment.slice(i, i + 3);
              if (!STOP_WORDS.has(trigram)) {
                keywords.push(trigram);
              }
            }
          }
        }
      }
    }

    return keywords;
  }

  /**
   * 关键词匹配：计算文本与关键词的匹配率
   */
  private keywordMatchScore(text: string, keywords: string[]): number {
    if (keywords.length === 0) return 0;
    const lower = text.toLowerCase();
    let matchCount = 0;
    for (const kw of keywords) {
      if (lower.includes(kw)) {
        matchCount++;
      }
    }
    return matchCount / keywords.length;
  }

  /**
   * 阶段 1：关键词召回
   *
   * 从实体仓库中用 summary + tags 做关键词匹配，返回 top 候选。
   */
  private keywordRecall(
    query: string,
    repository: EntityRepository,
    maxCandidates: number = MAX_KEYWORD_CANDIDATES,
  ): Array<{ entity: DataEntity; score: number }> {
    const keywords = this.extractKeywords(query);
    if (keywords.length === 0) return [];

    const all = repository.getAll();
    const scored: Array<{ entity: DataEntity; score: number }> = [];

    for (const entity of all) {
      // 受保护类型不参与搜索结果（它们是基础实体，不作为"检索到的知识"）
      if (PROTECTED_TYPES.has(entity.type)) continue;

      const summaryScore = this.keywordMatchScore(entity.summary, keywords);
      const tagsScore = entity.tags
        ? this.keywordMatchScore(entity.tags.join(' '), keywords)
        : 0;
      const contentScore = typeof entity.content === 'string'
        ? this.keywordMatchScore(entity.content.slice(0, 500), keywords) * 0.5
        : 0;

      const totalScore = summaryScore * 0.5 + tagsScore * 0.3 + contentScore * 0.2;
      if (totalScore > 0) {
        scored.push({ entity, score: totalScore });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxCandidates);
  }

  /**
   * 阶段 2：LLM 精排
   *
   * 对关键词召回的候选集，用 LLM 评分 0-1 的语义相关性。
   * LLM 不可用时跳过此阶段（回退到关键词分数）。
   */
  private async llmRerank(
    query: string,
    candidates: Array<{ entity: DataEntity; score: number }>,
    llm: LlmModule,
  ): Promise<Array<{ entity: DataEntity; score: number; reason: string }>> {
    if (candidates.length === 0) return [];

    // 构造 LLM 评分 prompt
    const items = candidates.map((c, i) => {
      const summary = c.entity.summary.slice(0, 200);
      const type = c.entity.type;
      return `${i + 1}. [type=${type}] ${summary}`;
    }).join('\n');

    const prompt = `You are a relevance scorer. Rate how relevant each entity is to the query.
Query: "${query}"

Entities:
${items}

Respond with ONLY a JSON array, each element: {"index": <1-based>, "score": <0.0-1.0>, "reason": "<brief>"}
Example: [{"index": 1, "score": 0.8, "reason": "directly relevant"}]`;

    try {
      const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 512 });
      if (!Array.isArray(result)) {
        // LLM 返回非数组，回退到关键词分数
        return candidates.map((c) => ({
          ...c,
          reason: 'keyword match (llm fallback)',
        }));
      }

      const scored = (result as Array<{
        index: number; score: number; reason: string;
      }>).map((r) => {
        const idx = r.index - 1;
        if (idx < 0 || idx >= candidates.length) return null;
        return {
          entity: candidates[idx].entity,
          score: Math.max(0, Math.min(1, r.score)),
          reason: r.reason || 'llm scored',
        };
      }).filter((x): x is NonNullable<typeof x> => x !== null);

      // 未被 LLM 评分的候选回退到关键词分数
      const scoredIndices = new Set(scored.map((s) => s.entity.id));
      for (const c of candidates) {
        if (!scoredIndices.has(c.entity.id)) {
          scored.push({
            entity: c.entity,
            score: c.score,
            reason: 'keyword match (llm skipped)',
          });
        }
      }

      scored.sort((a, b) => b.score - a.score);
      return scored;
    } catch {
      // LLM 调用失败，回退到关键词分数
      return candidates.map((c) => ({
        ...c,
        reason: 'keyword match (llm unavailable)',
      }));
    }
  }

  /**
   * 语义检索实体（RAG-lite）
   *
   * 两阶段流程：
   * 1. 关键词召回：从 summary + tags + content 做关键词匹配
   * 2. LLM 精排：对候选集评分排序
   *
   * @param query 查询文本（如任务描述、目标实体描述）
   * @param repository 实体仓库
   * @param maxResults 最大返回数
   * @returns 搜索结果列表（按相关性降序）
   */
  async search(
    query: string,
    repository: EntityRepository,
    maxResults: number = 10,
  ): Promise<EntitySearchResult[]> {
    // 阶段 1：关键词召回
    const candidates = this.keywordRecall(query, repository);
    if (candidates.length === 0) return [];

    // 阶段 2：LLM 精排（如果 LLM 可用）
    const llm = this.ctx?.getModule<LlmModule>('llm');
    let scored: Array<{ entity: DataEntity; score: number; reason: string }>;

    if (llm) {
      scored = await this.llmRerank(query, candidates, llm);
    } else {
      scored = candidates.map((c) => ({
        ...c,
        reason: 'keyword match',
      }));
    }

    return scored.slice(0, maxResults).map((s) => ({
      entity: s.entity,
      score: s.score,
      reason: s.reason,
    }));
  }

  /**
   * 为路线规划器补充语义相关实体
   *
   * 在路线规划前调用，用任务描述检索仓库中语义相关但类型不同的实体，
   * 补充到起始实体集合中（去重）。
   *
   * @param taskDescription 任务描述（用户输入）
   * @param currentEntities 当前已分析的起始实体
   * @param repository 实体仓库
   * @returns 合并去重后的实体列表
   */
  async enrichStartEntities(
    taskDescription: string,
    currentEntities: DataEntity[],
    repository: EntityRepository,
  ): Promise<DataEntity[]> {
    const results = await this.search(taskDescription, repository, 5);
    const existingIds = new Set(currentEntities.map((e) => e.id));
    const enriched = [...currentEntities];

    for (const result of results) {
      if (!existingIds.has(result.entity.id)) {
        // 标记检索来源
        enriched.push({
          ...result.entity,
          tags: [...(result.entity.tags ?? []), `rag:${result.score.toFixed(2)}`],
        });
        existingIds.add(result.entity.id);
      }
    }

    return enriched;
  }

  /**
   * 为路线规划器查找相关实体
   *
   * 根据起始和目标实体类型，检索仓库中可能对路径规划有用的实体。
   *
   * @param startEntities 起始实体集合
   * @param goalEntities 目标实体集合
   * @param repository 实体仓库
   * @returns 相关实体列表
   */
  async findByRelevance(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
    repository: EntityRepository,
  ): Promise<EntitySearchResult[]> {
    // 从目标实体的 description/summary 构建查询
    const goalDescriptions = goalEntities
      .map((e) => e.summary || (typeof e.content === 'string' ? e.content.slice(0, 100) : ''))
      .filter((s) => s.length > 0)
      .join(' ');

    if (!goalDescriptions) return [];

    return this.search(goalDescriptions, repository, 5);
  }

  // ====================================================================
  // 工具方法
  // ====================================================================

  /** 获取重要性评分器实例 */
  getScorer(): ImportanceScorer {
    return this.scorer;
  }

  /** 获取清理阈值 */
  getEvictThreshold(): number {
    return this.evictThreshold;
  }

  /** 获取归档目录路径 */
  getArchiveDir(): string | null {
    return this.maxArchiveDir;
  }
}

export default EntityManagerModule;
