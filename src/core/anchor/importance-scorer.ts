/**
 * 锚点有限状态机：实体重要性评分器
 * 为 DataEntity 计算 0-1 的重要性分数
 *
 * 评分规则（启发式）：
 * - user_input / system_stance / user_entity = 1.0
 * - final_output = 0.9
 * - user_profile = 0.85
 * - draft_output = 0.7
 * - 距 user_input 依赖链越近越高
 * - tool_result = 0.5
 * - intermediate_data = 0.3
 * - document / file 大小 > 100KB = +0.2
 */

import type { DataEntity, DataEntityType } from './types.js';

const TYPE_BASE: Record<DataEntityType, number> = {
  user_input: 1.0,
  user_entity: 1.0,
  system_stance: 1.0,
  expected_user_entity: 1.0,   // 0b 预期用户状态（理念 10：自然语言任务成功的判定基准）
  expected_system_stance: 1.0, // 0b 预期系统语气状态
  user_profile: 0.85,
  final_output: 0.9,
  draft_output: 0.7,
  document: 0.5,
  file: 0.5,
  folder: 0.4,
  tool_result: 0.5,
  intermediate_data: 0.3,
  verification_report: 0.6,
  // 工具自创相关（v1.2 Phase 5 引入）
  tool_registration_request: 0.7,
  tool_registered: 0.6,
  tool_registration_rejected: 0.4,
};

/** 评分器选项 */
export interface ImportanceScorerOptions {
  /** 自定义类型基础分；缺省用 TYPE_BASE */
  typeBase?: Partial<Record<DataEntityType, number>>;
  /** 大文件加分阈值（bytes），默认 100KB */
  largeFileThreshold?: number;
  /** 大文件加分幅度，默认 0.2 */
  largeFileBoost?: number;
}

/** 评分器 */
export class ImportanceScorer {
  private typeBase: Record<string, number>;
  private largeFileThreshold: number;
  private largeFileBoost: number;

  constructor(options: ImportanceScorerOptions = {}) {
    this.typeBase = { ...TYPE_BASE, ...(options.typeBase ?? {}) };
    this.largeFileThreshold = options.largeFileThreshold ?? 102400;
    this.largeFileBoost = options.largeFileBoost ?? 0.2;
  }

  /**
   * 计算单个实体的重要性分数
   * @param entity 待评分的实体
   * @param repository 当前仓库（用于依赖链深度计算）
   * @param taskContext 可选的任务上下文（Part II Task 17：任务相关性评分）
   *                    - startTypes: 起始锚点实体类型集合
   *                    - goalTypes:  目标锚点实体类型集合
   */
  score(
    entity: DataEntity,
    repository?: { findById: (id: string) => DataEntity | undefined },
    taskContext?: {
      startTypes: Set<DataEntityType>;
      goalTypes: Set<DataEntityType>;
    },
  ): number {
    let base = this.typeBase[entity.type] ?? 0.5;

    // 1. 依赖链深度加成：距 user_input 越近越高
    if (repository) {
      const depth = this.depthToUserInput(entity, repository);
      if (depth >= 0) {
        // 距离 0 = 0.2 加成，距离 3+ = 0 加成
        const depthBoost = Math.max(0, 0.2 * (1 - depth / 4));
        base += depthBoost;
      }
    }

    // 2. 验证状态加成
    if (entity.verified) {
      base += 0.05;
    }

    // 3. 大文件加分（仅 file/document）
    if (entity.type === 'file' || entity.type === 'document') {
      const size = this.estimateSize(entity);
      if (size > this.largeFileThreshold) {
        base += this.largeFileBoost;
      }
    }

    // 4. 标签加成：含 'critical' / 'important' 标签 +0.1
    if (entity.tags?.some((t) => ['critical', 'important', 'pinned'].includes(t))) {
      base += 0.1;
    }

    // 5. Part II Task 17：任务相关性评分
    //    命中 startTypes/goalTypes 的实体更相关（×1.5）；
    //    未命中的视为边缘信息（×0.5）
    //    变化幅度加成：与 start 不同类型的实体加分（"实体变化"是规划的核心）
    if (taskContext) {
      const isStartType = taskContext.startTypes.has(entity.type);
      const isGoalType = taskContext.goalTypes.has(entity.type);
      const taskRelevance = isStartType || isGoalType ? 1.5 : 0.5;
      const changeMagnitudeBoost = isStartType ? 0 : 0.2;
      base = base * taskRelevance + changeMagnitudeBoost;
    }

    // 钳位到 0-1
    return Math.max(0, Math.min(1, base));
  }

  /** 估算 entity.content 的字节大小 */
  private estimateSize(entity: DataEntity): number {
    if (typeof entity.content === 'string') {
      return Buffer.byteLength(entity.content, 'utf-8');
    }
    try {
      return Buffer.byteLength(JSON.stringify(entity.content), 'utf-8');
    } catch {
      return 0;
    }
  }

  /** BFS 找 user_input 距离 */
  private depthToUserInput(
    entity: DataEntity,
    repository: { findById: (id: string) => DataEntity | undefined },
  ): number {
    if (entity.type === 'user_input') return 0;
    const visited = new Set<string>([entity.id]);
    const queue: Array<{ id: string; depth: number }> = entity.dependencies.map((id) => ({ id, depth: 1 }));
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur.id)) continue;
      visited.add(cur.id);
      const dep = repository.findById(cur.id);
      if (!dep) continue;
      if (dep.type === 'user_input') return cur.depth;
      if (cur.depth < 5) {
        for (const childId of dep.dependencies) {
          if (!visited.has(childId)) {
            queue.push({ id: childId, depth: cur.depth + 1 });
          }
        }
      }
    }
    return -1;
  }

  /**
   * 批量评分 + 回写到 entity.importance
   *
   * Part II Task 17 集成点：传 taskContext 可让与当前任务相关的实体
   * 评分更高（×1.5），无关实体评分更低（×0.5），
   * 配合 buildForAnchor 在 token 预算内选最有价值的实体。
   *
   * @returns 评分后的实体列表（带 importance）
   */
  scoreAll(
    entities: DataEntity[],
    repository: { findById: (id: string) => DataEntity | undefined },
    taskContext?: {
      startTypes: Set<DataEntityType>;
      goalTypes: Set<DataEntityType>;
    },
  ): DataEntity[] {
    return entities.map((e) => {
      const importance = this.score(e, repository, taskContext);
      if (e.importance !== importance) {
        return { ...e, importance };
      }
      return e;
    });
  }

  /**
   * 按重要性排序（降序）
   * spec fix-user-input-cumulative Task 5：二级 tie-break 按 createdAt 降序
   * - 主排序键：importance 降序（数值大者优先）
   * - 二级排序键：createdAt 降序（最新者优先；处理 importance 相同时多轮 user_input
   *   累积导致 LLM 看到旧输入的问题——同 type 同分数时让最新一条排前面进入 context）
   */
  sortByImportance(entities: DataEntity[]): DataEntity[] {
    return [...entities].sort((a, b) => {
      const impDiff = (b.importance ?? 0) - (a.importance ?? 0);
      if (impDiff !== 0) return impDiff;
      // tie-break：createdAt 降序（最新优先）
      return (b.createdAt ?? 0) - (a.createdAt ?? 0);
    });
  }
}

export default ImportanceScorer;
