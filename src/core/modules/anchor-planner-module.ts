/**
 * 锚点规划模块（理念 1、3、11、12、13）
 *
 * 包装双规划器（RoutePlanner + AnchorRoutePlanner），产出 EFSMDefinition（anchors + transitions + start + goal）。
 * 递归二分由本模块协调：RoutePlanner 判断直达，AnchorRoutePlanner 在不直达时寻找重要中间锚点，
 * 两者结合实现递归二分规划。组装状态机：
 * - 主路径 transition 串联相邻锚点，guard 检查源锚点已产出 output
 * - goal 检查终端锚点已产出 output
 * - 候选绕行 transition 由 P6 replan 注入（driveEFSM 已支持多 transition 选优）
 *
 * 规划 LLM 调用走 LlmModule（理念 7：LLM 作为通用工具模块）。
 * 重要性评分由 ImportanceScorer 提供（理念 3、13）。
 *
 * @module core/modules/anchor-planner-module
 */

import { randomUUID } from 'node:crypto';
import type { IModule, ModuleContext } from '../module-registry.js';
import type {
  PlanningLLM,
  ToolRegistryLike,
  ToolDescription,
} from '../anchor/anchor-planner.js';
import { RoutePlanner } from '../anchor/route-planner.js';
import { AnchorRoutePlanner } from '../anchor/anchor-route-planner.js';
import { ImportanceScorer } from '../anchor/importance-scorer.js';
import type {
  Anchor,
  DataEntity,
  EFSMDefinition,
  EntityRequirement,
  GoalCondition,
  GuardCondition,
  Transition,
} from '../anchor/types.js';
import type { LlmModule } from './llm-module.js';
import type { ToolRegistrarModule, ToolCapability } from './tool-registrar-module.js';
import { createPlaceholderTransitionAction } from '../../../workflow/workflows/transition-action.js';

/** 规划上下文：在一次 plan 调用内复用的规划器与工具集合 */
interface PlanningContext {
  routePlanner: RoutePlanner;
  anchorRoutePlanner: AnchorRoutePlanner;
  importanceScorer: ImportanceScorer;
  tools: ToolDescription[];
  /** LLM 适配器（用于中间锚点判断 + 工具选择） */
  llm: PlanningLLM;
  /**
   * 段数计数器（Part II Task 22）
   * 每次构建一个新 transition（单锚点 fallback / direct / recurse 切分）时累加。
   * 超过 maxSegments 时强制 fallback 到内禀能力单锚点。
   */
  segmentCount: number;
  /**
   * 治本 C：段数共享引用（让 LLM 闭包能实时读取已用段数）
   *
   * 之前 LLM 在 suggestIntermediateEntities 时拿不到 segmentCount，
   * 所以无法判断"再分就超限了"，会一直建议拆段。
   * 现在通过对象引用让 LLM 实时读取，用于在 prompt 中显示
   * "已用 X/总 Y" + "再分就超限"的明确提示。
   */
  segmentTracker: { current: number };
}

/** 锚点条目：每个锚点及其对应的可用工具列表 + 转换的输入/输出实体需求 */
export interface AnchorEntry {
  anchor: Anchor;
  tools: string[];
  /** 该锚点对应的转换路径的输入实体需求（源状态实体） */
  inputReq: EntityRequirement;
  /** 该锚点对应的转换路径的输出实体需求（目标状态实体） */
  outputReq: EntityRequirement;
}

/** 规划步骤事件数据（用于 Dashboard 可视化递归二分过程） */
export interface PlanningStepData {
  /** 递归深度 */
  depth: number;
  /** 起始实体 */
  start: { type: string; summary: string };
  /** 目标实体 */
  goal: { type: string; summary: string };
  /** RoutePlanner 结果 */
  route: { direct: boolean; matchedTools: string[] };
  /** LLM 建议的中间锚点（null 表示 LLM 判断不需要中间锚点） */
  middleSuggestion: { type: string; summary: string; tools: string[] } | null;
  /** 最终决策 */
  decision: 'recurse' | 'direct' | 'fallback' | 'max_depth' | 'invalid_middle' | 'max_segments';
}

/** 规划步骤回调类型 */
export type PlanningStepCallback = (step: PlanningStepData) => void;

/**
 * 锚点规划模块
 *
 * 使用双规划器架构（理念 11、12）：
 * - RoutePlanner：判断 start→goal 是否可直达
 * - AnchorRoutePlanner：不直达时寻找最重要的中间情景锚点
 * - ImportanceScorer：为候选中间实体评分
 */
export class AnchorPlannerModule implements IModule {
  readonly name = 'anchor-planner';

  private ctx: ModuleContext | null = null;

  /**
   * 最大递归深度（治本 — Part II Task 22 修订：从 3 降到 2）
   *
   * 实测分析：在 maxDepth=N 的情况下，单条递归路径最坏段数为 1 + 2×N：
   *   - depth=0: 拆为 start→middle→goal (2 段)
   *   - depth=1: 拆为 start→middle2→middle + middle→goal (4 段)
   *   - depth=2: 拆为 start→middle3→middle2 + middle2→middle + middle→goal (6 段)
   *   - depth=3: 8 段...
   *
   * 旧 maxDepth=3 在 LLM 持续建议拆段时会产生 7+ 段，导致 LLM 在累积上下文过载后迷失方向。
   * 降到 2 后理论最坏段数 = 1 + 2×2 = 5 段，与 maxSegments 对齐。
   */
  private readonly maxDepth = 2;

