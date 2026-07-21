/**
 * 步骤：emit-and-stance（Part II Task 19）
 *
 * 重构后 4 步流程的第 4 步：输出响应 + 立场转换
 *
 * 职责（合并 emit-response + stance 转换）：
 * 1. 从 anchorContext.getOutput() 取得 draft_output
 * 2. Fallback：maxRounds 到期时使用 finalResponse / assistantContent 兜底
 * 3. 通过 StanceModule.apply() 转换 draft_output → final_output（理念 7）
 * 4. 将 final_output 写入 anchorContext.output
 * 5. 记录 executionLog 入口/出口
 *
 * 边界：
 * - 此步骤为路径内执行步骤（肌肉），不是新锚点
 * - 立场转换原由 workflow-engine 末尾统一处理，现下沉到本步骤
 *
 * 设计：
 * - StanceModule 为可空（向后兼容）；为空时跳过 stance 转换，draft_output 直接变 final_output
 * - 复用 emit-response 的 fallback 逻辑
 */

import type { WorkflowContext, StepResult } from '../types.js';
import type { StanceModule } from '../../src/core/modules/stance-module.js';
import type { PathExecutionRecorderModule } from '../../src/core/modules/path-execution-recorder-module.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';

export async function emitAndStance(ctx: WorkflowContext): Promise<StepResult> {
  const startTs = Date.now();

  if (!ctx.anchorContext) {
    ctx.finalResponse = '';
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  let output = ctx.anchorContext.getOutput();

  // 执行轨迹：步骤入口
  const entryIn = {
    step: 'emit-and-stance' as const,
    timestamp: startTs,
    input: { draftOutputSummary: output?.summary?.slice(0, 200) },
  };
  ctx.executionLog.push(entryIn);

  // v1.4 Part III：emit execution_log_entry 事件（步骤入口）
  ctx.emit?.('execution_log_entry', {
    entry: entryIn,
    currentStepIndex: ctx.executionLog.length - 1,
    totalSteps: ctx.executionLog.length,
  });

  // Fallback：如果 inner loop 没有产出 output 实体（如 maxRounds 到期时 LLM 一直在做工具调用），
  // 优先从 intermediate 中挑选符合 transition.outputEntity.type 的实体作为 fallback，
  // 否则再使用 finalResponse / assistantContent 兜底创建 draft_output。
  if (!output) {
    const expectedType = ctx.anchorContext.transition?.outputEntity.type;
    const intermediates = ctx.anchorContext.getIntermediateEntities();
    const matched = expectedType
      ? intermediates.find((e) => e.type === expectedType)
      : intermediates[intermediates.length - 1];
    if (matched) {
      output = matched;
    } else {
      const fallbackContent = ctx.finalResponse || ctx.assistantContent || '';
      output = createDataEntity({
        type: expectedType || 'draft_output',
        content: fallbackContent || '(No output produced - max rounds reached)',
        provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
        summary: `Fallback output: ${fallbackContent.slice(0, 100) || '(empty)'}`,
      });
    }
    ctx.anchorContext.setOutput(output);
  }

  if (output.content !== undefined) {
    ctx.finalResponse =
      typeof output.content === 'string' ? output.content : JSON.stringify(output.content);
  } else {
    ctx.finalResponse = '';
  }

  // 立场转换（Part II Task 19：下沉到本步骤内部）
  // StanceModule 为可空（向后兼容）；为空时跳过 stance 转换
  // 【关键】先 addEntity(draft_output) 让 EFSM goal 满足（goal 要求 draft_output 存在），
  // 再调用 StanceModule 转换得到 final_output 作为 output
  // Part II Task 21（方案 C 修复）：在 setOutput(finalOutput) 覆盖前，
  // 先把当前 output（即 inner loop 真实产出的实体）保存到 preStanceOutput，
  // 供 output_type_match 验证器检查 transition.outputEntity.type 时使用。
  ctx.anchorContext.preStanceOutput = output;

  const stanceModule = ctx.getModule<StanceModule>('stance');
  if (stanceModule && ctx.anchorContext.systemStanceEntity) {
    // 确保 draft_output 已在仓库中（EFSM goal 依赖 draft_output 存在）
    try {
      ctx.anchorContext.addEntity(output);
    } catch {
      // 重复添加会抛错（FSEntityRepository 基于 Map 幂等），吞掉
    }
    try {
      const finalOutput = await stanceModule.apply(output, ctx.anchorContext.systemStanceEntity);
      // final_output 写入 anchorContext.output
      ctx.anchorContext.setOutput(finalOutput);
      if (finalOutput.content !== undefined) {
        ctx.finalResponse =
          typeof finalOutput.content === 'string'
            ? finalOutput.content
            : JSON.stringify(finalOutput.content);
      }
    } catch {
      // 立场转换失败：保留 draft_output 作为输出（不阻断流程）
    }
  }
  // 执行轨迹：步骤出口
  const entryOut = {
    step: 'emit-and-stance' as const,
    timestamp: Date.now(),
    input: { draftOutputSummary: output?.summary?.slice(0, 200) },
    output: { finalResponseLength: ctx.finalResponse?.length ?? 0 },
    durationMs: Date.now() - startTs,
  };
  ctx.executionLog.push(entryOut);

  // v1.4 Part III：emit execution_log_entry 事件（步骤出口）
  ctx.emit?.('execution_log_entry', {
    entry: entryOut,
    currentStepIndex: ctx.executionLog.length - 1,
    totalSteps: ctx.executionLog.length,
  });

  // 规格 execution-record-review：emit-and-stance 是 anchorInnerLoop 最后一步，
  // 在此 finalize transition（计算 metrics 并推入 recorder 缓存）
  const recorder = ctx.getModule<PathExecutionRecorderModule>('path-execution-recorder');
  if (recorder) {
    // 记录 final_output 实体变更（spec Task 6.5）
    const finalOutput = ctx.anchorContext.getOutput();
    if (finalOutput) {
      recorder.recordEntityChange(ctx, {
        entityId: finalOutput.id,
        entityType: finalOutput.type,
        changeType: 'created',
        source: { anchorId: ctx.anchorContext.anchor.id, llm: true },
        summary: finalOutput.summary || `Output: ${typeof finalOutput.content === 'string' ? finalOutput.content.slice(0, 100) : '(non-string)'}`,
        timestamp: Date.now(),
      });
    }
    recorder.finalizeTransition(ctx);
  }

  return { action: 'break' };
}

// 保留旧名称作为 alias
export { emitAndStance as emitResponseV2 };

export const STEP_NAME = 'emit-and-stance' as const;

export default emitAndStance;
