/**
 * 锚点有限状态机：任务路线规划器（理念 11）
 *
 * 独立路线规划器，负责分析从当前锚点实体到目标锚点实体的可实现路径：
 * - 检查是否存在工具能直接从 start 转换到 goal
 * - 若不存在直接转换，标记需要中间锚点
 *
 * v1.4 改进（纯结构化匹配）：
 * - 阶段 1：精确结构化匹配（基于 tool.produces / tool.consumes）
 * - 阶段 2：启发式参数推断（类型推断 + 名称/description 模式匹配）
 * - 文本 fallback 已移除（所有工具必须在注册时显式声明 produces/consumes）
 *
 * 不依赖 AnchorPlanner，可独立使用。
 *
 * @module core/anchor/route-planner
 */

import type { DataEntity } from './types.js';
import type { ToolDescription, ToolRegistryLike, PlanningLLM } from './anchor-planner.js';
import { computeStateDiff, type StateDiff } from './state-diff.js';

/** 路线规划结果 */
export interface RouteResult {
  /** 是否可以直接转换（无需中间锚点） */
  direct: boolean;
  /** 是否需要中间锚点 */
  needsIntermediate: boolean;
  /** 匹配到的工具列表（如果 direct=true） */
  matchedTools: ToolDescription[];
}

/**
 * StateDiff 维度的路线规划结果（理念 9 治本）
 *
 * 把 start→goal 的工具匹配拆为 3 维独立分析：
 * - modifications: 实体从 before 变到 after 各需要什么工具
 * - additions: 新增实体由什么工具 produce
 * - removals: 不再需要的实体由什么工具 clean
 *
 * 综合判定：
 * - 当 modifications + additions + removals 全部有工具覆盖 → direct=true
 * - 缺少任一维度工具 → needsIntermediate=true
 */
export interface StateDiffRouteResult extends RouteResult {
  /** 完整的 StateDiff（additions / removals / modifications / unchanged） */
  stateDiff: StateDiff;
  /** 每个 modification 维度匹配的工具（key: `${beforeId}->${afterId}`） */
  modificationTools: Record<string, ToolDescription[]>;
  /** 每个 addition 维度匹配的工具（key: entity.id） */
  additionTools: Record<string, ToolDescription[]>;
  /** 每个 removal 维度匹配的工具（key: entity.id） */
  removalTools: Record<string, ToolDescription[]>;
  /** 哪些维度的变化没有工具覆盖 */
  uncovered: {
    modifications: DataEntity[];
    additions: DataEntity[];
    removals: DataEntity[];
  };
}

/**
 * 任务路线规划器（理念 11）
 *
 * 分析从起始数据实体集合到目标数据实体集合的可达路径，
 * 判断是否可直接转换或需要中间锚点桥接。
 */
export class RoutePlanner {
  private toolRegistry: ToolRegistryLike;
  private llm?: PlanningLLM;

  constructor(toolRegistry: ToolRegistryLike, llm?: PlanningLLM) {
    this.toolRegistry = toolRegistry;
    this.llm = llm;
  }

  /**
   * 规划从 startEntities 到 goalEntities 的路线
   *
   * 从 startEntities 和 goalEntities 中提取标签，检查是否存在工具能
   * 直接从 start 转换到 goal。
   *
   * @param startEntities - 起始锚点的数据实体列表
   * @param goalEntities - 目标锚点的数据实体列表
   * @param tools - 可用工具列表（若不传则使用构造函数传入的工具注册表）
   * @returns 路线规划结果
   */
  planRoute(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
    tools?: ToolDescription[],
  ): RouteResult {
    const toolList = tools ?? this.toolRegistry.getAll();
    const matched = this.findMatchingTools(startEntities, goalEntities, toolList);

    if (matched.length > 0) {
      return {
        direct: true,
        needsIntermediate: false,
        matchedTools: matched,
      };
    }

    return {
      direct: false,
      needsIntermediate: true,
      matchedTools: [],
    };
  }

