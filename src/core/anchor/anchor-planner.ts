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
}

/** 工具注册表最小接口 */
export interface ToolRegistryLike {
  /** 获取所有可用工具 */
  getAll(): ToolDescription[];
}

/** 用于生成候选中间实体的规划 LLM 接口 */
export interface PlanningLLM {
  suggestIntermediateEntities(params: {
    start: DataEntity;
    goal: DataEntity;
    tools: ToolDescription[];
    maxCandidates: number;
  }): Promise<Array<{ type: DataEntityType; description: string }>>;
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

    if (this.canTransformDirectly(startEntity, goalEntity)) {
      return [this.buildDirectAnchor(startEntity, goalEntity)];
    }

    const candidates = await this.llm.suggestIntermediateEntities({
      start: startEntity,
      goal: goalEntity,
      tools: this.toolRegistry.getAll(),
      maxCandidates: 3,
    });

    if (!candidates || candidates.length === 0) {
      throw new Error(
        `No intermediate entities suggested for ${this.entityLabel(startEntity)} -> ${this.entityLabel(goalEntity)}`,
      );
    }

    for (const candidate of candidates) {
      const middle = this.toDataEntity(candidate);
      if (this.isSameEntity(middle, startEntity) || this.isSameEntity(middle, goalEntity)) {
        continue;
      }

      if (!this.canTransformDirectly(startEntity, middle)) {
        continue;
      }

      try {
        const left = await this.planRecursive(startEntity, middle, depth + 1);
        const right = await this.planRecursive(middle, goalEntity, depth + 1);
        return left.concat(right);
      } catch {
        continue;
      }
    }

    throw new Error(
      `No feasible intermediate entity found for ${this.entityLabel(startEntity)} -> ${this.entityLabel(goalEntity)}`,
    );
  }

  /** 判断是否存在工具可以直接从 start 转换到 goal */
  private canTransformDirectly(start: DataEntity, goal: DataEntity): boolean {
    return this.findMatchingTools(start, goal).length > 0;
  }

  /** 根据实体标签查找同时匹配 start 和 goal 的工具 */
  private findMatchingTools(start: DataEntity, goal: DataEntity): ToolDescription[] {
    const startLabels = this.entityLabels(start);
    const goalLabels = this.entityLabels(goal);
    const tools = this.toolRegistry.getAll();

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
    const matchingTools = this.findMatchingTools(start, goal);

    return {
      id: `anchor_${randomUUID().slice(0, 8)}`,
      name: `${this.entityLabel(start)} -> ${this.entityLabel(goal)}`,
      inputEntities: [this.toRequirement(start)],
      outputEntity: this.toRequirement(goal, false),
      promptTemplate: `Transform ${this.entityLabel(start)} into ${this.entityLabel(goal)}`,
      availableTools: matchingTools.map((tool) => tool.name),
      maxRounds: 5,
      verifiers: [],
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
