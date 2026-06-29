/**
 * 工作流引擎
 * 管理工作流的加载和执行，提供步骤循环、条件判断、流程控制能力
 *
 * 执行流程：
 * 1. 调用 execute(workflow, context) 开始执行
 * 2. 按顺序遍历 workflow.steps
 * 3. 对每个步骤检查 condition（如果有），false 则 skip
 * 4. 执行步骤的 execute 方法，获取 StepResult
 * 5. 根据 StepResult 控制流程：
 *    - continue: 继续下一个步骤
 *    - break: 结束执行
 *    - loop: 跳转到指定步骤重新执行
 *    - skip: 跳过当前步骤，继续下一个
 * 6. 达到 maxSteps 限制时强制停止
 *
 * @module workflow/index
 */

import type { Workflow, WorkflowContext, WorkflowStep, StepResult, WorkflowEngineConfig } from './types.js';

/**
 * 工作流引擎类
 * 负责加载和执行工作流，提供流程控制能力
 */
export class WorkflowEngine {
  private config: WorkflowEngineConfig;

  constructor(config?: WorkflowEngineConfig) {
    this.config = {
      maxSteps: config?.maxSteps ?? 1000,
      debug: config?.debug ?? false
    };
  }

  /**
   * 执行一个工作流
   * @param workflow - 要执行的工作流定义
   * @param context - 初始化的上下文
   * @returns 执行完成后的上下文（包含 finalResponse）
   */
  async execute(workflow: Workflow, context: WorkflowContext): Promise<WorkflowContext> {
    let stepCount = 0;
    let currentIndex = 0;

    while (currentIndex < workflow.steps.length) {
      // 防止死循环
      if (stepCount >= (this.config.maxSteps ?? 1000)) {
        if (this.config.debug) {
          console.warn(`[WorkflowEngine] Max steps (${this.config.maxSteps}) reached, stopping.`);
        }
        break;
      }

      const step = workflow.steps[currentIndex];
      stepCount++;

      // 检查中断信号
      if (context.abortSignal?.aborted) {
        if (this.config.debug) {
          console.log(`[WorkflowEngine] Aborted at step "${step.name}"`);
        }
        break;
      }

      // 条件判断
      if (step.condition) {
        const shouldRun = await Promise.resolve(step.condition(context));
        if (!shouldRun) {
          if (this.config.debug) {
            console.log(`[WorkflowEngine] Step "${step.name}" skipped (condition false)`);
          }
          currentIndex++;
          continue;
        }
      }

      // 执行步骤
      if (this.config.debug) {
        console.log(`[WorkflowEngine] Executing step "${step.name}" (step ${stepCount})`);
      }

      let result: StepResult;
      try {
        result = await step.execute(context);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (this.config.debug) {
          console.error(`[WorkflowEngine] Step "${step.name}" failed: ${msg}`);
        }
        throw error;
      }

      // 处理结果
      switch (result.action) {
        case 'continue':
          if (this.config.debug) {
            console.log(`[WorkflowEngine] Step "${step.name}" → continue`);
          }
          currentIndex++;
          break;

        case 'break':
          if (this.config.debug) {
            console.log(`[WorkflowEngine] Step "${step.name}" → break`);
          }
          return context;

        case 'loop': {
          const targetName = result.targetStep || '';
          if (targetName) {
            // 按名称查找步骤
            const targetIdx = workflow.steps.findIndex(s => s.name === targetName);
            if (targetIdx >= 0) {
              currentIndex = targetIdx;
              if (this.config.debug) {
                console.log(`[WorkflowEngine] Step "${step.name}" → loop to "${targetName}" (idx ${targetIdx})`);
              }
            } else {
              // 未找到目标步骤，回退到当前步骤
              if (this.config.debug) {
                console.warn(`[WorkflowEngine] Loop target "${targetName}" not found, looping to current step`);
              }
            }
          } else {
            // 没有指定目标，回退到当前步骤开头
            if (this.config.debug) {
              console.log(`[WorkflowEngine] Step "${step.name}" → loop to current`);
            }
          }
          break;
        }

        case 'skip':
          if (this.config.debug) {
            console.log(`[WorkflowEngine] Step "${step.name}" → skip (${result.reason || 'no reason'})`);
          }
          currentIndex++;
          break;

        default:
          currentIndex++;
          break;
      }
    }

    return context;
  }

  /**
   * 更新引擎配置
   */
  updateConfig(config: Partial<WorkflowEngineConfig>): void {
    this.config = { ...this.config, ...config };
  }
}

export default WorkflowEngine;
