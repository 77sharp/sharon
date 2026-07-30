/**
 * Sharon 真实任务跑分 Runner
 *
 * 直接调用项目自带的 WorkflowEngine，订阅事件记录指标，
 * 跑单个任务并返回结构化结果。
 *
 * 关键设计：
 * - 复用项目原有 WorkflowEngine（不重新实现）
 * - 通过事件订阅统计 steps/llm_calls/verifier_runs/rollbacks
 * - 完整捕获工具调用记录，便于分析
 * - 强制超时机制（防止失控）
 *
 * @module benchmarks/runners/sharon-real-task-runner
 */

import { WorkflowEngine } from '../../src/core/workflow-engine.js';
import type { AgentEvent } from '../../src/types/agent.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdirSync } from 'node:fs';

// ============================================================================
// 类型定义
// ============================================================================

export interface Task {
  id: string;
  category: 'single' | 'multi' | 'multiturn' | 'failure';
  difficulty: 'easy' | 'medium' | 'hard';
  question: string;
  required_tools: string[];
  check_type: 'text_contains' | 'text_contains_any' | 'file_exists' | 'file_contains';
  check_target: string | string[];
  timeout_ms: number;
  expect_failure?: boolean;
  followup?: string;
  followup_check?: string[];
}

export interface TaskResult {
  taskId: string;
  category: string;
  difficulty: string;
  success: boolean;        // 是否通过检查
  passed: boolean;         // 通过 = success == expect_failure(取反)
  output: string;          // 模型的最终输出
  steps: number;           // 锚点完成数
  llmCalls: number;        // LLM 调用次数
  verifierRuns: number;    // 验证器执行次数
  rollbacks: number;       // 快照回退次数
  toolCalls: Array<{       // 工具调用记录
    name: string;
    args: Record<string, any>;
    success: boolean;
    error?: string;
    latencyMs: number;
  }>;
  startTime: number;
  endTime: number;
  latencyMs: number;
  timedOut: boolean;
  error?: string;
  expectFailure: boolean;
}

// ============================================================================
// 验证逻辑
// ============================================================================

function checkOutput(task: Task, output: string): boolean {
  if (task.check_type === 'text_contains' || task.check_type === 'text_contains_any') {
    const targets = Array.isArray(task.check_target) ? task.check_target : [task.check_target as string];
    if (task.check_type === 'text_contains') {
      // 全部包含
      return targets.every((t) => output.includes(t));
    } else {
      // 至少一个包含
      return targets.some((t) => output.includes(t));
    }
  }
  if (task.check_type === 'file_exists') {
    const path = task.check_target as string;
    if (!existsSync(path)) return false;
    if (!task.followup_check) return true;
    const content = readFileSync(path, 'utf-8');
    return task.followup_check.every((t) => content.includes(t));
  }
  if (task.check_type === 'file_contains') {
    const path = task.check_target as string;
    if (!existsSync(path)) return false;
    const content = readFileSync(path, 'utf-8');
    return (task.check_target as string[]).every((t) => content.includes(t));
  }
  return false;
}

// ============================================================================
// 单任务 Runner
// ============================================================================

export async function runRealTask(
  task: Task,
  config?: { model?: string; apiUrl?: string; workspaceDir?: string }
): Promise<TaskResult> {
  // 确保输出目录存在
  try { mkdirSync('/tmp/sharon_test', { recursive: true }); } catch {}

  const engine = new WorkflowEngine({
    apiUrl: config?.apiUrl || 'http://localhost:11434',
    defaultModel: config?.model || 'qwen2.5:7b',
    workspaceDir: config?.workspaceDir || './workspace',
    maxToolRounds: 10,
    contextWindowSize: 4096,
    compactionEnabled: true,
    enableStateSnapshot: true,
  });

  // 事件订阅
  let steps = 0;
  let llmCalls = 0;
  let verifierRuns = 0;
  let rollbacks = 0;
  const toolCalls: TaskResult['toolCalls'] = [];
  let streamToolResult: any = null;

  const unsubscribe = engine.onEvent((event: AgentEvent) => {
    switch (event.type) {
      case 'plan_update':
        steps = ((event.data as any)?.anchorCount) || steps;
        break;
      case 'efsm_progress':
        steps = ((event.data as any)?.currentIndex) || steps;
        break;
      case 'tool_call': {
        const t = event.data as any;
        toolCalls.push({
          name: t?.name || t?.tool || 'unknown',
          args: t?.arguments || t?.args || {},
          success: false,
          latencyMs: 0,
        });
        break;
      }
      case 'tool_result': {
        const t = event.data as any;
        const last = toolCalls[toolCalls.length - 1];
        if (last && (t?.name === last.name || true)) {
          last.success = t?.success !== false && !t?.error;
          last.error = t?.error;
        }
        streamToolResult = t;
        break;
      }
      case 'verifier_decision':
        verifierRuns++;
        break;
      case 'state_stack_update':
        if ((event.data as any)?.operation === 'pop') rollbacks++;
        break;
      case 'error':
        // 不计入指标，记录到 error 字段
        break;
    }
  });

  // 启动
  const startTime = Date.now();
  let output = '';
  let timedOut = false;
  let error: string | undefined;

  try {
    await engine.initialize();

    // 第一轮
    const question = task.question;
    const result1 = await Promise.race([
      engine.sendMessage(question),
      new Promise<string>((_, rej) =>
        setTimeout(() => rej(new Error('TIMEOUT')), task.timeout_ms)
      ),
    ]);
    output = result1;

    // 第二轮（multiturn）
    if (task.followup) {
      const result2 = await Promise.race([
        engine.sendMessage(task.followup),
        new Promise<string>((_, rej) =>
          setTimeout(() => rej(new Error('TIMEOUT')), task.timeout_ms)
        ),
      ]);
      output = result1 + '\n\n---FOLLOWUP---\n\n' + result2;
    }
  } catch (e: any) {
    if (e.message === 'TIMEOUT') {
      timedOut = true;
      error = 'timeout';
    } else {
      error = String(e?.message || e);
    }
  } finally {
    unsubscribe();
  }

  const endTime = Date.now();
  const latencyMs = endTime - startTime;

  // 检查通过
  const checkResult = checkOutput(task, output);

  // 对 failure 类任务：通过 = 报告了失败（与 expect_failure 互补）
  let passed: boolean;
  if (task.expect_failure) {
    // 期望失败：如果 check 通过（即模型报告了"失败"等关键词），算通过
    passed = checkResult;
  } else {
    // 期望成功：check 通过即通过
    passed = checkResult;
  }

  // 特殊处理：failure 任务如果模型没识别出失败，passed = false
  // success 字段：实际检查结果（按 check_type 直接判断）
  const success = checkResult;

  return {
    taskId: task.id,
    category: task.category,
    difficulty: task.difficulty,
    success,
    passed,
    output,
    steps,
    llmCalls,
    verifierRuns,
    rollbacks,
    toolCalls,
    startTime,
    endTime,
    latencyMs,
    timedOut,
    error,
    expectFailure: !!task.expect_failure,
  };
}
