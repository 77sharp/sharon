/**
 * 默认对话循环工作流
 * 模拟原有 Agent.sendMessage 的执行流程：
 * 1. receiveInput - 接收用户输入
 * 2. buildPrompt - 构建系统提示词
 * 3. checkCompact - 检查并压缩上下文
 * 4. callApi - 调用 AI API
 * 5. 如果有工具调用 → executeTools → loop 回 buildPrompt
 * 6. emitResponse - 输出最终响应
 *
 * 这是标准的 ChatGPT 风格对话循环，适用于大多数场景。
 * 后续实验（范式选择、剧情模式等）只需创建新的 workflow 文件即可。
 */
import type { Workflow } from '../types.js';
import { receiveInput } from '../steps/receive-input.js';
import { buildPrompt } from '../steps/build-prompt.js';
import { checkCompact } from '../steps/check-compact.js';
import { callApi } from '../steps/call-api.js';
import { executeTools } from '../steps/execute-tools.js';
import { emitResponse } from '../steps/emit-response.js';

/**
 * 默认对话循环工作流
 *
 * 步骤顺序：
 * 1. receiveInput — 将用户消息加入会话
 * 2. buildPrompt  — 组装系统提示词 + 会话历史 → API 消息列表
 * 3. checkCompact — 检查 token 使用量，必要时自动压缩
 * 4. callApi      — 调用 AI API（非流式）
 * 5. executeTools — 如果有工具调用，执行并 loop 回 buildPrompt
 * 6. emitResponse — 输出 finalResponse，break
 */
export const chatLoopWorkflow: Workflow = {
  name: 'chat-loop',
  description: '标准对话循环：接收输入 → 构建提示词 → 调用 API → 执行工具 → 输出响应',

  steps: [
    {
      name: 'receive-input',
      description: '将用户消息添加到会话管理器',
      execute: receiveInput,
    },
    {
      name: 'build-prompt',
      description: '组装系统提示词，注入记忆/任务/技能上下文，构建 API 消息列表',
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
      description: '输出最终响应文本并结束工作流',
      execute: emitResponse,
    },
  ],

  metadata: {
    version: '1.0.0',
    type: 'chat-loop',
  },
};

export default chatLoopWorkflow;
