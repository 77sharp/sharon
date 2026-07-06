/**
 * 锚点有限状态机：项目人格转换器
 */

import { randomUUID } from 'node:crypto';
import type { DataEntity } from './types.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 将 draft_output 按 system_stance 转换为 final_output */
export class StanceTransformer {
  transform(draftOutput: DataEntity, systemStance: DataEntity): DataEntity {
    if (draftOutput.type !== 'draft_output') {
      throw new Error(
        `Expected draftOutput type to be "draft_output", got "${draftOutput.type}"`,
      );
    }

    if (systemStance.type !== 'system_stance') {
      throw new Error(
        `Expected systemStance type to be "system_stance", got "${systemStance.type}"`,
      );
    }

    const baseText = String(draftOutput.content ?? '');
    const transformed = this.applyStance(baseText, systemStance.content);

    return {
      id: randomUUID(),
      type: 'final_output',
      content: transformed,
      provenance: {
        ...draftOutput.provenance,
        llm: true,
      },
      verified: false,
      dependencies: [...draftOutput.dependencies, systemStance.id],
      createdAt: Date.now(),
      summary: `final output transformed by system stance ${systemStance.id}`,
    };
  }

  private applyStance(text: string, stanceContent: unknown): string {
    if (typeof stanceContent === 'string') {
      if (stanceContent.trim().length === 0) {
        return text;
      }
      return `${text}\n\n[System stance: ${stanceContent}]`;
    }

    if (isPlainObject(stanceContent)) {
      const tone =
        typeof stanceContent.tone === 'string' ? stanceContent.tone.trim() : '';
      const style =
        typeof stanceContent.style === 'string'
          ? stanceContent.style.trim()
          : '';

      if (tone.length === 0 && style.length === 0) {
        return text;
      }

      const directives: string[] = [];
      if (tone.length > 0) {
        directives.push(`tone: ${tone}`);
      }
      if (style.length > 0) {
        directives.push(`style: ${style}`);
      }

      return `[${directives.join(', ')}]\n${text}`;
    }

    return text;
  }
}
