/**
 * 步骤：接收用户输入
 * 将用户消息添加到会话管理器。
 *
 * user_input 数据实体由 EntityParser.parseUserInput 在 runAnchorChain 入口统一创建，
 * 并通过 AnchorContextImpl 构造时显式注入（理念 10：每个锚点复用同一 userEntity）。
 * 本步骤不再重复创建 user_input 实体，避免仓库膨胀。
 *
 * 锚点上下文为唯一执行路径（compat mode 已于 P7 移除）。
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
  if (!ctx.anchorContext) {
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  const userMsg = createUserMessage(ctx.userInput);
  session.getManager().addMessage(userMsg);

  // 同步更新上下文中的 sessionMessages 引用
  ctx.sessionMessages = session.getManager().getMessages() as SessionMessage[];

  return { action: 'continue' };
}
