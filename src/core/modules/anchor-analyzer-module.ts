/**
 * 情景状态锚点分析器模块（理念 9）
 *
 * 封装 AnchorAnalyzer 为 IModule，纳入模块注册中心统一管理生命周期。
 * 通过 getAnalyzer() 获取分析器实例，用于分析锚点对应的数据实体。
 *
 * @module core/modules/anchor-analyzer-module
 */

import type { IModule, ModuleContext } from '../module-registry.js';
import { AnchorAnalyzer } from '../anchor/anchor-analyzer.js';
import type { GoalPredictionLLM } from '../anchor/anchor-analyzer.js';
import type { LlmModule } from './llm-module.js';

/**
 * 锚点分析器模块
 * 提供情景状态锚点的数据实体分析能力
 */
export class AnchorAnalyzerModule implements IModule {
  readonly name = 'anchor-analyzer';

  private ctx: ModuleContext | null = null;

  private analyzer: AnchorAnalyzer | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    const llm = ctx.getModule<LlmModule>('llm');
    const goalLLM: GoalPredictionLLM | undefined = llm ? {
      predictGoalEntity: async (input: string) => {
        const prompt = `Given this user input, predict what type of entity the task should produce as its primary output.

Valid entity types: file, document, tool_result, intermediate_data, draft_output

User input: ${input}

Respond with ONLY a JSON object: {"type": "entity_type", "summary": "brief description of the goal"}
If the task is simple dialogue needing no special output type, respond with: {"type": "draft_output", "summary": "Reply text"}`;
        try {
          const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 128 });
          if (result && typeof result === 'object' && 'type' in result) {
            const r = result as { type: string; summary?: string };
            return { type: r.type, summary: r.summary || `Goal: ${r.type}` };
          }
        } catch {
          // LLM 失败时返回 null
        }
        return null;
      },
    } : undefined;
    this.analyzer = new AnchorAnalyzer(goalLLM);
  }

  /** 获取 AnchorAnalyzer 实例 */
  getAnalyzer(): AnchorAnalyzer {
    if (!this.analyzer) {
      throw new Error('AnchorAnalyzerModule not initialized. Call initialize() first.');
    }
    return this.analyzer;
  }

  /** 获取模块上下文（供需要跨模块访问的场景使用） */
  getContext(): ModuleContext {
    if (!this.ctx) {
      throw new Error('AnchorAnalyzerModule not initialized. Call initialize() first.');
    }
    return this.ctx;
  }
}

export default AnchorAnalyzerModule;
