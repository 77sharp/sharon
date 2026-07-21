/**
 * 步骤：capture-input（Part II Task 19）
 *
 * 重构后 4 步流程的第 1 步：捕获输入
 *
 * 职责（合并 receive-input + 增强）：
 * 1. 将用户消息添加到会话管理器
 * 2. 同步 sessionMessages 引用到 WorkflowContext
 * 3. 记录 executionLog 入口/出口
 *
 * 边界（来自 Part II）：
 * - 此步骤为路径内执行步骤（肌肉），不是新锚点
 * - userEntity 的创建由 runAnchorChain 入口的 EntityParser 统一处理
 *
 * 兼容：
 * - 内部仍调用 receive-input() 保持会话管理逻辑一致
 * - executionLog 是 Part II 增强，不影响现有 6 步流程行为
 */

import type { WorkflowContext, StepResult } from '../types.js';
import type { SessionModule } from '../../src/core/module-registry.js';
import type { PathExecutionRecorderModule } from '../../src/core/modules/path-execution-recorder-module.js';
import { createUserMessage } from '../../src/core/session-manager.js';
import type { SessionMessage } from '../../src/types/agent.js';
import { randomUUID } from 'node:crypto';

export async function captureInput(ctx: WorkflowContext): Promise<StepResult> {
  const startTs = Date.now();

  // 执行轨迹（Part II Task 12）：步骤入口
  const entryIn = {
    step: 'capture-input' as const,
    timestamp: startTs,
    input: { userInput: ctx.userInput?.slice(0, 200) },
  };
  ctx.executionLog.push(entryIn);

  // v1.4 Part III：emit execution_log_entry 事件（步骤入口）
  ctx.emit?.('execution_log_entry', {
    entry: entryIn,
    currentStepIndex: ctx.executionLog.length - 1,
    totalSteps: ctx.executionLog.length,
  });

  const session = ctx.getModule<SessionModule>('session');
  if (!session) {
    return { action: 'break', data: { error: 'SessionModule not found' } };
  }
  if (!ctx.anchorContext) {
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  // 与原 receive-input 一致的核心逻辑
  const userMsg = createUserMessage(ctx.userInput);
  session.getManager().addMessage(userMsg);

  // 同步更新上下文中的 sessionMessages 引用
  ctx.sessionMessages = session.getManager().getMessages() as SessionMessage[];

  // 执行轨迹：步骤出口
  const entryOut = {
    step: 'capture-input' as const,
    timestamp: Date.now(),
    input: { userInput: ctx.userInput?.slice(0, 200) },
    output: { userEntity: ctx.anchorContext.userEntity?.summary?.slice(0, 200) },
    durationMs: Date.now() - startTs,
  };
  ctx.executionLog.push(entryOut);

  // v1.4 Part III：emit execution_log_entry 事件（步骤出口）
  ctx.emit?.('execution_log_entry', {
    entry: entryOut,
    currentStepIndex: ctx.executionLog.length - 1,
    totalSteps: ctx.executionLog.length,
  });

  // 规格 execution-record-review：capture-input 是 anchorInnerLoop 第 1 步，
  // 在此 beginTransition 创建 PathExecutionRecord（供后续 build-and-call / execute-tools 共享）
  const recorder = ctx.getModule<PathExecutionRecorderModule>('path-execution-recorder');
  if (recorder && ctx.anchorContext && ctx.transition) {
    recorder.beginTransition(ctx, ctx.transition, ctx.anchorContext);
    // 记录 userEntity 实体变更（spec Task 6.2）
    if (ctx.anchorContext.userEntity) {
      recorder.recordEntityChange(ctx, {
        entityId: ctx.anchorContext.userEntity.id,
        entityType: 'user_input',
        changeType: 'created',
        source: { anchorId: ctx.anchorContext.anchor.id, llm: false },
        summary: ctx.anchorContext.userEntity.summary || 'User input',
        timestamp: Date.now(),
      });
    }
  }

  return { action: 'continue' };
}

// 保留旧名称作为 alias，避免破坏测试
export { captureInput as receiveInputV2 };

// 用于在测试中识别当前步骤
export const STEP_NAME = 'capture-input' as const;
export const STEP_ID = `step_${randomUUID().slice(0, 8)}`;

export default captureInput;
