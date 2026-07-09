/**
 * 锚点有限状态机：递归二分锚点规划器
 */

import { randomUUID } from 'node:crypto';
import type { Anchor, DataEntity, DataEntityType, EntityRequirement } from './types.js';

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
   */
  produces?: string[];
  /**
   * 工具消费的实体类型列表（v1.2 扩展 — 语义级工具能力建模）
   * RoutePlanner 优先用此做精确结构化匹配
   */
  consumes?: string[];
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
   * LLM 工具选择：当 RoutePlanner 结构化/文本匹配均失败时，
   * 由 LLM 根据任务语义选择最合适的工具。
   *
   * 解决工具 produces 声明不精确导致匹配失败的问题：
   * 大多数工具 produces=['tool_result']，无法匹配 tool_result→file 等 transition。
   * LLM 能理解任务语义，选择正确的工具（如 web_search 用于搜索、execute_shell_command 用于下载）。
   */
  selectTools(params: {
    start: DataEntity;
    goal: DataEntity;
    tools: ToolDescription[];
  }): Promise<string[]>;

  /**
   * LLM 语义工具匹配：当 RoutePlanner 结构化/文本匹配均失败时，
   * 由 LLM 判断哪些工具能语义上完成 start→goal 变换。
   *
   * 与 selectTools 的区别：
   * - selectTools：在 RoutePlanner 已确定需要中间锚点后选择工具
   * - matchToolsSemantic：在 RoutePlanner 匹配阶段判断直达路径是否存在
   */
  matchToolsSemantic(params: {
    start: DataEntity;
    goal: DataEntity;
    tools: ToolDescription[];
  }): Promise<string[]>;
}

/** 规划器选项 */
export interface AnchorPlannerOptions {
  /** 最大递归深度，默认 5 */
  maxDepth?: number;
}

/** 递归二分锚点规划器 */
export class AnchorPlanner {
  private toolRegistry: ToolRegistryLike;
  private llm: PlanningLLM;
  private maxDepth: number;

  constructor(toolRegistry: ToolRegistryLike, llm: PlanningLLM, options?: AnchorPlannerOptions) {
    this.toolRegistry = toolRegistry;
    this.llm = llm;
    this.maxDepth = options?.maxDepth ?? 5;
  }

  /** 规划从 startEntity 到 goalEntity 的锚点链 */
  async plan(startEntity: DataEntity, goalEntity: DataEntity): Promise<Anchor[]> {
    return this.planRecursive(startEntity, goalEntity, 0);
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
    _tools: string[],
  ): Anchor {
    return {
      id: `anchor_${randomUUID().slice(0, 8)}`,
      name: `${this.entityLabel(start)} -> ${this.entityLabel(goal)}`,
      inputEntities: [this.toRequirement(start)],
      outputEntity: this.toRequirement(goal, false),
    };
  }

  /** 判断是否存在工具可以直接从 start 转换到 goal */
  private canTransformDirectly(start: DataEntity, goal: DataEntity): boolean {
    return this.findMatchingTools(start, goal).length > 0;
  }

  /** 根据实体标签查找同时匹配 start 和 goal 的真实工具（排除内禀能力） */
  private findMatchingTools(start: DataEntity, goal: DataEntity): ToolDescription[] {
    const startLabels = this.entityLabels(start);
    const goalLabels = this.entityLabels(goal);
    const tools = this.toolRegistry.getAll().filter((t) => t.kind !== 'intrinsic');

    return tools.filter((tool) => {
      const text = `${tool.name} ${tool.description}`.toLowerCase();
      const matchesStart = this.matchesLabels(startLabels, text);
      const matchesGoal = this.matchesLabels(goalLabels, text);
      return matchesStart && matchesGoal;
    });
  }

  /**
   * 判断工具文本是否匹配实体的标签集合
   * 有强标签（summary 关键词）时只使用强标签；否则回退到弱标签（type）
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

  /** 构建一个直接转换锚点 */
  private buildDirectAnchor(start: DataEntity, goal: DataEntity): Anchor {
    return {
      id: `anchor_${randomUUID().slice(0, 8)}`,
      name: `${this.entityLabel(start)} -> ${this.entityLabel(goal)}`,
      inputEntities: [this.toRequirement(start)],
      outputEntity: this.toRequirement(goal, false),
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

  /** 获取用于匹配工具文本的实体标签（强/弱两组） */
  private entityLabels(entity: DataEntity): { strong: string[]; weak: string[] } {
    const strong: string[] = [];
    const weak: string[] = [entity.type];

    if (entity.summary) {
      if (entity.type === 'user_input') {
        // 用户输入的具体内容不应作为工具匹配依据，只保留类型标签
        strong.push('user_input');
      } else {
        // 提取摘要中的核心词作为强标签，忽略常见前缀与标点
        const normalized = entity.summary
          .toLowerCase()
          .replace(/[^a-z0-9_]+/g, ' ')
          .trim();
        for (const word of normalized.split(/\s+/).filter(Boolean)) {
          strong.push(word);
        }
      }
    }

    return { strong, weak };
  }

  /** 生成人类可读的实体标签 */
  private entityLabel(entity: DataEntity): string {
    return entity.summary ? `${entity.type}(${entity.summary})` : entity.type;
  }
}
