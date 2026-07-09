/**
 * 步骤：输出最终响应
 * 从 anchorContext 的输出实体取得最终响应文本并结束工作流。
 *
 * 锚点上下文为唯一执行路径（compat mode 已于 P7 移除）。
 */
import type { WorkflowContext, StepResult } from '../types.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';

export async function emitResponse(ctx: WorkflowContext): Promise<StepResult> {
  if (!ctx.anchorContext) {
    ctx.finalResponse = '';
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  let output = ctx.anchorContext.getOutput();

  // Fallback：如果 inner loop 没有产出 draft_output（如 maxRounds 到期时 LLM 一直在做工具调用），
  // 使用 finalResponse 或 intermediate 内容创建一个 fallback draft_output
  if (!output) {
    const fallbackContent = ctx.finalResponse || ctx.assistantContent || '';
    output = createDataEntity({
      type: 'draft_output',
      content: fallbackContent || '(No output produced - max rounds reached)',
      provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
      summary: `Fallback output: ${fallbackContent.slice(0, 100) || '(empty)'}`,
    });
    ctx.anchorContext.setOutput(output);
  }

  if (output.content !== undefined) {
    ctx.finalResponse =
      typeof output.content === 'string' ? output.content : JSON.stringify(output.content);
  } else {
    ctx.finalResponse = '';
  }

  return { action: 'break' };
}
