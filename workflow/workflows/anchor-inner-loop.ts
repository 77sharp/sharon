/**
 * 单锚点内部对话循环工作流
 *
 * 作为锚点有限状态机中单个锚点的执行体：
 * 1. receiveInput — 将用户输入抽象为 user_input 数据实体
 * 2. buildPrompt  — 从 anchorContext 的输入实体构建小上下文 prompt
 * 3. checkCompact — 估算 token 使用量，必要时自动压缩
 * 4. callApi      — 调用 AI API，将最终产物保存为 draft_output 实体
 * 5. executeTools — 如果有工具调用，执行并生成 tool_result 中间实体
 * 6. emitResponse — 从 anchorContext 的输出实体得到最终响应
 *
 * 兼容模式：当上下文未提供 anchorContext 时，回退到原有基于 SessionManager 的行为。
 */
import type { Workflow } from '../types.js';
import { receiveInput } from '../steps/receive-input.js';
import { buildPrompt } from '../steps/build-prompt.js';
import { checkCompact } from '../steps/check-compact.js';
import { callApi } from '../steps/call-api.js';
import { executeTools } from '../steps/execute-tools.js';
import { emitResponse } from '../steps/emit-response.js';

/**
 * 单锚点内部对话循环工作流
 *
 * 步骤顺序：
 * 1. receive-input — 将用户消息添加到会话并生成 user_input 实体
 * 2. build-prompt  — 组装系统提示词，从锚点输入实体构建 API 消息列表
 * 3. check-compact — 估算 token 使用量，超过阈值时自动压缩
 * 4. call-api      — 调用 AI API（非流式 / 流式）
 * 5. execute-tools — 如果有工具调用，执行并生成 tool_result 实体
 * 6. emit-response — 从锚点输出实体得到最终响应
 */
export const anchorInnerLoop: Workflow = {
  name: 'anchor-inner-loop',
  description: '单锚点内部对话循环：接收输入 → 构建提示词 → 调用 API → 执行工具 → 输出响应',

  steps: [
    {
      name: 'receive-input',
      description: '将用户消息添加到会话管理器并生成 user_input 数据实体',
      execute: receiveInput,
    },
    {
      name: 'build-prompt',
      description: '从锚点输入实体组装系统提示词，构建 API 消息列表',
      execute: buildPrompt,
    },
    {
      name: 'check-compact',
      description: '估算 token 使用量，超过阈值时自动执行压缩',
      execute: checkCompact,
    },
    {
      name: 'call-api',
      description: '调用 AI API 获取响应（支持结构化工具调用和文本回复）',
      execute: callApi,
    },
    {
      name: 'execute-tools',
      description: '解析并执行工具/Skill 调用，有调用时 loop 回 build-prompt',
      execute: executeTools,
    },
    {
      name: 'emit-response',
      description: '从锚点输出实体得到最终响应文本并结束工作流',
      execute: emitResponse,
    },
  ],

  metadata: {
    version: '1.1.0',
    type: 'anchor-inner-loop',
  },
};

export default anchorInnerLoop;