  /**
   * EFSM 段数预算（Part II Task 22 修复 — planner 拆段质量）
   *
   * 实测：LLM `suggestIntermediateEntities` 在 7 段以上时，
   * 文件下载任务被拆出 file↔tool_result 反复横跳的"伪路径"，
   * 模型在 6 段以后开始迷失原始任务目标。
   *
   * 设为 5：覆盖正常多步任务（搜索+下载+生成、规划+执行+验证等），
   * 超过则强制 fallback 到内禀能力单锚点。
   */
  private readonly maxSegments = 5;

  /** 中间锚点重要性阈值，默认 0.4 */
  private readonly importanceThreshold = 0.4;

  /** 规划步骤回调（Dashboard 可视化递归二分过程） */
  private planningStepCallback: PlanningStepCallback | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    // 存上下文，plan 时惰性解析模块（避免初始化顺序耦合）
    this.ctx = ctx;
  }

  /**
   * 设置规划步骤回调（在 plan() 调用前设置）
   * 每次 planRecursive 决策时回调，用于 Dashboard 可视化递归二分树。
   */
  setPlanningStepCallback(cb: PlanningStepCallback): void {
    this.planningStepCallback = cb;
  }

  /** 发射规划步骤事件 */
  private emitPlanningStep(step: PlanningStepData): void {
    if (this.planningStepCallback) {
      try { this.planningStepCallback(step); } catch { /* ignore callback errors */ }
    }
  }

  /**
   * 规划从 start 到 goal 的 EFSM
   *
   * 创建双规划器并驱动递归二分规划，最后组装 EFSMDefinition。
   *
   * @param start 起始数据实体
   * @param goal 目标数据实体
   * @param failureReason 可选的失败原因（replan 时传入），注入到规划 LLM prompt 中，
   *                      使 LLM 能感知上次失败的原因并尝试不同的方法
   */
  async plan(start: DataEntity, goal: DataEntity, failureReason?: string): Promise<EFSMDefinition> {
    const pc = this.buildPlanningContext(failureReason);
    // Part II Task 22：段数计数器，规划时从 0 开始累加
    pc.segmentCount = 0;
    pc.segmentTracker.current = 0; // 同步 segmentTracker
    const anchorEntries = await this.planRecursive(start, goal, 0, pc);
    return this.assembleEFSM(anchorEntries, goal, pc.tools);
  }

  /**
   * 备用子路径再规划（理念 6）
   * 从失败锚点的输入/输出需求重建 start/goal 实体，重新规划一条子 EFSM。
   * driveEFSM 将其 splice 进主 EFSM 替换失败锚点，沿备用路径继续。
   *
   * 理念 14：Anchor 不再有 outputEntity，outputReq 由 failedTransition 携带。
   *
   * @param failed 失败的锚点
   * @param _exclude 已失败的锚点 ID 列表（避免重复规划）
   * @param failureReason 失败原因（如状态验证失败的具体错误），注入到规划 LLM prompt 中，
   *                     使 LLM 能感知上次失败的原因并尝试不同的方法
   * @param failedTransition 失败的转换（理念 14：从 transition 获取 outputEntity 需求）
   */
  async replan(
    failed: Anchor,
    _exclude: string[],
    failureReason?: string,
    failedTransition?: Transition,
  ): Promise<EFSMDefinition> {
    const startReq = failed.inputEntities[0];
    const goalReq = failedTransition?.outputEntity;
    if (!startReq || !goalReq) {
      throw new Error('cannot replan: failed anchor lacks input/output requirements (no transition outputEntity)');
    }
    const startEntity: DataEntity = {
      id: `replan_start_${randomUUID().slice(0, 8)}`,
      type: startReq.type,
      content: startReq.description,
      provenance: { anchorId: 'replan', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: startReq.description,
    };
    const goalEntity: DataEntity = {
      id: `replan_goal_${randomUUID().slice(0, 8)}`,
      type: goalReq.type,
      content: '',
      provenance: { anchorId: 'replan', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: goalReq.description,
    };
    return this.plan(startEntity, goalEntity, failureReason);
  }

  /**
   * 递归二分规划（双规划器驱动）
   *
   * 流程：
   * 1. RoutePlanner 检查 start→goal 是否可直达
   * 2. 直达 → 构建单锚点（使用匹配到的真实工具）
   * 3. 不直达 → AnchorRoutePlanner 寻找最重要中间锚点
   * 4. 找到中间锚点 → 递归规划 start→middle 与 middle→goal，拼接结果
   * 5. 未找到中间锚点 → 回退到内禀能力单锚点
   *
   * @param start 起始数据实体
   * @param goal 目标数据实体
   * @param depth 当前递归深度
   * @param pc 规划上下文（复用规划器与工具集合）
   * @returns 规划出的锚点链
   */
  private async planRecursive(
    start: DataEntity,
    goal: DataEntity,
    depth: number,
    pc: PlanningContext,
  ): Promise<AnchorEntry[]> {
    const entityInfo = (e: DataEntity) => ({ type: e.type, summary: e.summary || '' });
    const routeInfo = (r: { direct: boolean; matchedTools: ToolDescription[] }) => ({
      direct: r.direct,
      matchedTools: r.matchedTools.map((t) => t.name),
    });
    const middleInfo = (m: { middleEntity: DataEntity } | null) =>
      m ? { type: m.middleEntity.type, summary: m.middleEntity.summary || '', tools: [] } : null;

    // 鲁棒性兜底：超过最大深度时回退（不抛错），
    // 避免 LLM 决策导致无限递归时整个任务崩溃。
    // 理念 1/3：保证任务总能落地到某个执行路径。
    if (depth > this.maxDepth) {
      this.emitPlanningStep({
        depth, start: entityInfo(start), goal: entityInfo(goal),
        route: { direct: false, matchedTools: [] },
        middleSuggestion: null, decision: 'max_depth',
      });
      // 优先通过 LLM 选择工具（理念 7），失败时回退到内禀能力
      const llmTools = await pc.llm.selectTools({ start, goal, tools: pc.tools });
      if (llmTools.length > 0) {
        pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
        return [this.buildAnchorWithTools(start, goal, llmTools)];
      }
      const intrinsicToolNames = pc.tools
        .filter((t) => t.kind === 'intrinsic')
        .map((t) => t.name);
      if (intrinsicToolNames.length === 0) {
        throw new Error(
          `Anchor planning exceeded maximum recursion depth (${this.maxDepth}) and no intrinsic fallback available`,
        );
      }
      pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
      return [this.buildAnchorWithTools(start, goal, intrinsicToolNames)];
    }

    // 治本 C（段数预估）：在递归/调 LLM 前预估"如果继续二分最多会产生多少段"，
    // 超过 maxSegments 时直接走 fallback，根本不调 LLM。
    //
    // 数学分析：在 maxDepth=N、当前 depth=d 的位置，如果继续二分最坏情况：
    //   - 每一层递归最坏产生 2 段（左右各 1 段），但当前这层会替代为 1 段 fallback
    //   - 剩余递归深度 = (maxDepth - d)
    //   - 最坏新增段数 ≈ 1 + 2 × (maxDepth - d) - 1 = 2 × (maxDepth - d) + 1
    //
    // 实测：旧 maxDepth=3 时，深层递归会撑到 7+ 段，LLM 在累积上下文过载后迷失方向。
    // 现在 maxDepth=2、提前段数预估，最坏 5 段，LLM 不会失向。
    const remainingDepth = Math.max(0, this.maxDepth - depth);
    const worstCaseAdditionalSegments = 2 * remainingDepth + 1;
    const projectedTotal = pc.segmentCount + worstCaseAdditionalSegments;
    if (projectedTotal > this.maxSegments) {
      this.emitPlanningStep({
        depth, start: entityInfo(start), goal: entityInfo(goal),
        route: { direct: false, matchedTools: [] },
        middleSuggestion: null, decision: 'max_segments',
      });
      // 段数预算不足：直接走 fallback 单锚点，不调 LLM 也不递归
      const intrinsicToolNames = pc.tools
        .filter((t) => t.kind === 'intrinsic')
        .map((t) => t.name);
      if (intrinsicToolNames.length > 0) {
        pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
        return [this.buildAnchorWithTools(start, goal, intrinsicToolNames)];
      }
      const llmTools = await pc.llm.selectTools({ start, goal, tools: pc.tools });
      if (llmTools.length > 0) {
        pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
        return [this.buildAnchorWithTools(start, goal, llmTools)];
      }
      throw new Error(
        `Anchor planning projected ${projectedTotal} segments > max ${this.maxSegments} and no fallback available`,
      );
    }

    // Part II Task 22 治标 D：段数预算
    // 超过 maxSegments 时强制 fallback 到内禀能力单锚点，
    // 防止 LLM `suggestIntermediateEntities` 拼凑出无意义的中间实体
    // （实测：文件下载任务在 7 段时出现 file↔tool_result 反复横跳的伪路径，
    //  LLM 在累积上下文过载后迷失原始任务目标）。
    if (pc.segmentCount >= this.maxSegments) {
      this.emitPlanningStep({
        depth, start: entityInfo(start), goal: entityInfo(goal),
        route: { direct: false, matchedTools: [] },
        middleSuggestion: null, decision: 'max_segments',
      });
      // 强制走内禀能力单锚点，跳过中间实体建议
      const intrinsicToolNames = pc.tools
        .filter((t) => t.kind === 'intrinsic')
        .map((t) => t.name);
      if (intrinsicToolNames.length > 0) {
        pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
        return [this.buildAnchorWithTools(start, goal, intrinsicToolNames)];
      }
      const llmTools = await pc.llm.selectTools({ start, goal, tools: pc.tools });
      if (llmTools.length > 0) {
        pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
        return [this.buildAnchorWithTools(start, goal, llmTools)];
      }
      // 既无内禀能力也无 LLM 工具 → 抛错
      throw new Error(
        `Anchor planning exceeded max segments (${this.maxSegments}) and no fallback available`,
      );
    }

    // 1. RoutePlanner 分析路径可达性（理念 11：提供工具匹配信息，不决定是否需要中间锚点）
    const route = await pc.routePlanner.planRouteWithLLM([start], [goal], pc.tools);

    // 2. AnchorRoutePlanner 始终调用 LLM 判断是否需要中间锚点（理念 12）
    //    文档："路线锚点规划器：从可实现路径里面找到拥有重要的实体变化以及中间实体出现的
    //    一个中间情景锚点，或者判断出不需要新增锚点。"
    //    注意：即使 RoutePlanner 判定直达，LLM 仍可能发现需要中间锚点（如需要搜索→整理→输出）
    const middle = await pc.anchorRoutePlanner.findMiddleAnchor(
      start,
      goal,
      pc.tools,
      pc.importanceScorer,
    );

    // 3. LLM 建议了中间锚点 → 递归二分
    if (middle) {
      // 鲁棒性：避免 middle 与 start/goal 相同导致的无限递归
      const isSameAsStart = middle.middleEntity.type === start.type
        && (middle.middleEntity.summary || '') === (start.summary || '');
      const isSameAsGoal = middle.middleEntity.type === goal.type
        && (middle.middleEntity.summary || '') === (goal.summary || '');
      if (isSameAsStart || isSameAsGoal) {
        // middle 无效，发射事件后跳到 fallback
        this.emitPlanningStep({
          depth, start: entityInfo(start), goal: entityInfo(goal),
          route: routeInfo(route), middleSuggestion: middleInfo(middle),
          decision: 'invalid_middle',
        });
      } else {
        // 发射递归事件
        this.emitPlanningStep({
          depth, start: entityInfo(start), goal: entityInfo(goal),
          route: routeInfo(route), middleSuggestion: middleInfo(middle),
          decision: 'recurse',
        });
        try {
          const left = await this.planRecursive(start, middle.middleEntity, depth + 1, pc);
          const right = await this.planRecursive(middle.middleEntity, goal, depth + 1, pc);
          return [...left, ...right];
        } catch {
          // 递归内部抛错时降级
        }
      }
    } else {
      // LLM 判断不需要中间锚点
      this.emitPlanningStep({
        depth, start: entityInfo(start), goal: entityInfo(goal),
        route: routeInfo(route), middleSuggestion: null,
        decision: route.direct && route.matchedTools.length > 0 ? 'direct' : 'fallback',
      });
    }

    // 4. LLM 判断不需要中间锚点 → 通过 LLM 选择工具（首选，理念 7：LLM 作为通用工具模块）
    //    解决工具 produces 声明不精确导致 RoutePlanner 匹配到错误工具的问题：
    //    RoutePlanner 基于结构化/文本匹配，可能匹配到不相关的工具（如 read_file 用于搜索任务）。
    //    LLM 能理解任务语义，选择正确的工具（如 web_search 用于搜索、execute_shell_command 用于下载）。
    const llmSelectedTools = await pc.llm.selectTools({
      start,
      goal,
      tools: pc.tools,
    });
    if (process.env.SHARON_DEBUG_TOOLS) {
      process.stderr.write(`[debug] D${depth} ${start.type}→${goal.type} selectTools=${JSON.stringify(llmSelectedTools)} route.direct=${route.direct} matchedTools=${JSON.stringify(route.matchedTools.map((t) => t.name))}\n`);
    }
    if (llmSelectedTools.length > 0) {
      pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
      return [this.buildAnchorWithTools(start, goal, llmSelectedTools)];
    }

    // 5. LLM 选择失败 → 使用 RoutePlanner 匹配的工具（如有）
    if (route.direct && route.matchedTools.length > 0) {
      const matchedNames = route.matchedTools.map((t) => t.name);
      pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
      return [this.buildAnchorWithTools(start, goal, matchedNames)];
    }

    // 6. LLM 和 RoutePlanner 均无法选择工具 → 回退到内禀能力
    const intrinsicTools = pc.tools.filter((t) => t.kind === 'intrinsic');
    if (intrinsicTools.length === 0) {
      // 理念 4 工具自创：让 LLM 生成完整 tool schema 并注册，成功后直接使用新工具
      const registrar = this.ctx?.getModule<ToolRegistrarModule>('tool-registrar');
      if (registrar) {
        const createdToolName = await registrar.createToolFromLLM(start, goal);
        if (createdToolName) {
          pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
          return [this.buildAnchorWithTools(start, goal, [createdToolName])];
        }
      }
      throw new Error(
        `No feasible path for ${this.entityLabel(start)} -> ${this.entityLabel(goal)}: no real tools match, no intrinsic fallback, and tool creation failed`,
      );
    }
    const intrinsicToolNames = intrinsicTools.map((t) => t.name);
    pc.segmentCount++; pc.segmentTracker.current = pc.segmentCount;
    return [this.buildAnchorWithTools(start, goal, intrinsicToolNames)];
  }

  /**
   * 构建规划上下文（plan 时惰性创建规划器与工具集合）
   */
  private buildPlanningContext(failureReason?: string): PlanningContext {
    const toolRegistry = this.buildToolRegistry();
    const tools = toolRegistry.getAll();
    // 治本 C：段数共享引用，LLM 闭包可实时读取已用段数
    const segmentTracker = { current: 0 };
    const llm = this.createPlanningLLM(failureReason, segmentTracker);
    const routePlanner = new RoutePlanner(toolRegistry, llm);
    const importanceScorer = new ImportanceScorer();
    const anchorRoutePlanner = new AnchorRoutePlanner(
      llm,
      this.importanceThreshold,
    );
    return { routePlanner, anchorRoutePlanner, importanceScorer, tools, llm, segmentCount: 0, segmentTracker };
  }

  /**
   * 构建工具注册表适配器（plan 时惰性从 ToolRegistrarModule 解析）
   * 理念 4：通过 describeCapabilities 获取真实工具 + 内禀能力，取代合成工具 hack
   */
  private buildToolRegistry(): ToolRegistryLike {
    if (!this.ctx) throw new Error('AnchorPlannerModule not initialized');
    // 优先用 ToolRegistrarModule.describeCapabilities（P4）
    const registrar = this.ctx.getModule<ToolRegistrarModule>('tool-registrar');
    if (registrar) {
      const caps: ToolCapability[] = registrar.describeCapabilities();
      return {
        getAll: () =>
          caps.map((c) => ({
            name: c.name,
            description: c.description,
            kind: c.kind,
            produces: c.produces,
            consumes: c.consumes,
          })),
      };
    }
    // 回退：直接从 ToolModule 取（未注册 ToolRegistrarModule 时）
    const tools = this.ctx.getModule<{
      name: string;
      getManager(): { getAll(): { name: string; description: string; kind?: 'tool' | 'intrinsic' }[] };
    }>('tools');
    const mgr = tools?.getManager();
    const realTools: ToolDescription[] = mgr
      ? mgr.getAll().map((t) => ({
          name: t.name,
          description: t.description,
          // 透传 kind（默认 'tool'）；测试和内禀能力工具可显式标 'intrinsic'
          kind: (t.kind ?? 'tool') as 'tool' | 'intrinsic',
        }))
      : [];
    return { getAll: () => realTools };
  }

  /**
   * 构建失败上下文 prompt 片段（理念 6 replan 增强）
   *
   * 通用设计：
   * 1. 清理内部锚点 ID（如 [anchor_xxx]）—— 对 LLM 无意义且浪费 token
   * 2. 将清理后的失败原因清晰地呈现给 LLM
   * 3. 通用指导 LLM 避免重复失败路径，尝试不同的方法
   *
   * 不硬编码特定失败模式的策略——LLM 足够智能，能根据失败原因自行判断该用什么替代方法。
   *
   * @param failureReason 原始失败原因
   * @returns 注入到规划 prompt 的失败上下文片段
   */
  private buildFailureContext(failureReason: string): string {
    // 清理内部锚点 ID 和技术前缀（对 LLM 无意义）
    const cleanedReason = failureReason
      .replace(/\[anchor_[a-f0-9]+\]/gi, '')
      .replace(/^状态验证失败\s*:/, '')
      .replace(/\s+/g, ' ')
      .trim();

    return `\n\n⚠️ NOTE: A previous attempt at this task failed with reason: ${cleanedReason}\n` +
      `The TASK GOAL has NOT changed — you must still achieve the same end result (e.g. if the goal was to download files, you must still download files). ` +
      `Try a DIFFERENT METHOD to avoid the same failure: use different tools, different URLs/sources, add verification steps, or decompose into smaller sub-steps. ` +
      `Do NOT abandon the task or simplify the goal — the user still expects the original outcome.\n`;
  }

  /**
   * 创建规划 LLM 适配器（通过 LlmModule）
   *
   * @param failureReason 可选的失败原因（replan 时传入），注入到规划 prompt 中，
   *                      使 LLM 能感知上次失败的原因并尝试不同的方法
   * @param segmentTracker 可选的段数共享引用（治本 C），让 suggestIntermediateEntities
   *                       实时感知已用/剩余段数。当剩余 ≤ 0 时直接返回 []，避免继续拆段。
   */
  private createPlanningLLM(
    failureReason?: string,
    segmentTracker?: { current: number },
  ): PlanningLLM {
    if (!this.ctx) throw new Error('AnchorPlannerModule not initialized');
    const llm = this.ctx.getModule<LlmModule>('llm');
    if (!llm) throw new Error('LlmModule not available');
    return {
      suggestIntermediateEntities: async ({ start, goal, tools }) => {
        const realTools = tools.filter((t) => t.kind !== 'intrinsic');
        const toolDescriptions = realTools
          .map((tool) => `- ${tool.name}: ${tool.description}`)
          .join('\n');

        // 失败原因注入：replan 时携带上次失败的具体原因，引导 LLM 选择不同的方法
        // 优化：清理内部锚点 ID + 检测失败模式 + 提供具体替代策略
        const failureContext = failureReason
          ? this.buildFailureContext(failureReason)
          : '';

        // 治本 B + C：实时段数预算注入
        // 让 LLM 在 suggest 时就知道"再分就超限了"，避免建议无意义的中间实体。
        // 实测：之前 LLM 拿不到 segmentCount，会在 7 段路径上持续建议拆段（伪路径）。
        // 现在注入"已用 X / 总 Y" + "剩余 ≤0 必须返回 []" 的硬约束。
        const usedSegments = segmentTracker?.current ?? 0;
        const remainingSegments = this.maxSegments - usedSegments;
        // 治本 C：剩余段数 ≤ 0 时直接返回空，不调 LLM，
        // 避免在超限状态下 LLM 仍建议拆段（让 planRecursive 走 fallback 单锚点路径）
        if (remainingSegments <= 0) {
          return [];
        }

        const budgetLine = `SEGMENT BUDGET: You have used ${usedSegments} of ${this.maxSegments} segments. ` +
          `You can suggest AT MOST ${remainingSegments} more intermediate entities in THIS call, ` +
          `and each suggested entity will use 1 more segment. ` +
          (remainingSegments === 1
            ? `⚠️ This is your LAST chance to suggest an intermediate — only do so if ABSOLUTELY necessary. ` +
              `If the task can be done in 1 step with available tools, return [].\n`
            : remainingSegments <= 2
            ? `⚠️ Be conservative — only suggest intermediates for genuinely heterogeneous-type transformations.\n`
            : ``);

        const prompt = `You are a planning assistant. Given a start entity and a goal entity, suggest 1-3 intermediate entity types that could help transform the start into the goal.

Start entity: ${start.type} (${String(start.summary || '')})
Goal entity: ${goal.type} (${String(goal.summary || '')})

${budgetLine}
Available tools (real tools only, exclude intrinsic):
${toolDescriptions}${failureContext}

IMPORTANT constraints:
- Intermediate entities MUST have a DIFFERENT type from both start (${start.type}) and goal (${goal.type}).
- Valid entity types for intermediates: tool_result, intermediate_data, file, document, verification_report
- Use "tool_result" for search results, API responses, fetched web pages, command outputs
- Use "intermediate_data" for structured data, outlines, parsed content
- Use "file" for downloaded files, created files
- Do NOT use tool names (like web_search, web_fetch) as entity types — those go in the "tools" field

For each intermediate entity, also suggest which tools should be used to produce it.
If the task is simple dialogue that needs no tools, return an empty array [].

TASK COMPLEXITY ASSESSMENT (Part II Task 22 — planner 任务感知):
- If the task can be accomplished in 1 step with available tools (e.g. "search X" → just web_search; "download file" → just execute_shell_command with curl), return [] — the planner will route directly to that tool.
- Avoid suggesting intermediate entities just to add segments. Each segment adds 1 LLM call + 1 set of tool executions. Unnecessary segments cause context accumulation and degrade quality.
- Suggest intermediates ONLY when the task genuinely needs transformation between heterogeneous types (e.g. search→summarize, fetch→analyze, download→process→output).
${failureContext ? 'IMPORTANT: Since a previous attempt FAILED, this task clearly requires tool calls — do NOT return an empty array. You must suggest intermediate entities that use tools to achieve the goal.' : ''}

Return ONLY a JSON array of objects with "type", "description", and optional "tools" fields, for example:
[{"type":"tool_result","description":"web search results for Haaland images","tools":["web_search"]}]
[{"type":"file","description":"downloaded image files","tools":["execute_shell_command"]}]`;

        try {
          const response = await llm.chat({
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.3,
            maxTokens: 1024,
          });
          const content = response.choices[0]?.message?.content || '';
          const match = content.match(/\[[\s\S]*\]/);
          if (match) {
            const parsed = JSON.parse(match[0]) as Array<{
              type: DataEntity['type'];
              description: string;
              tools?: string[];
            }>;
            // 治本 C：截断 LLM 超过 remainingSegments 的建议
            // 即便 LLM 没遵守 budgetLine 提示，仍在代码层强制执行
            if (parsed.length > remainingSegments) {
              return parsed.slice(0, remainingSegments);
            }
            return parsed;
          }
        } catch {
          // 解析失败时返回空候选，由规划器回退到内禀能力
        }
        return [];
      },

      /**
       * LLM 工具选择（理念 7：LLM 作为通用工具模块）
       *
       * 当 RoutePlanner 的结构化匹配和文本匹配均失败时调用。
       * LLM 能理解任务语义，选择最适合的工具，
       * 弥补工具 produces 声明不精确导致的匹配失败。
       */
      selectTools: async ({ start, goal, tools }) => {
        const realTools = tools.filter((t) => t.kind !== 'intrinsic');
        if (realTools.length === 0) return [];

        const toolDescriptions = realTools
          .map((tool) => {
            const pc = [
              `produces: [${tool.produces?.join(', ') || 'unknown'}]`,
              `consumes: [${tool.consumes?.join(', ') || 'unknown'}]`,
            ].join(', ');
            return `- ${tool.name}: ${tool.description} (${pc})`;
          })
          .join('\n');

        const prompt = `You are a tool selection assistant. Given a start entity and a goal entity, select the most appropriate tools to transform the start into the goal.

Start entity: ${start.type} (${String(start.summary || '')})
Goal entity: ${goal.type} (${String(goal.summary || '')})

Available tools:
${toolDescriptions}

Select 1-3 tools that are most suitable for this transformation. Consider:
- What operation is needed to transform the start entity into the goal entity?
- Which tools can perform that operation?
- For search tasks: use web_search
- For downloading files: use execute_shell_command (with curl/wget)
- For reading web pages: use web_fetch
- For file operations: use read_file, list_directory, or execute_shell_command
- For generating final text output: use generate_final_output

Return ONLY a JSON array of tool name strings, for example:
["web_search", "execute_shell_command"]`;

        try {
          const response = await llm.chat({
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.2,
            maxTokens: 256,
          });
          const content = response.choices[0]?.message?.content || '';
          const match = content.match(/\[[\s\S]*\]/);
          if (match) {
            const parsed = JSON.parse(match[0]) as string[];
            // 过滤：只保留真实存在的工具名
            const validNames = new Set(realTools.map((t) => t.name));
            return parsed.filter((name) => validNames.has(name));
          }
        } catch {
          // 解析失败时返回空，由规划器回退到内禀能力
        }
        return [];
      },

      /**
       * LLM 语义工具匹配（理念 7 + 理念 11）
       *
       * 在 RoutePlanner 结构化+文本匹配均失败时调用。
       * 与 selectTools 的区别：此方法在路由匹配阶段判断直达路径是否存在，
       * 而 selectTools 在已确定需要工具时选择具体工具。
       */
      matchToolsSemantic: async ({ start, goal, tools }) => {
        if (tools.length === 0) return [];

        const toolDescriptions = tools
          .map((t) => `- ${t.name}: ${t.description}`)
          .join('\n');

        const prompt = `Given a start entity and a goal entity, determine which tools can directly transform the start into the goal.

Start entity: ${start.type} (${String(start.summary || '')})
Goal entity: ${goal.type} (${String(goal.summary || '')})

Available tools:
${toolDescriptions}

Which tools can perform this transformation? Return ONLY a JSON array of tool name strings, for example: ["web_search", "execute_shell_command"]
If no tool can do this directly, return []`;

        try {
          const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 256 });
          if (Array.isArray(result)) {
            const validNames = new Set(tools.map((t) => t.name));
            return result.filter((n): n is string => typeof n === 'string' && validNames.has(n));
          }
        } catch {
          // LLM 失败时返回空
        }
        return [];
      },
    };
  }

  /**
   * 构建一个使用指定工具列表的锚点条目
   * 理念 14：Anchor 仅声明式描述情景状态（inputEntities），不包含 outputEntity。
   * 转换路径的输入/输出实体由 AnchorEntry.inputReq/outputReq 承载。
   */
  private buildAnchorWithTools(
    start: DataEntity,
    goal: DataEntity,
    _tools: string[],
  ): AnchorEntry {
    return {
      anchor: {
        id: `anchor_${randomUUID().slice(0, 8)}`,
        name: `${this.entityLabel(start)} -> ${this.entityLabel(goal)}`,
        inputEntities: [this.toRequirement(start)],
      },
      tools: _tools,
      inputReq: this.toRequirement(start),
      outputReq: this.toRequirement(goal, false),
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

  /** 生成人类可读的实体标签 */
  private entityLabel(entity: DataEntity): string {
    return entity.summary ? `${entity.type}(${entity.summary})` : entity.type;
  }

  /**
   * 组装 EFSMDefinition
   *
   * 理念 17：系统从端点依次执行已经被确认可行的紧紧相接的任务路线。
   * 理念 14：Anchor 纯声明式描述情景状态，Transition 承载所有任务操作。
   *
   * 关键设计：始终在 entries 前插入起始端点锚点(1a)作为纯状态检查点。
   * - 起始锚点(1a)不执行任何任务操作，仅作为状态检查点
   * - 每个 transition 的 action 用目标锚点(context)执行，产出目标锚点的 output
   * - 工具来自目标锚点(destination)，因为 action 使用目标锚点的 context
   * - 这样第一个转换路径(1a→entry0)也会被执行，保证从端点依次执行所有路径
   *
   * 之前的 bug：多锚点情况下第一个 entry 被当作 start anchor（状态检查点），
   * 导致第一个转换路径从未被执行。
   */
  private assembleEFSM(
    entries: AnchorEntry[],
    goalEntity: DataEntity,
    tools: ToolDescription[] = [],
  ): EFSMDefinition {
    // 理念 5（第12行）：自然语言任务同样是前后两个锚点的情景转换
    // 理念 17：始终添加起始端点锚点(1a)，确保从端点开始依次执行所有已确认路径
    const firstEntry = entries[0];
    const startReq = firstEntry?.anchor.inputEntities[0];
    // 起始锚点(1a)：纯状态检查点，不执行任务操作（理念14：Anchor 无 outputEntity）
    const startAnchor: Anchor = {
      id: `anchor_${randomUUID().slice(0, 8)}`,
      name: `1a: ${startReq ? startReq.type : 'start'}`,
      inputEntities: firstEntry?.anchor.inputEntities ?? [],
    };

    // 起始锚点(1a)作为状态检查点，无 transition 操作。
    // 其 inputReq/outputReq 使用第一个 entry 的 inputReq（起始状态实体），
    // 供 transition(1a→entry0) 的 inputEntity 使用。
    const defaultReq: EntityRequirement = {
      type: 'user_input',
      mustExist: true,
      description: 'start state',
    };
    const startOutputReq = startReq ?? firstEntry?.inputReq ?? defaultReq;

    // 在 entries 前插入起始锚点(1a)，tools 为空（起始锚点不执行转换）
    const allEntries: AnchorEntry[] = [
      {
        anchor: startAnchor,
        tools: [],
        inputReq: startOutputReq,
        outputReq: startOutputReq,
      },
      ...entries,
    ];

    const anchors = allEntries.map((e) => e.anchor);
    const startAnchorId = anchors[0]?.id ?? '';
    const toolsByAnchorId = new Map<string, string[]>(allEntries.map((e) => [e.anchor.id, e.tools]));
    // Part II Task 15：识别"对话任务"——纯生成 final_output 的 1a→1b EFSM，
    // transition.maxRounds=0 避免不必要的工具调用
    const isPureDialogueTask = this.isPureDialogueEFSM(allEntries, tools);
    const transitions: Transition[] = [];
    for (let i = 0; i < allEntries.length - 1; i++) {
      const fromEntry = allEntries[i];
      const toEntry = allEntries[i + 1];
      // 理念 14：起始锚点是状态检查点，无 output 可检查，guard 始终通过
      // 非起始锚点的 guard 检查源锚点的 output 是否存在（由上一转换的 action 产出）
      const isStartTransition = fromEntry.anchor.id === startAnchorId;
      const guard: GuardCondition = isStartTransition
        ? { description: `Start anchor "${fromEntry.anchor.name}" always transitions`, evaluate: () => true }
        : {
            description: `Output of anchor "${fromEntry.anchor.name}" exists`,
            evaluate: (ctx) => !!ctx.getOutput(),
          };
      // 理念 17：工具来自目标锚点(destination)，因为 transition.action 使用目标锚点的 context 执行。
      // 每个锚点代表其转换完成后的状态，其 tools 对应产生该状态的转换路径。
      // 理念 14：transition 的 inputEntity = 源锚点的 outputReq（源状态实体），
      //          transition 的 outputEntity = 目标锚点的 outputReq（目标状态实体）
      const transition = this.buildTransition(
        fromEntry.anchor,
        toEntry.anchor,
        fromEntry.outputReq,
        toEntry.outputReq,
        guard,
        toolsByAnchorId.get(toEntry.anchor.id) ?? [],
        isPureDialogueTask ? 0 : undefined,
      );
      transitions.push(transition);
    }

    // 理念 14：goal 检查终端锚点的 output。
    // transition action 用目标锚点的 context 执行，
    // output.provenance.anchorId = 目标锚点 id。
    const goalAnchorId = allEntries[allEntries.length - 1]?.anchor.id ?? '';
    const goal: GoalCondition = {
      description: `Anchor "${goalAnchorId}" produced output (${goalEntity.type})`,
      evaluate: (entities) =>
        entities.some(
          (e) => e.provenance?.anchorId === goalAnchorId && e.type === 'draft_output',
        ),
    };

    return {
      anchors,
      transitions,
      start: anchors[0]?.id ?? '',
      goal,
    };
  }

  /**
   * 理念 14 + 理念 17：为源锚点→目标锚点构建 Transition，
   * 附带 promptTemplate、availableTools、maxRounds 等任务操作字段。
   *
   * 理念 14：Transition 拥有 inputEntity 和 outputEntity（路径的输入和输出实体）。
   * - inputEntity = 源锚点的输出状态（fromEntry.outputReq）
   * - outputEntity = 目标锚点的输出状态（toEntry.outputReq）
   *
   * transition 的 action 使用目标锚点的 context 执行，产出目标锚点的 output。
   * prompt 描述从 inputEntity 到 outputEntity 的转换。
   *
   * 理念 15：根据 outputEntity 类型生成验证器列表。
   */
  private buildTransition(
    from: Anchor,
    to: Anchor,
    inputEntity: EntityRequirement,
    outputEntity: EntityRequirement,
    guard: GuardCondition,
    availableTools: string[],
    maxRoundsOverride?: number,
  ): Transition {
    // 理念 14：输入输出描述由 transition 的 inputEntity/outputEntity 提供
    const inputDesc = `${inputEntity.type}${inputEntity.subtype ? `/${inputEntity.subtype}` : ''}`;
    const outputDesc = `${outputEntity.type}${outputEntity.subtype ? `/${outputEntity.subtype}` : ''}`;

    // 理念 5 非模板化：从实体需求描述中拼接 prompt
    const toolHint = availableTools.length > 0
      ? `\nUse only these tools: ${availableTools.join(', ')}.`
      : '';
    const promptTemplate =
      `Transform ${inputDesc} into ${outputDesc}.` +
      `\nGoal: ${outputEntity.description}` +
      `\nProduce a ${outputEntity.type} entity as output.` +
      toolHint;

    // 理念 15：根据 outputEntity 类型生成验证器
    const verifiers = this.generateVerifiers(outputEntity);

    return {
      from: from.id,
      to: to.id,
      name: `${from.id}-->${to.id}`,
      guard,
      // 理念 14：action 由工厂创建（Task 8：assembleEFSM 注入占位 action，
      // WorkflowEngine.runAnchorChain 在 driveEFSM 前覆盖为真实 4 步执行 action）
      action: createPlaceholderTransitionAction(),
      inputEntity,
      outputEntity,
      promptTemplate,
      availableTools,
      // Part II Task 15：对话任务可显式传入 0（不允许工具调用）
      maxRounds: maxRoundsOverride ?? 5,
      verifiers,
    };
  }

  /**
   * 识别 EFSM 是否为"纯对话任务"（Part II Task 15）
   *
   * 判定条件：
   * 1. EFSM 仅 2 锚点（1a + 1b）
   * 2. 1b 的可用工具全部为内禀能力（如 generate_final_output）
   * 3. 1b 的 outputReq 类型为 final_output / draft_output
   *
   * @returns true 表示这是纯对话任务，应将 transition.maxRounds 设为 0
   */
  private isPureDialogueEFSM(
    entries: AnchorEntry[],
    availableTools: ToolDescription[],
  ): boolean {
    // 1. 仅 2 锚点（1a + 1b）
    if (entries.length !== 2) return false;

    // 2. 1b 的 outputReq 类型为 final_output / draft_output
    const lastEntry = entries[1];
    const outType = lastEntry?.outputReq?.type;
    if (outType !== 'final_output' && outType !== 'draft_output') return false;

    // 3. 1b 的可用工具全部为内禀能力
    const intrinsicNames = new Set(
      availableTools.filter((t) => t.kind === 'intrinsic').map((t) => t.name),
    );
    const usedTools = lastEntry?.tools ?? [];
    if (usedTools.length === 0) return true; // 无工具 = 纯对话
    return usedTools.every((t) => intrinsicNames.has(t));
  }

  /**
   * 理念 15：根据 transition 的 outputEntity 类型生成验证器列表
   *
   * 验证策略：
   * - output_exists: 验证产出了 output 实体（所有非起始锚点）
   * - output_non_empty: 验证 output 内容非空
   * - output_type_match: 验证 output 类型与 transition.outputEntity 匹配
   * - file_exists: 当 outputEntity 描述涉及文件操作时验证文件存在
   * - file_is_valid: 当 outputEntity 描述涉及图片/文件下载时验证文件有效性
   *
   * 公开方法：供 WorkflowEngine 在单锚点 fallback 路径中调用，
   * 为无 transition 的单锚点 EFSM 生成验证器
   *
   * 理念 14：outputEntity 已从 Anchor 迁移到 Transition，此方法接收 EntityRequirement。
   */
  generateVerifiers(outputReq: EntityRequirement): string[] {
    const verifiers: string[] = ['output_exists', 'output_non_empty'];
    const desc = (outputReq.description || '').toLowerCase();

    // 类型匹配验证
    verifiers.push('output_type_match');

    // 涉及文件操作（下载、创建、写入）
    if (
      desc.includes('download') ||
      desc.includes('file') ||
      desc.includes('image') ||
      desc.includes('图片') ||
      desc.includes('文件') ||
      desc.includes('下载')
    ) {
      verifiers.push('file_exists');
      // 图片类文件额外验证有效性
      if (
        desc.includes('image') ||
        desc.includes('图片') ||
        desc.includes('.jpg') ||
        desc.includes('.png') ||
        desc.includes('.gif')
      ) {
        verifiers.push('file_is_valid');
      }
    }

    return verifiers;
  }
}

export default AnchorPlannerModule;