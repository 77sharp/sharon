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
   * P2 占位：P6 实现，生成绕过 failed 锚点的子 EFSM 并 splice 进主 EFSM
   */
  async replan(failed: Anchor, _exclude: string[]): Promise<EFSMDefinition> {
    throw new Error(
      `AnchorPlannerModule.replan not implemented yet (P6). Failed anchor: ${failed.id}`,
    );
  }

  /**
   * 构建工具注册表适配器（plan 时惰性从 ToolModule 解析）
   * P2: 从 ToolModule 取工具描述；P4 将接入 ToolRegistrarModule.describeCapabilities
   */
  private buildToolRegistry(): ToolRegistryLike {
    if (!this.ctx) throw new Error('AnchorPlannerModule not initialized');
    const tools = this.ctx.getModule<{
      name: string;
      getManager(): { getAll(): { name: string; description: string }[] };
    }>('tools');
    const mgr = tools?.getManager();
    const realTools: ToolDescription[] = mgr
      ? mgr.getAll().map((t) => ({ name: t.name, description: t.description }))
      : [];
    // 占位能力：P4 由 ToolRegistrarModule 注册的真实能力替代
    const synthetic: ToolDescription = {
      name: 'generate_final_output',
      description: 'Generate final_output from user_input',
    };
    return { getAll: () => [...realTools, synthetic] };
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
   * - 主路径 transition 串联相邻锚点，guard 检查源锚点 output 已产出
   * - goal 检查终端锚点 output 已产出
   */
  private assembleEFSM(anchors: Anchor[], goalEntity: DataEntity): EFSMDefinition {
    const transitions: Transition[] = [];
    for (let i = 0; i < anchors.length - 1; i++) {
      const from = anchors[i];
      const to = anchors[i + 1];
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

    const terminalId = anchors[anchors.length - 1]?.id ?? '';
    const goal: GoalCondition = {
      description: `Terminal anchor "${terminalId}" produced output (${goalEntity.type})`,
      evaluate: (entities) =>
        entities.some(
          (e) => e.provenance?.anchorId === terminalId && e.type === 'draft_output',
        ),
    };

    return { anchors, transitions, start: anchors[0]?.id ?? '', goal };
  }
}

export default AnchorPlannerModule;
