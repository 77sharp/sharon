/**
 * 锚点有限状态机：递归二分锚点规划器
 */

import { randomUUID } from 'node:crypto';
import type { Anchor, DataEntity, DataEntityType, EntityRequirement } from './types.js';
import { RoutePlanner, type StateDiffRouteResult } from './route-planner.js';

/** 工具描述，用于规划器匹配数据实体转换 */
export interface ToolDescription {
  /** 工具名称 */
  name: string;
  /** 工具功能描述 */
  description: string;
  /** 能力来源：真实工具 / 内禀能力（如 LLM 直接生成） */
  kind?: 'tool' | 'intrinsic';
  /**
   * 工具产出的实体类型列表（v1.2 扩展 — 语义级工具能力建模）
   * RoutePlanner 优先用此做精确结构化匹配
   * spec structured-tool-matching：强类型化，编译期保证是有效 DataEntityType
   */
  produces?: DataEntityType[];
  /**
   * 工具消费的实体类型列表（v1.2 扩展 — 语义级工具能力建模）
   * RoutePlanner 优先用此做精确结构化匹配
   * spec structured-tool-matching：强类型化，编译期保证是有效 DataEntityType
   */
  consumes?: DataEntityType[];
}

/** LLM 建议的中间实体候选（可携带工具建议） */
export interface IntermediateCandidate {
  /** 中间实体类型 */
  type: DataEntityType;
  /** 中间实体描述 */
  description: string;
  /** 该步骤建议使用的工具名称列表 */
  tools?: string[];
}

/** 工具注册表最小接口 */
export interface ToolRegistryLike {
  /** 获取所有可用工具 */
  getAll(): ToolDescription[];
}

/** 规划 LLM 接口（理念 7：LLM 作为通用工具模块） */
export interface PlanningLLM {
  suggestIntermediateEntities(params: {
    start: DataEntity;
    goal: DataEntity;
    tools: ToolDescription[];
    maxCandidates: number;
  }): Promise<IntermediateCandidate[]>;

  /**
   * LLM 工具选择：当 RoutePlanner 结构化匹配失败时，
   * 由 LLM 根据任务语义选择最合适的工具。
   *
   * 解决工具 produces 声明不精确导致匹配失败的问题：
   * 大多数工具 produces=['tool_result']，无法匹配 tool_result→file 等 transition。
   * LLM 能理解任务语义，选择正确的工具（如 web_search 用于搜索、execute_shell_command 用于下载）。
   *
   * spec structured-tool-matching：仅在"中间锚点工具选择"层介入，不参与 RoutePlanner 结构化匹配
   */
  selectTools(params: {
    start: DataEntity;
    goal: DataEntity;
    tools: ToolDescription[];
  }): Promise<string[]>;
}

/** 规划器选项 */
export interface AnchorPlannerOptions {
  /** 最大递归深度，默认 5 */
  maxDepth?: number;
  /** RoutePlanner 实例（可选；未传则用 toolRegistry 自动创建） */
  routePlanner?: RoutePlanner;
}

/** 多实体规划结果 */
export interface MultiEntityPlanResult {
  /** 规划出的锚点链 */
  anchors: Anchor[];
  /** StateDiffRouteResult（用于上层决策） */
  stateDiffResult: StateDiffRouteResult;
  /** 未覆盖的维度（同 stateDiffResult.uncovered） */
  uncovered: StateDiffRouteResult['uncovered'];
}

/** 递归二分锚点规划器 */
export class AnchorPlanner {
  private toolRegistry: ToolRegistryLike;
  private llm: PlanningLLM;
  private maxDepth: number;
  private routePlanner: RoutePlanner;

  constructor(toolRegistry: ToolRegistryLike, llm: PlanningLLM, options?: AnchorPlannerOptions) {
    this.toolRegistry = toolRegistry;
    this.llm = llm;
    this.maxDepth = options?.maxDepth ?? 5;
    this.routePlanner =
      options?.routePlanner ??
      new RoutePlanner(toolRegistry, llm);
  }

  /** 规划从 startEntity 到 goalEntity 的锚点链 */
  async plan(startEntity: DataEntity, goalEntity: DataEntity): Promise<Anchor[]> {
    return this.planRecursive(startEntity, goalEntity, 0);
  }

