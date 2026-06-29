/**
 * 步骤：接收用户输入
 * 将用户消息添加到会话管理器，为后续步骤准备上下文
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type { SessionModule } from '../../src/core/module-registry.js';
import { createUserMessage } from '../../src/core/session-manager.js';
import type { SessionMessage } from '../../src/types/agent.js';

export async function receiveInput(ctx: WorkflowContext): Promise<StepResult> {
  const session = ctx.getModule<SessionModule>('session');
  if (!session) {
    return { action: 'break', data: { error: 'SessionModule not found' } };
  }

  const userMsg = createUserMessage(ctx.userInput);
  session.getManager().addMessage(userMsg);

  // 同步更新上下文中的 sessionMessages 引用
  ctx.sessionMessages = session.getManager().getMessages() as SessionMessage[];

  return { action: 'continue' };
}
