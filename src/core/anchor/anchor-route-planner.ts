/**
 * 锚点有限状态机：路线锚点规划器（理念 12）
 *
 * 从可实现路径中找到拥有重要实体变化的中间情景锚点，
 * 或判断不需要新增锚点。
 *
 * 集成 ImportanceScorer 评估候选中间实体的重要性（理念 3、13）：
 * - 调用 LLM 获取候选中间实体
 * - 使用 ImportanceScorer 对每个候选实体评分
 * - 选择分数最高且超过阈值的候选作为中间锚点
 * - 否则返回 null，表示不需要新增锚点
 *
 * 不修改 AnchorPlanner 或 ImportanceScorer，可独立使用。
 *
 * @module core/anchor/anchor-route-planner
 */

import { randomUUID } from 'node:crypto';
import type {
  Anchor,
  DataEntity,
  DataEntityType,
  EntityRequirement,
} from './types.js';
import type {
  PlanningLLM,
  IntermediateCandidate,
  ToolDescription,
} from './anchor-planner.js';
import type { ImportanceScorer } from './importance-scorer.js';

/** 中间锚点结果 */
export interface MiddleAnchorResult {
  /** 中间数据实体 */
  middleEntity: DataEntity;
  /** 基于中间实体构建的锚点 */
  anchor: Anchor;
}

/**
 * 路线锚点规划器（理念 12）
 *
 * 从可实现路径中寻找最重要实体变化的中间情景锚点。
 */
export class AnchorRoutePlanner {
  private llm: PlanningLLM;
  private importanceThreshold: number;

  /**
   * @param llm 规划 LLM，用于建议中间实体
   * @param importanceThreshold 候选中间实体的重要性阈值，默认 0.4
   */
  constructor(llm: PlanningLLM, importanceThreshold: number = 0.4) {
    this.llm = llm;
    this.importanceThreshold = importanceThreshold;
  }

  /**
   * 寻找中间情景锚点
   *
   * 调用 LLM 建议中间实体候选，使用 ImportanceScorer 评分，
   * 选择分数最高且超过阈值的候选构建中间锚点。
   *
   * @param start - 起始数据实体
   * @param goal - 目标数据实体
   * @param tools - 可用工具列表
   * @param scorer - 重要性评分器
   * @param repository - 可选实体仓库（用于依赖链深度计算）
   * @returns 中间锚点结果，或 null 表示不需要新增锚点
   */
  async findMiddleAnchor(
    start: DataEntity,
    goal: DataEntity,
    tools: ToolDescription[],
    scorer: ImportanceScorer,
    repository?: { findById: (id: string) => DataEntity | undefined },
  ): Promise<MiddleAnchorResult | null> {
    // 1. 调用 LLM 获取候选中间实体
    let candidates: IntermediateCandidate[] = [];
    try {
      candidates = await this.llm.suggestIntermediateEntities({
        start,
        goal,
        tools,
        maxCandidates: 3,
      });
    } catch {
      // LLM 调用失败 → 不需要新增锚点
      return null;
    }

    // 2. 无候选 → 不需要新增锚点
    if (!candidates || candidates.length === 0) {
      return null;
    }

    // Part II Task 17 治本：构造 taskContext，让 scorer 评估"与任务的相关性"
    // startTypes/goalTypes 用单个 type 即可（findMiddleAnchor 一次只处理 start→goal）
    const taskContext = {
      startTypes: new Set<DataEntityType>([start.type]),
      goalTypes: new Set<DataEntityType>([goal.type]),
    };

    // 3. 对每个候选实体评分，选择分数最高且超过阈值的
    let bestEntity: DataEntity | null = null;
    let bestScore = -1;

    for (const candidate of candidates) {
      const entity = this.toDataEntity(candidate);

      // 跳过与 start 或 goal 完全相同的实体
      if (this.isSameEntity(entity, start) || this.isSameEntity(entity, goal)) {
        continue;
      }

      // 跳过类型与 start 或 goal 相同的候选（中间锚点必须是不同类型）
      // 否则 planner 会选 draft_output 作为"中间锚点"，导致 EFSM 退化为无意义的首尾相同链
      if (entity.type === start.type || entity.type === goal.type) {
        continue;
      }

      // Part II Task 17 治本：传入 taskContext，让评分反映"与任务目标的相关性"
      // 命中 start/goal 的中间实体 ×1.5，类型与 start 不同的中间实体 +0.2（变化幅度加成）
      // 实际效果：让"有真正类型变化的"中间实体评分更高，伪路径候选被压制
      const score = scorer.score(entity, repository, taskContext);
      if (score > bestScore) {
        bestScore = score;
        bestEntity = entity;
      }
    }

    // 4. 没有有效候选或最高分低于阈值 → 不需要新增锚点
    if (!bestEntity || bestScore < this.importanceThreshold) {
      return null;
    }

    // 5. 构建 Anchor 并返回结果
    const anchor = this.buildAnchor(start, bestEntity);

    return { middleEntity: bestEntity, anchor };
  }

  /**
   * 根据中间实体构建 Anchor（理念 14：Anchor 纯声明式，无 outputEntity）
   *
   * - id: middle_anchor_${randomUUID().slice(0,8)}
   * - name: ${start.type} -> ${middleEntity.type}
   * - inputEntities: [toRequirement(start)]
   */
  private buildAnchor(start: DataEntity, middle: DataEntity): Anchor {
    return {
      id: `middle_anchor_${randomUUID().slice(0, 8)}`,
      name: `${start.type} -> ${middle.type}`,
      inputEntities: [this.toRequirement(start)],
    };
  }

  /** 将数据实体转换为实体需求 */
  private toRequirement(entity: DataEntity, mustExist: boolean = true): EntityRequirement {
    return {
      type: entity.type,
      mustExist,
      description: entity.summary || `${entity.type} entity`,
    };
  }

  /** 将 LLM 返回的候选转换为数据实体 */
  private toDataEntity(candidate: {
    type: DataEntityType;
    description: string;
  }): DataEntity {
    return {
      id: `entity_${randomUUID().slice(0, 8)}`,
      type: candidate.type,
      content: candidate.description,
      provenance: { anchorId: 'route-planner', llm: true },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: candidate.description,
    };
  }

  /** 判断两个实体是否表示同一目标 */
  private isSameEntity(a: DataEntity, b: DataEntity): boolean {
    return a.type === b.type && (a.summary || '') === (b.summary || '');
  }

  /** 生成人类可读的实体标签 */
  private entityLabel(entity: DataEntity): string {
    return entity.summary ? `${entity.type}(${entity.summary})` : entity.type;
  }
}

export default AnchorRoutePlanner;