/**
 * 锚点规划模块（理念 1、3）
 *
 * 包装 AnchorPlanner，产出 EFSMDefinition（anchors + transitions + start + goal）。
 * 递归二分由底层 AnchorPlanner 完成；本模块负责组装状态机：
 * - 主路径 transition 串联相邻锚点，guard 检查源锚点已产出 output
 * - goal 检查终端锚点已产出 output
 * - 候选绕行 transition 由 P6 replan 注入（driveEFSM 已支持多 transition 选优）
 *
 * 规划 LLM 调用走 LlmModule（理念 7：LLM 作为通用工具模块）。
 *
 * @module core/modules/anchor-planner-module
 */

import { randomUUID } from 'node:crypto';
import type { IModule, ModuleContext } from '../module-registry.js';
import { AnchorPlanner, type PlanningLLM, type ToolRegistryLike, type ToolDescription } from '../anchor/anchor-planner.js';
import type {
  Anchor,
  DataEntity,
  EFSMDefinition,
  GoalCondition,
  GuardCondition,
  Transition,
} from '../anchor/types.js';
import type { LlmModule } from './llm-module.js';
import type { ToolRegistrarModule, ToolCapability } from './tool-registrar-module.js';

/**
 * 锚点规划模块
 */
export class AnchorPlannerModule implements IModule {
  readonly name = 'anchor-planner';

  private ctx: ModuleContext | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    // 存上下文，plan 时惰性解析模块（避免初始化顺序耦合）
    this.ctx = ctx;
  }

  /**
   * 规划从 start 到 goal 的 EFSM
   */
  async plan(start: DataEntity, goal: DataEntity): Promise<EFSMDefinition> {
    const planner = new AnchorPlanner(this.buildToolRegistry(), this.createPlanningLLM());
    const anchors = await planner.plan(start, goal);
    return this.assembleEFSM(anchors, goal);
  }

  /**
   * 备用子路径再规划（理念 6）
   * 从失败锚点的输入/输出需求重建 start/goal 实体，重新规划一条子 EFSM。
   * driveEFSM 将其 splice 进主 EFSM 替换失败锚点，沿备用路径继续。
   */
  async replan(failed: Anchor, _exclude: string[]): Promise<EFSMDefinition> {
    const startReq = failed.inputEntities[0];
    const goalReq = failed.outputEntity;
    if (!startReq || !goalReq) {
      throw new Error('cannot replan: failed anchor lacks input/output requirements');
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
    return this.plan(startEntity, goalEntity);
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
          caps.map((c) => ({ name: c.name, description: c.description })),
      };
    }
    // 回退：直接从 ToolModule 取（未注册 ToolRegistrarModule 时）
    const tools = this.ctx.getModule<{
      name: string;
      getManager(): { getAll(): { name: string; description: string }[] };
    }>('tools');
    const mgr = tools?.getManager();
    const realTools: ToolDescription[] = mgr
      ? mgr.getAll().map((t) => ({ name: t.name, description: t.description }))
      : [];
    return { getAll: () => realTools };
  }

  /**
   * 创建规划 LLM 适配器（通过 LlmModule）
   */
  private createPlanningLLM(): PlanningLLM {
    if (!this.ctx) throw new Error('AnchorPlannerModule not initialized');
    const llm = this.ctx.getModule<LlmModule>('llm');
    if (!llm) throw new Error('LlmModule not available');
    return {
      suggestIntermediateEntities: async ({ start, goal, tools }) => {
        const toolDescriptions = tools
          .map((tool) => `- ${tool.name}: ${tool.description}`)
          .join('\n');
        const prompt = `You are a planning assistant. Given a start entity and a goal entity, suggest 1-3 intermediate entity types that could help transform the start into the goal.

Start entity: ${start.type} (${String(start.summary || '')})
Goal entity: ${goal.type} (${String(goal.summary || '')})

Available tools:
${toolDescriptions}

Return ONLY a JSON array of objects with "type" and "description" fields, for example:
[{"type":"intermediate_data","description":"structured outline"}]`;

        try {
          const response = await llm.chat({
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.3,
            maxTokens: 1024,
          });
          const content = response.choices[0]?.message?.content || '';
          const match = content.match(/\[[\s\S]*\]/);
          if (match) {
            return JSON.parse(match[0]) as Array<{
              type: DataEntity['type'];
              description: string;
            }>;
          }
        } catch {
          // 解析失败时返回空候选，由规划器决定是否可直达
        }
        return [];
      },
    };
  }

  /**
   * 组装 EFSMDefinition
   * - 为每个锚点生成具体的 promptTemplate（取代占位 "Transform X into Y"）
   * - 主路径 transition 串联相邻锚点，guard 检查源锚点 output 已产出
   * - goal 检查终端锚点 output 已产出
   */
  private assembleEFSM(anchors: Anchor[], goalEntity: DataEntity): EFSMDefinition {
    // 丰富每个锚点的 promptTemplate（理念 7：per-anchor 上下文设计）
    const enrichedAnchors = anchors.map((a) => this.enrichPromptTemplate(a));

    const transitions: Transition[] = [];
    for (let i = 0; i < enrichedAnchors.length - 1; i++) {
      const from = enrichedAnchors[i];
      const to = enrichedAnchors[i + 1];
      const guard: GuardCondition = {
        description: `Output of anchor "${from.name}" exists`,
        evaluate: (ctx) => !!ctx.getOutput(),
      };
      transitions.push({
        from: from.id,
        to: to.id,
        name: `${from.id}-->${to.id}`,
        guard,
      });
    }

    const terminalId = enrichedAnchors[enrichedAnchors.length - 1]?.id ?? '';
    const goal: GoalCondition = {
      description: `Terminal anchor "${terminalId}" produced output (${goalEntity.type})`,
      evaluate: (entities) =>
        entities.some(
          (e) => e.provenance?.anchorId === terminalId && e.type === 'draft_output',
        ),
    };

    return {
      anchors: enrichedAnchors,
      transitions,
      start: enrichedAnchors[0]?.id ?? '',
      goal,
    };
  }

  /**
   * 为锚点生成具体的 promptTemplate（取代占位 "Transform X into Y"）
   * 基于 input/output 实体需求与可用工具描述
   */
  private enrichPromptTemplate(anchor: Anchor): Anchor {
    const inputDesc = anchor.inputEntities
      .map((r) => `${r.type}${r.subtype ? `/${r.subtype}` : ''}`)
      .join(', ');
    const outputDesc = `${anchor.outputEntity.type}${anchor.outputEntity.subtype ? `/${anchor.outputEntity.subtype}` : ''}`;
    const toolsDesc =
      anchor.availableTools.length > 0
        ? `\nUse only these tools: ${anchor.availableTools.join(', ')}.`
        : '\nNo external tools; produce the output directly.';

    const promptTemplate = `Transform ${inputDesc || 'input'} into ${outputDesc}.` +
      `\nGoal: ${anchor.outputEntity.description}` +
      toolsDesc +
      `\nProduce a ${anchor.outputEntity.type} entity as output.`;

    return { ...anchor, promptTemplate };
  }
}

export default AnchorPlannerModule;