  /**
   * LLM 增强的路线规划（理念 7 + 理念 11）
   *
   * 先执行同步结构化+文本匹配（planRoute），若匹配失败且 LLM 可用，
   * 再用 LLM 语义匹配判断工具是否能完成 start→goal 变换。
   *
   * 解决问题：工具 produces/consumes 声明不精确导致结构化匹配漏匹配，
   * 文本匹配又过于粗糙导致误匹配。LLM 能理解任务语义做精准判断。
   *
   * @param startEntities - 起始锚点的数据实体列表
   * @param goalEntities - 目标锚点的数据实体列表
   * @param tools - 可用工具列表（若不传则使用构造函数传入的工具注册表）
   * @returns 路线规划结果
   */
  // spec structured-tool-matching：planRouteWithLLM 已删除
  // 工具匹配走纯结构化（tool.consumes ⊇ startTypes && tool.produces ⊇ goalTypes）
  // 不需要 LLM 介入工具匹配，LLM 仅在"中间步骤规划"层（AnchorPlanner.suggestIntermediateEntities）介入

  /**
   * 查找能从 startEntities 转换到 goalEntities 的真实工具（排除内禀能力）
   *
   * v1.2 扩展 → spec structured-tool-matching：纯结构化匹配
   *   精确结构化：tool.consumes 覆盖所有 startTypes && tool.produces 覆盖所有 goalTypes
   *   不再有文本 fallback——所有工具必须在注册时显式声明 produces/consumes
   *   失败时返回空数组，让 planRecursive 决定是否调 LLM 建议中间实体
   *
   * @param startEntities - 起始实体列表
   * @param goalEntities - 目标实体列表
   * @param tools - 待匹配的工具列表
   * @returns 匹配的工具列表（纯结构化匹配，无文本 fallback）
   */
  private findMatchingTools(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
    tools: ToolDescription[],
  ): ToolDescription[] {
    const realTools = tools.filter((t) => t.kind !== 'intrinsic');

    // 唯一阶段：纯结构化匹配（基于 produces/consumes）
    const startTypes = new Set(startEntities.map((e) => e.type));
    const goalTypes = new Set(goalEntities.map((e) => e.type));
    return realTools.filter((tool) => {
      if (!tool.produces && !tool.consumes) return false;
      if (tool.consumes && !this.coversAll(tool.consumes, startTypes)) return false;
      if (tool.produces && !this.coversAll(tool.produces, goalTypes)) return false;
      return true;
    });
  }

  /**
   * 判断 declaredTypes 集合是否覆盖 required 集合中所有元素
   * v1.2 扩展 — 精确结构化匹配的核心判定
   */
  private coversAll(
    declaredTypes: string[],
    required: Set<string>,
  ): boolean {
    const declared = new Set(declaredTypes.map((t) => t.toLowerCase()));
    for (const r of required) {
      if (!declared.has(r.toLowerCase())) return false;
    }
    return true;
  }

  /**
   * 生成人类可读的实体标签
   *
   * @param entity - 数据实体
   * @returns 可读标签字符串
   */
  entityLabel(entity: DataEntity): string {
    return entity.summary ? `${entity.type}(${entity.summary})` : entity.type;
  }

