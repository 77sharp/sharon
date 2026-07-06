/**
 * 步骤：接收用户输入
 * 将用户消息添加到会话管理器，为后续步骤准备上下文
 * 若存在锚点上下文，同时将用户输入抽象为 user_input 数据实体
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type { SessionModule } from '../../src/core/module-registry.js';
import { createUserMessage } from '../../src/core/session-manager.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';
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

  // 单锚点模式：把用户输入包装为数据实体
  if (ctx.anchorContext) {
    const userEntity = createDataEntity({
      type: 'user_input',
      content: ctx.userInput,
      provenance: { anchorId: ctx.anchorContext.anchor.id, llm: false },
      summary: `User input: ${ctx.userInput.slice(0, 100)}`,
    });
    ctx.anchorContext.addEntity(userEntity);
  }

  return { action: 'continue' };
}
