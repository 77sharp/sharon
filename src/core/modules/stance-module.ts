/**
 * 人格上下文模块（理念 7：LLM 作为流式上下文，在 stance 转换点被调用）
 *
 * 取代 StanceTransformer 的字符串拼接却假标 provenance.llm=true 的问题。
 * - 默认指令式注入（保持行为兼容），诚实标记 llm=false
 * - 可选 LLM 驱动模式（useLlm=true），通过 LlmModule 做真实转换，标记 llm=true
 *
 * @module core/modules/stance-module
 */

import { randomUUID } from 'node:crypto';
import type { IModule, ModuleContext } from '../module-registry.js';
import type { DataEntity } from '../anchor/types.js';
import type { LlmModule } from './llm-module.js';

export class StanceModule implements IModule {
  readonly name = 'stance';

  private ctx: ModuleContext | null = null;
  /** 是否启用 LLM 驱动转换（Part II Task 18：默认 true） */
  private useLlm = true;

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
  }

  /** 设置是否启用 LLM 驱动 */
  setUseLlm(enabled: boolean): void {
    this.useLlm = enabled;
  }

  /**
   * 将 draft_output 按 system_stance 转换为 final_output
   * provenance.llm 与实际是否调用 LLM 一致（修正假标记）
   */
  async apply(draft: DataEntity, stance: DataEntity): Promise<DataEntity> {
    if (draft.type !== 'draft_output') {
      throw new Error(`Expected draft_output, got "${draft.type}"`);
    }
    if (stance.type !== 'system_stance') {
      throw new Error(`Expected system_stance, got "${stance.type}"`);
    }

    const draftText = String(draft.content ?? '');
    const stanceText =
      typeof stance.content === 'string' ? stance.content : JSON.stringify(stance.content);
    const stanceDirective = this.formatStanceDirective(stance.content);

    // LLM 驱动模式（可选）
    if (this.useLlm) {
      const llm = this.ctx?.getModule<LlmModule>('llm');
      if (llm && stanceText.trim()) {
        const prompt = `Rewrite the following draft output according to the system stance. Return ONLY the rewritten text, no explanation.

System stance: ${stanceText}

Draft output:
${draftText}`;
        try {
          const resp = await llm.chat({
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.3,
            maxTokens: 1024,
          });
          const content = resp.choices[0]?.message?.content || '';
          if (content.trim()) {
            return this.makeFinal(content, draft, stance, true);
          }
        } catch {
          // LLM 失败回退到指令式
        }
      }
    }

    // 默认指令式注入（诚实标记 llm=false）
    const content = stanceDirective ? `${stanceDirective}\n${draftText}` : draftText;
    return this.makeFinal(content, draft, stance, false);
  }

  /** 格式化 stance 指令前缀（Part II Task 18.2：支持结构化 content） */
  private formatStanceDirective(stanceContent: unknown): string {
    if (typeof stanceContent === 'string') {
      return stanceContent.trim() ? `[${stanceContent.trim()}]` : '';
    }
    if (stanceContent && typeof stanceContent === 'object') {
      const rec = stanceContent as Record<string, unknown>;
      const parts: string[] = [];
      // Part II Task 18.2：结构化 stance 支持
      if (typeof rec.tone === 'string' && rec.tone.trim()) parts.push(`tone: ${rec.tone.trim()}`);
      if (typeof rec.style === 'string' && rec.style.trim()) parts.push(`style: ${rec.style.trim()}`);
      if (typeof rec.persona === 'string' && rec.persona.trim()) parts.push(`persona: ${rec.persona.trim()}`);
      if (Array.isArray(rec.constraints) && rec.constraints.length > 0) {
        parts.push(`constraints: ${rec.constraints.filter((c: unknown) => typeof c === 'string').join('; ')}`);
      } else if (typeof rec.constraints === 'string' && rec.constraints.trim()) {
        parts.push(`constraints: ${rec.constraints.trim()}`);
      }
      return parts.length ? `[${parts.join(', ')}]` : '';
    }
    return '';
  }

  private makeFinal(
    content: string,
    draft: DataEntity,
    stance: DataEntity,
    llmUsed: boolean,
  ): DataEntity {
    return {
      id: randomUUID(),
      type: 'final_output',
      content,
      provenance: { ...draft.provenance, llm: llmUsed },
      verified: false,
      dependencies: [...draft.dependencies, stance.id],
      createdAt: Date.now(),
      summary: llmUsed
        ? 'final output transformed by system stance (LLM)'
        : 'final output (stance directive injection)',
    };
  }
}

export default StanceModule;