  /**
   * 多实体规划（理念 9 治本：用 StateDiff 拆分 3 维差异独立规划）
   *
   * 与 plan() 的关键区别：
   * - plan()：单对实体，规划 start→goal 单条路径
   * - planMultiEntity()：多实体集合，拆 3 维差异独立规划
   *   - modifications: 每个 modification 用 matchedTools 构造锚点
   *   - additions: 每个 addition 用 matchedTools 构造锚点（缺工具时尝试 LLM 建议）
   *   - removals: 通常不需要锚点（直接归档）
   *
   * 流程：
   * 1. 调用 routePlanner.planRouteWithStateDiff 拆 3 维
   * 2. 对每个有工具覆盖的 modification/addition，用 matchedTools 构造锚点
   * 3. 对 uncovered 维度，逐个调用 planRecursive 尝试 LLM 建议
   * 4. 合并所有锚点为最终列表
   *
   * @param startEntities 0a 起始锚点的实体列表
   * @param goalEntities 0b 目标锚点的实体列表
   * @returns MultiEntityPlanResult
   */
  async planMultiEntity(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
  ): Promise<MultiEntityPlanResult> {
    // 步骤 1：用 RoutePlanner.planRouteWithStateDiff 拆 3 维
    const stateDiffResult = this.routePlanner.planRouteWithStateDiff(
      startEntities,
      goalEntities,
    );

    const allAnchors: Anchor[] = [];
    const seenAnchorKeys = new Set<string>();

    // 步骤 2a：对有工具覆盖的 modification 构造锚点
    for (const m of stateDiffResult.stateDiff.modifications) {
      const key = `${m.before.id}->${m.after.id}`;
      const tools = stateDiffResult.modificationTools[key] ?? [];
      if (tools.length > 0) {
        const anchor = this.buildAnchorWithTools(m.before, m.after, tools.map((t) => t.name));
        const dedupKey = anchor.id;
        if (!seenAnchorKeys.has(dedupKey)) {
          allAnchors.push(anchor);
          seenAnchorKeys.add(dedupKey);
        }
      } else {
        // 未覆盖：尝试 LLM 建议的递归规划
        try {
          const sub = await this.plan(m.before, m.after);
          for (const a of sub) {
            if (!seenAnchorKeys.has(a.id)) {
              allAnchors.push(a);
              seenAnchorKeys.add(a.id);
            }
          }
        } catch {
          // 单个 modification 失败不阻断其他
        }
      }
    }

    // 步骤 2b：对有工具覆盖的 addition 构造锚点
    for (const added of stateDiffResult.stateDiff.additions) {
      const tools = stateDiffResult.additionTools[added.id] ?? [];
      // 起点：从 startEntities 选最相关的（类型匹配或第一个）
      const start = this.pickAdditionStart(startEntities, added);
      if (tools.length > 0) {
        const anchor = this.buildAnchorWithTools(start, added, tools.map((t) => t.name));
        const dedupKey = anchor.id;
        if (!seenAnchorKeys.has(dedupKey)) {
          allAnchors.push(anchor);
          seenAnchorKeys.add(dedupKey);
        }
      } else {
        // 未覆盖：尝试 planAddition（递归 LLM 建议）
        const additionAnchors = await this.planAddition(startEntities, added);
        for (const a of additionAnchors) {
          if (!seenAnchorKeys.has(a.id)) {
            allAnchors.push(a);
            seenAnchorKeys.add(a.id);
          }
        }
      }
    }

    // 步骤 2c：removals 通常不需要锚点（实体由实体管理器自动归档）

    return {
      anchors: allAnchors,
      stateDiffResult,
      uncovered: stateDiffResult.uncovered,
    };
  }

  /**
   * 为 addition 选择最相关的起点（从 startEntities 中）
   * 优先级：同类型 > 同 summary 关键词 > 第一个
   */
  private pickAdditionStart(
    startEntities: DataEntity[],
    added: DataEntity,
  ): DataEntity {
    if (startEntities.length === 0) return added;
    // 同类型优先
    const sameType = startEntities.find((e) => e.type === added.type);
    if (sameType) return sameType;
    // summary 关键词匹配
    if (added.summary) {
      const summaryMatch = startEntities.find((e) =>
        e.summary && added.summary && e.summary.toLowerCase().includes(added.summary.toLowerCase().slice(0, 10)),
      );
      if (summaryMatch) return summaryMatch;
    }
    return startEntities[0];
  }

  /**
   * 规划单个 addition：从 startEntities 中找出最近的起点，规划到 added
   *
   * 策略：
   * 1. 如果 added 本身有工具直达（produces match）→ 用 RoutePlanner 验证 + planRecursive
   * 2. 否则调用 LLM.suggestIntermediateEntities 找中间实体
   * 3. 都没有 → 用内禀能力兜底（fallbackToIntrinsic）
   */
  private async planAddition(
    startEntities: DataEntity[],
    added: DataEntity,
  ): Promise<Anchor[]> {
    // 起点选择：startEntities 中第一个未 modified 的实体，或第一个实体
    const start = startEntities[0] ?? added;
    try {
      // 直接尝试 planRecursive（内部会处理 canTransformDirectly + LLM 建议）
      return await this.planRecursive(start, added, 0);
    } catch {
      // 失败时返回空数组（让上层处理 uncovered）
      return [];
    }
  }

