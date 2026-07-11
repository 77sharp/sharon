/**
 * 锚点有限状态机：任务路线规划器（理念 11）
 *
 * 独立路线规划器，负责分析从当前锚点实体到目标锚点实体的可实现路径：
 * - 检查是否存在工具能直接从 start 转换到 goal
 * - 若不存在直接转换，标记需要中间锚点
 *
 * v1.2 改进（语义级工具能力建模）：
 * - 阶段 1：精确结构化匹配（基于 tool.produces / tool.consumes）
 * - 阶段 2：基于 name 模式 + description 文本匹配（启发式）
 * - 阶段 3：fallback 文本包含匹配（兼容旧行为）
 *
 * 不依赖 AnchorPlanner，可独立使用。
 *
 * @module core/anchor/route-planner
 */

import type { DataEntity } from './types.js';
import type { ToolDescription, ToolRegistryLike, PlanningLLM } from './anchor-planner.js';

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
  async planRouteWithLLM(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
    tools?: ToolDescription[],
  ): Promise<RouteResult> {
    // 阶段 1+2：结构化 + 文本匹配（同步）
    const syncResult = this.planRoute(startEntities, goalEntities, tools);
    if (syncResult.direct && syncResult.matchedTools.length > 0) {
      return syncResult;
    }

    // 阶段 3：LLM 语义匹配
    if (this.llm && startEntities.length > 0 && goalEntities.length > 0) {
      const toolList = tools ?? this.toolRegistry.getAll();
      const realTools = toolList.filter((t) => t.kind !== 'intrinsic');
      if (realTools.length > 0) {
        try {
          const llmMatched = await this.llm.matchToolsSemantic({
            start: startEntities[0],
            goal: goalEntities[0],
            tools: realTools,
          });
          if (llmMatched.length > 0) {
            const matched = realTools.filter((t) => llmMatched.includes(t.name));
            if (matched.length > 0) {
              return { direct: true, needsIntermediate: false, matchedTools: matched };
            }
          }
        } catch {
          // LLM 匹配失败时回退到同步结果
        }
      }
    }

    return syncResult;
  }

  /**
   * 查找能从 startEntities 转换到 goalEntities 的真实工具（排除内禀能力）
   *
   * v1.2 三阶段匹配（语义级工具能力建模）：
   *   阶段 1（精确结构化）：tool.consumes 覆盖所有 startTypes && tool.produces 覆盖所有 goalTypes
   *   阶段 2（文本匹配）：fallback 到现有 entity labels 文本匹配
   *
   * 精确结构化匹配的精确度依赖于 produces/consumes 声明的准确性。
   * `ToolRegistrarModule.inferProduces/inferConsumes` 提供启发式推断
   * （从 name 模式 + parameters schema + description 推断）。
   *
   * @param startEntities - 起始实体列表
   * @param goalEntities - 目标实体列表
   * @param tools - 待匹配的工具列表
   * @returns 匹配的工具列表
   */
  private findMatchingTools(
    startEntities: DataEntity[],
    goalEntities: DataEntity[],
    tools: ToolDescription[],
  ): ToolDescription[] {
    const realTools = tools.filter((t) => t.kind !== 'intrinsic');

    // 阶段 1：精确结构化匹配（基于 produces/consumes）
    const startTypes = new Set(startEntities.map((e) => e.type));
    const goalTypes = new Set(goalEntities.map((e) => e.type));
    const structuralMatches = realTools.filter((tool) => {
      if (!tool.produces && !tool.consumes) return false;
      if (tool.consumes && !this.coversAll(tool.consumes, startTypes)) return false;
      if (tool.produces && !this.coversAll(tool.produces, goalTypes)) return false;
      return true;
    });

    if (structuralMatches.length > 0) {
      return structuralMatches;
    }

    // 阶段 2：fallback 文本匹配（兼容旧行为）
    return realTools.filter((tool) => {
      const text = `${tool.name} ${tool.description}`.toLowerCase();
      const matchesAnyStart = startEntities.some((start) => {
        const labels = this.entityLabels(start);
        return this.matchesLabels(labels, text);
      });
      const matchesAnyGoal = goalEntities.some((goal) => {
        const labels = this.entityLabels(goal);
        return this.matchesLabels(labels, text);
      });
      return matchesAnyStart && matchesAnyGoal;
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
   * 判断工具文本是否匹配实体的标签集合
   * 有强标签（summary 关键词）时只使用强标签；否则回退到弱标签（type）
   *
   * @param labels - 实体标签（强/弱）
   * @param text - 工具名称+描述的文本（小写）
   * @returns 是否匹配
   */
  private matchesLabels(
    labels: { strong: string[]; weak: string[] },
    text: string,
  ): boolean {
    const strong = labels.strong.filter(Boolean).map((l) => l.toLowerCase());
    if (strong.length > 0) {
      return strong.some((label) => text.includes(label));
    }
    const weak = labels.weak.filter(Boolean).map((l) => l.toLowerCase());
    return weak.some((label) => text.includes(label));
  }

  /**
   * 停用词集合 — 这些词不应作为强标签，因为它们在工具描述中普遍出现，
   * 会导致几乎所有工具都匹配（误判直达）。
   */
  private static readonly STOP_WORDS = new Set([
    'a', 'an', 'the', 'for', 'from', 'with', 'to', 'in', 'of', 'and', 'or',
    'is', 'are', 'be', 'as', 'at', 'by', 'on', 'it', 'this', 'that',
    'into', 'about', 'which', 'what', 'who', 'how', 'when', 'where',
  ]);

  /**
   * 获取用于匹配工具文本的实体标签（强/弱两组）
   *
   * 弱标签始终包含实体 type；强标签从 summary 中提取核心词，
   * 但 user_input 类型例外——只保留类型标签，避免用户具体内容干扰匹配。
   * 停用词和过短词（<3 字符）会被过滤，避免误匹配。
   *
   * @param entity - 数据实体
   * @returns 强弱标签集合
   */
  private entityLabels(entity: DataEntity): { strong: string[]; weak: string[] } {
    const strong: string[] = [];
    const weak: string[] = [entity.type];

    if (entity.summary) {
      if (entity.type === 'user_input') {
        // 用户输入的具体内容不应作为工具匹配依据，只保留类型标签
        strong.push('user_input');
      } else {
        // 提取摘要中的核心词作为强标签，过滤停用词和过短词
        const normalized = entity.summary
          .toLowerCase()
          .replace(/[^a-z0-9_]+/g, ' ')
          .trim();
        for (const word of normalized.split(/\s+/).filter(Boolean)) {
          if (word.length >= 3 && !RoutePlanner.STOP_WORDS.has(word)) {
            strong.push(word);
          }
        }
      }
    }

    return { strong, weak };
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
}

export default RoutePlanner;