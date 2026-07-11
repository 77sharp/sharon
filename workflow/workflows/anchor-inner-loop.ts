/**
 * 单锚点内部对话循环工作流
 *
 * 作为锚点有限状态机中单个锚点的执行体（Part II Task 19：6 步 → 4 步重构）：
 * 1. capture-input    — 捕获用户输入
 * 2. build-and-call   — 构建提示词 + 检查压缩 + 调用 API
 * 3. execute-tools    — 解析并执行工具调用
 * 4. emit-and-stance  — 输出响应 + 立场转换
 *
 * 锚点上下文为唯一执行路径（compat mode 已于 P7 移除）。
 *
 * 第一原则（理念 18）：
 * - 此工作流是执行路径（肌肉），不是锚点（骨架）
 * - 4 个步骤是"路径内检查点"，**不是**新锚点
 * - 失败时回退到上一锚点（不是回退到本步骤）
 */
import type { Workflow } from '../types.js';
import { captureInput } from '../steps/capture-input.js';
import { buildAndCall } from '../steps/build-and-call.js';
import { executeTools } from '../steps/execute-tools.js';
import { emitAndStance } from '../steps/emit-and-stance.js';

/**
 * 单锚点内部对话循环工作流（Part II Task 19：4 步重构）
 *
 * 步骤顺序：
 * 1. capture-input     — 将用户消息添加到会话管理器
 * 2. build-and-call    — 构建上下文（per-anchor 实体选择 + token 预算）→ 检查压缩 → 调用 LLM
 * 3. execute-tools     — 解析并执行工具/Skill 调用，有调用时 loop 回 build-and-call
 * 4. emit-and-stance   — 从锚点输出实体得到最终响应，应用 stance 转换
 */
export const anchorInnerLoop: Workflow = {
  name: 'anchor-inner-loop',
  description: '单锚点内部对话循环（4 步）：捕获输入 → 构建+调用 → 工具执行 → 输出+立场',

  steps: [
    {
      name: 'capture-input',
      description: '将用户消息添加到会话管理器并生成 user_input 数据实体（Part II Task 19）',
      execute: captureInput,
    },
    {
      name: 'build-and-call',
      description: '构建提示词 + 检查压缩 + 调用 AI API（Part II Task 19：合并 build-prompt/check-compact/call-api）',
      execute: buildAndCall,
    },
    {
      name: 'execute-tools',
      description: '解析并执行工具/Skill 调用，有调用时 loop 回 build-and-call',
      execute: executeTools,
    },
    {
      name: 'emit-and-stance',
      description: '从锚点输出实体得到最终响应并应用 stance 转换（Part II Task 19：合并 emit-response + stance）',
      execute: emitAndStance,
    },
  ],

  metadata: {
    version: '1.2.0',
    type: 'anchor-inner-loop',
    refactor: '6-step → 4-step (Part II Task 19)',
  },
};

/**
 * 旧 6 步版本的 anchorInnerLoop（向后兼容）
 *
 * 【重要】保留旧版本供以下场景使用：
 * - 现有测试断言 6 步名
 * - Dashboard 显示 6 步流程的旧数据
 * - 外部脚本依赖 6 步名
 *
 * 通过 createLegacyInnerLoop(workflow) 工厂创建
 */
export function createLegacyInnerLoop(
  receiveInput: (...args: any[]) => any,
  buildPrompt: (...args: any[]) => any,
  checkCompact: (...args: any[]) => any,
  callApi: (...args: any[]) => any,
  executeToolsFn: (...args: any[]) => any,
  emitResponse: (...args: any[]) => any,
): Workflow {
  return {
    name: 'anchor-inner-loop-legacy',
    description: '旧版 6 步 anchorInnerLoop（向后兼容）',
    steps: [
      { name: 'receive-input', execute: receiveInput },
      { name: 'build-prompt', execute: buildPrompt },
      { name: 'check-compact', execute: checkCompact },
      { name: 'call-api', execute: callApi },
      { name: 'execute-tools', execute: executeToolsFn },
      { name: 'emit-response', execute: emitResponse },
    ],
    metadata: { version: '1.1.0', type: 'anchor-inner-loop-legacy' },
  };
}

export default anchorInnerLoop;