  private async planRecursive(
    startEntity: DataEntity,
    goalEntity: DataEntity,
    depth: number,
  ): Promise<Anchor[]> {
    if (depth > this.maxDepth) {
      throw new Error(`Anchor planning exceeded maximum recursion depth (${this.maxDepth})`);
    }

    // 1. 检查是否有真实工具可直接转换（排除内禀能力）
    if (this.canTransformDirectly(startEntity, goalEntity)) {
      return [this.buildDirectAnchor(startEntity, goalEntity)];
    }

    // 2. 请求 LLM 建议中间实体（可携带工具建议）
    let candidates: IntermediateCandidate[] = [];
    try {
      candidates = await this.llm.suggestIntermediateEntities({
        start: startEntity,
        goal: goalEntity,
        tools: this.toolRegistry.getAll(),
        maxCandidates: 3,
      });
    } catch {
      // LLM 调用失败 → 回退到内禀能力单锚点
      return this.fallbackToIntrinsic(startEntity, goalEntity);
    }

    // 3. 无中间实体候选 → 回退到内禀能力单锚点（简单对话场景）
    if (!candidates || candidates.length === 0) {
      return this.fallbackToIntrinsic(startEntity, goalEntity);
    }

    // 4. 尝试每个候选中间实体
    for (const candidate of candidates) {
      const middle = this.toDataEntity(candidate);
      if (this.isSameEntity(middle, startEntity) || this.isSameEntity(middle, goalEntity)) {
        continue;
      }

      // 若 LLM 建议了工具，直接用建议工具构建锚点（绕过 canTransformDirectly）
      // 否则用标签匹配检查 start→middle 是否可达
      if (candidate.tools && candidate.tools.length > 0) {
        const leftAnchor = this.buildAnchorWithTools(startEntity, middle, candidate.tools);
        try {
          const right = await this.planRecursive(middle, goalEntity, depth + 1);
          return [leftAnchor, ...right];
        } catch {
          continue;
        }
      } else if (this.canTransformDirectly(startEntity, middle)) {
        try {
          const left = await this.planRecursive(startEntity, middle, depth + 1);
          const right = await this.planRecursive(middle, goalEntity, depth + 1);
          return left.concat(right);
        } catch {
          continue;
        }
      }
    }

    // 5. 所有候选都失败 → 回退到内禀能力单锚点
    return this.fallbackToIntrinsic(startEntity, goalEntity);
  }

  /**
   * 回退到内禀能力单锚点（如 generate_final_output）
   * 当无真实工具可直达、且 LLM 无法建议可行中间实体时使用。
   * 若无内禀能力可用，则抛出异常（真正无路径）。
   */
  private fallbackToIntrinsic(start: DataEntity, goal: DataEntity): Anchor[] {
    const intrinsicTools = this.toolRegistry
      .getAll()
      .filter((t) => t.kind === 'intrinsic');

    if (intrinsicTools.length === 0) {
      throw new Error(
        `No feasible path for ${this.entityLabel(start)} -> ${this.entityLabel(goal)}: no real tools match and no intrinsic fallback available`,
      );
    }

    return [this.buildAnchorWithTools(start, goal, intrinsicTools.map((t) => t.name))];
  }

  /** 构建一个使用指定工具列表的锚点（用于 LLM 建议工具或内禀回退） */
  private buildAnchorWithTools(
    start: DataEntity,
    goal: DataEntity,
    tools: string[],
  ): Anchor {
    // 把工具名编码到 anchor name 中，便于跟踪和调试
    const toolTag = tools.length > 0 ? ` [${tools.join(',')}]` : '';
    return {
      id: `anchor_${randomUUID().slice(0, 8)}`,
      name: `${this.entityLabel(start)} -> ${this.entityLabel(goal)}${toolTag}`,
      inputEntities: [this.toRequirement(start)],
      ...(tools.length > 0 ? { tools } : {}),
    };
  }

  /**
   * 判断是否存在工具可以直接从 start 转换到 goal
   * spec structured-tool-matching：使用 RoutePlanner 的纯结构化匹配
   * （tool.consumes ⊇ {start.type} && tool.produces ⊇ {goal.type}）
   */
  private canTransformDirectly(start: DataEntity, goal: DataEntity): boolean {
    const route = this.routePlanner.planRoute([start], [goal]);
    return route.direct && route.matchedTools.length > 0;
  }

  /**
   * spec structured-tool-matching：findMatchingTools 已删除
   * 直接使用 RoutePlanner.planRoute 做结构化匹配
   */

  /**
   * 构建一个直接转换锚点
   */
  private buildDirectAnchor(start: DataEntity, goal: DataEntity): Anchor {
    return {
      id: `anchor_${randomUUID().slice(0, 8)}`,
      name: `${this.entityLabel(start)} -> ${this.entityLabel(goal)}`,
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
  private toDataEntity(candidate: { type: DataEntityType; description: string }): DataEntity {
    return {
      id: `entity_${randomUUID().slice(0, 8)}`,
      type: candidate.type,
      content: candidate.description,
      provenance: { anchorId: 'planner', llm: true },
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
