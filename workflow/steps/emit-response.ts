/**
 * 步骤：输出最终响应
 * 将工作流生成的最终响应文本通过元数据返回给调用方
 * 单锚点模式下优先从 anchorContext 的输出实体取值
 */
import type { WorkflowContext, StepResult } from '../types.js';

export async function emitResponse(ctx: WorkflowContext): Promise<StepResult> {
  // 单锚点模式：优先使用 anchorContext 的输出实体
  if (ctx.anchorContext) {
    const output = ctx.anchorContext.getOutput();
    if (output && output.content !== undefined) {
      ctx.finalResponse = typeof output.content === 'string' ? output.content : JSON.stringify(output.content);
    }
  }

  // 如果 finalResponse 为空但会话中有最后一条 assistant 消息，则取之
  if (!ctx.finalResponse) {
    const session = ctx.getModule<import('../../src/core/module-registry.js').SessionModule>('session');
    if (session) {
      const msgs = session.getManager().getMessages();
      // 从后往前找最后一条 assistant 消息
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'assistant' && msgs[i].content) {
          ctx.finalResponse = msgs[i].content;
          break;
        }
      }
    }
  }

  ctx.finalResponse = ctx.finalResponse || '';
  return { action: 'break' };
}
