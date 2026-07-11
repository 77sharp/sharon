/**
 * Transition Action 工厂（理念 14：Transition 为执行体容器）
 *
 * 将 anchorInnerLoop 的 4 步执行逻辑封装为可复用的 transition.action 工厂函数。
 *
 * 设计要点：
 * - createTransitionActionFactory(deps)：生产完整 4 步执行体（接收 AnchorContext →
 *   构建 WorkflowContext → stepExecutor.execute(anchorInnerLoop) → 处理输出 → 返回 ctx）。
 *   Task 8：由 WorkflowEngine 在 driveEFSM 前遍历 efsm.transitions 注入。
 *   executeAnchor 通过 incoming transition 的 action 执行 inner loop；
 *   driveEFSM 的 outgoing action 调用时，通过 output 守卫跳过已执行的 inner loop，
 *   避免双重执行。
 * - createPlaceholderTransitionAction(transition)：轻量占位 action，仅做上下文准备
 *   （重置 per-anchor 轮次计数），不执行 inner loop。
 *   assembleEFSM 中作为默认值，由 WorkflowEngine 在 driveEFSM 前覆盖为真实 action。
 *
 * Part II Task 19 变更：
 * - 步骤数从 6 步精简为 4 步（capture-input → build-and-call → execute-tools → emit-and-stance）
 * - 立场转换已下沉到 emit-and-stance 步骤内部，本工厂无需再处理 stance
 *
 * @module workflow/workflows/transition-action
 */

import type { AnchorContext, EntityRepository, Transition } from '../../src/core/anchor/types.js';
import type { StepExecutor } from '../index.js';
import { anchorInnerLoop } from './anchor-inner-loop.js';
import type { WorkflowContext } from '../types.js';

/** transition action 工厂依赖（由 WorkflowEngine 注入） */
export interface TransitionActionFactoryDeps {
  /** 步骤执行器，推进 anchorInnerLoop 4 步工作流 */
  stepExecutor: StepExecutor;
  /** 由 AnchorContext + Transition 构建 WorkflowContext 的函数 */
  buildWorkflowContext: (
    anchorContext: AnchorContext,
    transition: Transition,
  ) => WorkflowContext;
  /** 实体仓库，用于将 output 加入仓库 */
  repository: EntityRepository;
}

/**
 * 创建 transition action 工厂
 *
 * 返回的函数接收一个 Transition，返回其对应的 action 执行函数：
 * action(ctx: AnchorContext) → 构建 WorkflowContext → 执行 4 步工作流 → 返回 ctx
 *
 * 使用示例：
 * ```ts
 * const makeAction = createTransitionActionFactory({
 *   stepExecutor,
 *   buildWorkflowContext: (actx, t) => this.buildAnchorWorkflowContext(msg, actx, repo, snaps, stream, t),
 * });
 * for (const t of efsm.transitions) t.action = makeAction(t);
 * ```
 */
export function createTransitionActionFactory(deps: TransitionActionFactoryDeps) {
  return (transition: Transition): Transition['action'] => {
    return async (ctx: AnchorContext): Promise<AnchorContext> => {
      // 防双重执行：若 output 已产出（executeAnchor 已通过 incoming action 执行过
      // inner loop，或起始锚点直接执行了 inner loop），直接返回
      if (ctx.getOutput()) {
        return ctx;
      }
      // 理念 14：从 transition 获取 promptTemplate/availableTools/maxRounds/verifiers，
      // 注入 WorkflowContext 供 4 步流程使用
      const wfCtx = deps.buildWorkflowContext(ctx, transition);
      // 同步 transition.maxRounds 到 wfCtx（让 inner loop 能感知轮次限制）
      if (transition.maxRounds) {
        wfCtx.maxRounds = transition.maxRounds;
      }
      // 执行 anchorInnerLoop 4 步工作流（capture-input → build-and-call → execute-tools → emit-and-stance）
      // 立场转换已下沉到 emit-and-stance 步骤内部
      await deps.stepExecutor.execute(anchorInnerLoop, wfCtx);
      // 处理输出：将 output 加入仓库（repository.add 基于 Map，重复添加幂等）
      const output = ctx.getOutput();
      if (output) {
        deps.repository.add(output);
      }
      // 返回当前 AnchorContext（4 步流程已通过 anchorContext.setOutput 产出 output）
      return ctx;
    };
  };
}

/**
 * 创建轻量占位 transition action
 *
 * 仅做 per-anchor 上下文准备（重置轮次计数），不执行 inner loop。
 * 用于 assembleEFSM / 在 Task 9/10 完成完整执行模型迁移前的过渡阶段。
 */
export function createPlaceholderTransitionAction(): Transition['action'] {
  return async (ctx: AnchorContext): Promise<AnchorContext> => {
    // 为下一锚点准备上下文：重置 per-anchor 轮次计数
    // （transition 的 promptTemplate/availableTools 已在 buildAnchorWorkflowContext 注入）
    ctx.roundCount = 0;
    return ctx;
  };
}

export default createTransitionActionFactory;