  /**
   * 递归终止判定（Part II Task 16）
   *
   * 由 AnchorPlannerModule.planRecursive 在每层递归开始前调用，
   * 当任意终止条件命中时返回 stop=true，使规划器停止向下递归。
   *
   * 5 种终止条件（按优先级顺序）：
   * 1. route_direct   - RoutePlanner 已找到直达工具
   * 2. llm_empty      - LLM 没有返回任何中间锚点候选（无法继续二分）
   * 3. low_importance - 所有候选中间实体的重要性都低于阈值
   * 4. duplicate_types - 候选中已包含 start/goal 同样的类型（避免无限循环）
   * 5. max_depth_reached - 达到最大递归深度
   *
   * @param startEntities 起始实体列表
   * @param goalEntities 目标实体列表
   * @param candidates LLM 推荐的中间锚点候选
   * @param llmResponse LLM 响应元数据
   * @param depth 当前递归深度
   * @param maxDepth 最大允许递归深度
   * @returns 终止判定
   */
  shouldStopRecursion(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
    candidates: DataEntity[],
    llmResponse: { empty: boolean; entities: DataEntity[] },
    depth: number,
    maxDepth: number = 3,
  ): { stop: boolean; reason: string } {
    // 1. RoutePlanner 已找到直达工具
    const route = this.planRoute(startEntities, goalEntities);
    if (route.direct) {
      return { stop: true, reason: 'route_direct' };
    }

    // 2. LLM 未返回任何候选中间锚点
    if (llmResponse?.empty || candidates.length === 0) {
      return { stop: true, reason: 'llm_empty' };
    }

    // 3. 所有候选实体的 importance 都低于阈值
    //    简化实现：所有候选与 start/goal 共享 type 时视为 low_importance
    //    （真实打分由 ImportanceScorer 负责，调用方可过滤后再传入 candidates）
    const startTypes = new Set(startEntities.map((e) => e.type));
    const goalTypes = new Set(goalEntities.map((e) => e.type));
    const allLowImportance = candidates.every(
      (c) => startTypes.has(c.type) || goalTypes.has(c.type),
    );
    if (allLowImportance) {
      return { stop: true, reason: 'low_importance' };
    }

    // 4. 候选中已包含 start/goal 同样的类型
    const hasDuplicateType = candidates.some(
      (c) => startTypes.has(c.type) || goalTypes.has(c.type),
    );
    if (hasDuplicateType) {
      return { stop: true, reason: 'duplicate_types' };
    }

    // 5. 达到最大递归深度
    if (depth >= maxDepth) {
      return { stop: true, reason: 'max_depth_reached' };
    }

    return { stop: false, reason: '' };
  }

  /**
   * 基于 StateDiff 的多维度路线规划（理念 9 治本：拆分 3 维差异独立匹配工具）
   *
   * 与 planRoute 的关键区别：
   * - planRoute：把 start/goal 各取 [0] 个实体对做匹配 → 丢失多实体信息
   * - planRouteWithStateDiff：用 computeStateDiff 拆分 4 维（additions / removals / modifications / unchanged），
   *   对每维分别匹配工具，返回综合结果
   *
   * 综合判定：
   * - 所有 modifications / additions / removals 都有工具覆盖 → direct=true
   * - 缺少任一维度工具 → needsIntermediate=true（需要中间锚点或人工干预）
   *
   * @param startEntities 0a 起始锚点的实体列表
   * @param goalEntities 0b 目标锚点的实体列表
   * @param tools 可用工具列表（若不传则使用构造时传入的工具注册表）
   * @returns StateDiffRouteResult
   */
  planRouteWithStateDiff(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
    tools?: ToolDescription[],
  ): StateDiffRouteResult {
    const toolList = tools ?? this.toolRegistry.getAll();
    const realTools = toolList.filter((t) => t.kind !== 'intrinsic');

    // 步骤 1：拆分 3 维差异
    const diff = computeStateDiff(startEntities, goalEntities);

    // 步骤 2：对每个 modification 找能把 before 转成 after 的工具
    const modificationTools: Record<string, ToolDescription[]> = {};
    for (const m of diff.modifications) {
      const key = `${m.before.id}->${m.after.id}`;
      // 如果 before.type === after.type（content-only 变化），只要求 produce 匹配
      // 如果类型变化，findMatchingTools 的 startTypes/goalTypes 区分匹配
      if (m.before.type === m.after.type) {
        modificationTools[key] = this.findMatchingToolsForAddition(m.after, realTools);
      } else {
        // 类型变化：把 before/after 当作 1 对实体传给 findMatchingTools
        modificationTools[key] = this.findMatchingTools([m.before], [m.after], realTools);
      }
    }

    // 步骤 3：对每个 addition 找能 produce 这个 entity type 的工具
    const additionTools: Record<string, ToolDescription[]> = {};
    for (const added of diff.additions) {
      additionTools[added.id] = this.findMatchingToolsForAddition(added, realTools);
    }

    // 步骤 4：对每个 removal 找能 consume/clean 的工具（可选，多数情况可忽略）
    const removalTools: Record<string, ToolDescription[]> = {};
    for (const removed of diff.removals) {
      removalTools[removed.id] = this.findMatchingToolsForRemoval(removed, realTools);
    }

    // 步骤 5：统计未覆盖的维度
    const uncoveredModifications = diff.modifications
      .filter((m) => modificationTools[`${m.before.id}->${m.after.id}`].length === 0)
      .map((m) => m.after);
    const uncoveredAdditions = diff.additions.filter(
      (added) => additionTools[added.id].length === 0,
    );
    const uncoveredRemovals = diff.removals.filter(
      (removed) => removalTools[removed.id].length === 0,
    );

    const allCovered =
      uncoveredModifications.length === 0 &&
      uncoveredAdditions.length === 0 &&
      uncoveredRemovals.length === 0;

    // 步骤 6：合并所有匹配工具（去重）
    const allMatched = new Map<string, ToolDescription>();
    for (const list of [
      ...Object.values(modificationTools),
      ...Object.values(additionTools),
      ...Object.values(removalTools),
    ]) {
      for (const tool of list) {
        if (!allMatched.has(tool.name)) {
          allMatched.set(tool.name, tool);
        }
      }
    }
    const matchedTools = [...allMatched.values()];

    return {
      direct: allCovered,
      needsIntermediate: !allCovered,
      matchedTools,
      stateDiff: diff,
      modificationTools,
      additionTools,
      removalTools,
      uncovered: {
        modifications: uncoveredModifications,
        additions: uncoveredAdditions,
        removals: uncoveredRemovals,
      },
    };
  }

