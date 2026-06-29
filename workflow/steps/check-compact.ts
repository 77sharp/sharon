/**
 * 步骤：检查并执行压缩
 * 估算当前消息列表的 token 数，如果超过阈值则触发自动压缩
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type { CompactionModule, ApiModule } from '../../src/core/module-registry.js';

export async function checkCompact(ctx: WorkflowContext): Promise<StepResult> {
  const compaction = ctx.getModule<CompactionModule>('compaction');
  if (!compaction) {
    return { action: 'continue' }; // 没有压缩模块，直接继续
  }

  const manager = compaction.getManager();

  // 检查是否需要自动压缩
  if (!manager.shouldAutoCompact(ctx.messages)) {
    return { action: 'continue' };
  }

  const api = ctx.getModule<ApiModule>('api');
  if (!api) {
    return { action: 'continue' };
  }

  const model = ctx.metadata.model as string || '';
  if (!model) {
    return { action: 'continue' };
  }

  try {
    const apiClient = api.getClient();
    const sessionMsgs = ctx.sessionMessages;
    const result = await manager.autoCompact(
      ctx.messages,
      sessionMsgs,
      apiClient,
      model
    );

    if (result.result) {
      // 更新上下文中的消息列表
      ctx.messages.length = 0;
      ctx.messages.push(...result.apiMessages);
      ctx.sessionMessages = result.sessionMessages;
    }
  } catch {
    // 压缩失败不阻塞流程
  }

  return { action: 'continue' };
}
