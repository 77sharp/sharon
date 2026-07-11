/**
 * 步骤：build-and-call（Part II Task 19）
 *
 * 重构后 4 步流程的第 2 步：构建提示词 + 检查压缩 + 调用 LLM
 *
 * 职责（合并 build-prompt + check-compact + call-api）：
 * 1. 通过 ContextBuilderModule 构造上下文（per-anchor 实体选择 + token 预算）
 * 2. 附加 memory/skill sections
 * 3. 估算 token 使用量，必要时自动压缩
 * 4. 调用 AI API（非流式 / 流式），将最终产物保存为 draft_output 实体
 *
 * 边界：
 * - 此步骤为路径内执行步骤（肌肉），不是新锚点
 * - 内部按顺序调用 build-prompt / check-compact / call-api 的核心逻辑
 *
 * 兼容：
 * - 完全复用 3 个原步骤的实现，避免代码重复
 * - executionLog 记录 LLM 调用耗时（durationMs > 0）
 */

import type { WorkflowContext, StepResult } from '../types.js';
import { buildPrompt } from './build-prompt.js';
import { checkCompact } from './check-compact.js';
import { callApi } from './call-api.js';

export async function buildAndCall(ctx: WorkflowContext): Promise<StepResult> {
  const startTs = Date.now();

  // 执行轨迹：步骤入口
  ctx.executionLog.push({
    step: 'build-and-call',
    timestamp: startTs,
    input: { messageCount: ctx.messages?.length ?? 0 },
  });

  // 阶段 1：构建提示词（per-anchor 实体选择 + token 预算）
  const buildResult = await buildPrompt(ctx);
  if (buildResult.action === 'break') {
    return buildResult;
  }

  // 阶段 2：检查并执行压缩（必要时）
  await checkCompact(ctx);

  // 阶段 3：调用 AI API（非流式 / 流式）
  const callResult = await callApi(ctx);

  // 执行轨迹：步骤出口
  ctx.executionLog.push({
    step: 'build-and-call',
    timestamp: Date.now(),
    input: { messageCount: ctx.messages?.length ?? 0 },
    output: {
      hasToolCalls: ctx.hasToolCalls,
      finalResponseLength: (ctx.finalResponse || ctx.assistantContent || '').length,
    },
    durationMs: Date.now() - startTs,
  });

  return callResult;
}

// 保留旧名称作为 alias
export { buildAndCall as buildPromptAndCall };

export const STEP_NAME = 'build-and-call' as const;

export default buildAndCall;