  /**
   * 为 addition 找能 produce 这个 entity type 的工具
   *
   * 判定逻辑：
   * - 精确结构化匹配：工具 produces 包含 added.type
   * - 启发式匹配（type 推断 + 名称/description 模式）
   *
   * 注：纯文本 fallback 已移除（v1.4 起所有工具必须显式声明 produces/consumes）
   */
  private findMatchingToolsForAddition(
    added: DataEntity,
    tools: ToolDescription[],
  ): ToolDescription[] {
    return tools.filter((tool) => {
      // 精确结构化匹配
      if (tool.produces) {
        const produces = tool.produces.map((t) => t.toLowerCase());
        if (produces.includes(added.type.toLowerCase())) return true;
      }
      // 启发式：name 模式 + description 摘要
      const text = `${tool.name} ${tool.description}`.toLowerCase();
      if (text.includes(added.type.toLowerCase())) return true;
      // summary 关键词匹配（限长 30 字符避免误匹配）
      if (added.summary && text.includes(added.summary.toLowerCase().slice(0, 30))) {
        return true;
      }
      return false;
    });
  }

  /**
   * 为 removal 找能 consume/clean 的工具
   *
   * 判定逻辑：
   * - 精确结构化匹配：工具 consumes 包含 removed.type
   * - 启发式匹配（type 推断 + 名称/description 模式）
   *
   * 多数情况 removals 不需要工具覆盖（实体自动过期或归档），所以返回空数组也是合法结果。
   */
  private findMatchingToolsForRemoval(
    removed: DataEntity,
    tools: ToolDescription[],
  ): ToolDescription[] {
    return tools.filter((tool) => {
      if (tool.consumes) {
        const consumes = tool.consumes.map((t) => t.toLowerCase());
        if (consumes.includes(removed.type.toLowerCase())) return true;
      }
      // 启发式：name 模式 + description 摘要
      const text = `${tool.name} ${tool.description}`.toLowerCase();
      if (text.includes(removed.type.toLowerCase())) return true;
      return false;
    });
  }
}

export default RoutePlanner;