/**
 * 步骤：输出最终响应
 * 从 anchorContext 的输出实体取得最终响应文本并结束工作流。
 *
 * 锚点上下文为唯一执行路径（compat mode 已于 P7 移除）。
 */
import type { WorkflowContext, StepResult } from '../types.js';

export async function emitResponse(ctx: WorkflowContext): Promise<StepResult> {
  if (!ctx.anchorContext) {
    ctx.finalResponse = '';
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  const output = ctx.anchorContext.getOutput();
  if (output && output.content !== undefined) {
    ctx.finalResponse =
      typeof output.content === 'string' ? output.content : JSON.stringify(output.content);
  } else {
    ctx.finalResponse = '';
  }

  return { action: 'break' };
}
