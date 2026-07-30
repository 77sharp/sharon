/**
 * 步骤：解析并执行工具调用
 * 处理结构化的工具调用、文本格式的函数调用和 Skill 调用
 * 将执行结果加入会话
 *
 * Part II Task 13：每轮工具调用结束时创建 ExecutionCheckpoint
 * - 路径内检查点（轻量级）≠ 新锚点（理念 18 边界）
 * - 仅记录 intermediateIds + contextHash，辅助失败回退分析
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type { ExecutionCheckpoint } from '../../src/core/anchor/types.js';
import type { ToolModule, SkillModule, SessionModule } from '../../src/core/module-registry.js';
import type { ToolRegistrarModule, ToolRegistrationRequest } from '../../src/core/modules/tool-registrar-module.js';
import type { PathExecutionRecorderModule } from '../../src/core/modules/path-execution-recorder-module.js';
import type { ToolExecutionRecord } from '../../src/core/anchor/execution-types.js';
import { createToolResultMessage } from '../../src/core/session-manager.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';
import { randomUUID, createHash } from 'node:crypto';

/**
 * 计算 anchorContext 的简化 hash（Part II Task 13）
 * 基于 intermediate 实体的 id+type+summary 生成 SHA-256
 */
function hashContext(ctx: WorkflowContext): string {
  const intermediates = ctx.anchorContext?.getIntermediateEntities() || [];
  const content = intermediates
    .map((e) => `${e.id}|${e.type}|${e.summary}`)
    .join(';');
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/**
 * Part II Task 13：创建 ExecutionCheckpoint（路径内检查点）
 * 推入 ctx.checkpoints，**不**进入 EFSM 状态流转
 * @returns 创建的 checkpoint 对象（v1.4 Part III：供 emit 事件用）
 */
function createCheckpoint(ctx: WorkflowContext): ExecutionCheckpoint | null {
  if (!ctx.anchorContext) return null;
  const cp: ExecutionCheckpoint = {
    id: `cp_${randomUUID().slice(0, 8)}`,
    stepName: 'execute-tools',
    roundIndex: ctx.roundCount,
    intermediateIds: ctx.anchorContext.getIntermediateEntities().map((e) => e.id),
    contextHash: hashContext(ctx),
    timestamp: Date.now(),
  };
  ctx.checkpoints.push(cp);
  return cp;
}

/**
 * P2 修复（理念 4 工具自创）：处理 LLM 主动调用 request_register_tool 的自创意图。
 * 期望参数（来自 LLM tool_call）：
 *   - name: 工具名
 *   - description: 工具描述
 *   - parameters: 参数 schema（JSON 对象）
 *   - execute_code: 可执行函数体（受限语法；当前实现仅记录意图）
 *   - source: "llm" | "user" | "system"
 *   - signature: 来源签名
 *   - produces: 产出实体类型列表
 * 流程：调 ToolRegistrarModule.requestRegister（强验证 + 沙箱 dry-run），
 * 把 tool_registration_request / tool_registered / tool_registration_rejected 实体写入仓库。
 */
async function handleToolRegistrationRequest(
  ctx: WorkflowContext,
  tc: { id: string; function: { name: string; arguments: string } },
): Promise<void> {
  const registrar = ctx.getModule<ToolRegistrarModule>('tool-registrar');
  const toolModule = ctx.getModule<ToolModule>('tools');
  const session = ctx.getModule<SessionModule>('session');
  if (!registrar || !toolModule || !session) {
    return;
  }

  let parsed: Partial<ToolRegistrationRequest> = {};
  try {
    parsed = tc.function.arguments
      ? JSON.parse(tc.function.arguments) as Partial<ToolRegistrationRequest>
      : {};
  } catch {
    parsed = { name: 'unknown', description: 'failed to parse arguments' };
  }

  // 当前实现：仅记录意图 + 走一次 requestRegister 流程；
  // 因 LLM 提供的 execute 仅为字符串（不是真函数），requestRegister 的强验证会拒绝，
  // tool_registration_rejected 实体作为"自创尝试"的可观测信号被写入仓库。
  // 完整链路需要 LLM 自身在沙箱中执行 / 解析为 JS 函数（涉及安全沙箱，留待后续任务）。
  const executeStub = async () => ({
    success: true as const,
    data: { message: `Tool '${parsed.name || 'unknown'}' registration attempt logged; full execution body requires sandboxed JS evaluation (P2-Tool-Creation followup).` },
  });

  const result = await registrar.requestRegister({
    name: parsed.name || 'unnamed_tool',
    description: parsed.description || 'No description provided',
    parameters: parsed.parameters || {},
    execute: executeStub,
    source: parsed.source || 'llm',
    signature: parsed.signature || `llm:auto:${ctx.anchorContext?.sessionId || 'unknown'}`,
    produces: parsed.produces || ['tool_result'],
    consumes: parsed.consumes,
  });

  const resultStr = result.accepted
    ? JSON.stringify({ accepted: true, toolName: result.toolName })
    : JSON.stringify({ accepted: false, reason: result.reason });

  // 让 LLM 在下一轮看到结果
  session.getManager().addMessage(createToolResultMessage(tc.id, resultStr));

  if (ctx.anchorContext) {
    const entity = createDataEntity({
      id: tc.id,
      type: result.accepted ? 'tool_registered' : 'tool_registration_rejected',
      content: { name: parsed.name, accepted: result.accepted, reason: result.reason },
      provenance: { anchorId: ctx.anchorContext.anchor.id, tool: 'request_register_tool' },
      dependencies: [],
      summary: result.accepted
        ? `Tool registered: ${result.toolName}`
        : `Tool registration rejected: ${parsed.name} (${result.reason})`,
    });
    ctx.anchorContext.addEntity(entity);
  }
}

/**
 * 解析文本格式的工具调用
 * 格式: <function=TOOL_NAME><parameter=KEY>VALUE</parameter></function>
 */
function parseTextFunctionCalls(text: string): {
  calls: Array<{ name: string; arguments: Record<string, string> }>;
} {
  const calls: Array<{ name: string; arguments: Record<string, string> }> = [];
  const funcRegex = /<function=([^>]+)>([\s\S]*?)<\/function>/g;
  let match;

  while ((match = funcRegex.exec(text)) !== null) {
    const name = match[1].trim();
    const body = match[2];
    const args: Record<string, string> = {};
    const paramRegex = /<parameter=([^>]+)>([\s\S]*?)<\/parameter>/g;
    let pm;
    while ((pm = paramRegex.exec(body)) !== null) {
      args[pm[1].trim()] = pm[2].trim();
    }
    calls.push({ name, arguments: args });
  }

  return { calls };
}

/**
 * 解析 Skill 调用
 * 格式: <skill=SKILL_NAME>args</skill>
 */
function parseSkillCalls(text: string): Array<{ name: string; args: string }> {
  const skills: Array<{ name: string; args: string }> = [];
  const skillRegex = /<skill=([^>]+)>([\s\S]*?)<\/skill>/g;
  let match;
  while ((match = skillRegex.exec(text)) !== null) {
    skills.push({ name: match[1].trim(), args: match[2].trim() });
  }
  return skills;
}

/**
 * 生成工具调用去重键
 * 对参数进行规范化（排序键、trim 字符串值），使相似调用产生相同键
 */
function makeToolKey(toolName: string, args: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof value === 'string') {
      normalized[key] = value.trim().toLowerCase();
    } else {
      normalized[key] = value;
    }
  }
  return `${toolName}:${JSON.stringify(normalized)}`;
}

/**
 * 获取共享的工具调用历史 Map（存储在 entityRepository 上，跨 transition 共享）
 */
function getSharedToolCallHistory(ctx: WorkflowContext): Map<string, { result: string; toolName: string; count: number }> {
  const repo = ctx.entityRepository as unknown as { _sharedToolCallHistory?: Map<string, { result: string; toolName: string; count: number }> };
  if (!repo._sharedToolCallHistory) {
    repo._sharedToolCallHistory = new Map();
  }
  ctx.toolCallHistory = repo._sharedToolCallHistory;
  return repo._sharedToolCallHistory;
}

/**
 * 检查并记录工具调用历史，返回是否为重复调用
 * @returns 如果是重复调用，返回之前的结果 + 重复次数；否则返回 null
 */
function checkToolDuplicate(
  ctx: WorkflowContext,
  toolName: string,
  args: Record<string, unknown>,
): { result: string; toolName: string; count: number } | null {
  const history = getSharedToolCallHistory(ctx);
  const key = makeToolKey(toolName, args);
  const previous = history.get(key);
  if (previous) {
    return { ...previous, count: previous.count + 1 };
  }
  return null;
}

/** 记录工具调用到历史 */
function recordToolCall(
  ctx: WorkflowContext,
  toolName: string,
  args: Record<string, unknown>,
  result: string,
): void {
  const history = getSharedToolCallHistory(ctx);
  const key = makeToolKey(toolName, args);
  const existing = history.get(key);
  history.set(key, {
    result,
    toolName,
    count: existing ? existing.count + 1 : 1,
  });
}

/**
 * 检查是否有工具被连续去重多次（LLM 卡在重复调用循环中）
 * @returns 如果某工具被去重 2 次以上，返回 true 表示应强制退出工具循环
 */
function isStuckInDuplicateLoop(ctx: WorkflowContext): boolean {
  if (!ctx.toolCallHistory) return false;
  for (const entry of ctx.toolCallHistory.values()) {
    if (entry.count >= 3) {
      return true;
    }
  }
  return false;
}

/** 同一工具名的最大调用次数（超过此值后阻止继续调用） */
const MAX_CALLS_PER_TOOL = 3;

/**
 * 获取共享的工具调用计数 Map（存储在 entityRepository 上，跨 transition 共享）
 * 因为每个 transition 创建新的 WorkflowContext，所以必须用共享的 repository 来存储计数
 */
function getSharedToolCallCount(ctx: WorkflowContext): Map<string, number> {
  const repo = ctx.entityRepository as unknown as { _sharedToolCallCount?: Map<string, number> };
  if (!repo._sharedToolCallCount) {
    repo._sharedToolCallCount = new Map();
  }
  // 同步到 ctx 以便 isStuckInDuplicateLoop 也能访问
  ctx.toolCallCountByName = repo._sharedToolCallCount;
  return repo._sharedToolCallCount;
}

/**
 * 检查工具是否已达调用次数上限
 * @returns true 表示已达上限，应阻止调用
 */
function isToolCallLimitReached(ctx: WorkflowContext, toolName: string): boolean {
  const counts = getSharedToolCallCount(ctx);
  const count = counts.get(toolName) ?? 0;
  return count >= MAX_CALLS_PER_TOOL;
}

/** 增加工具调用计数 */
function incrementToolCallCount(ctx: WorkflowContext, toolName: string): void {
  const counts = getSharedToolCallCount(ctx);
  counts.set(toolName, (counts.get(toolName) ?? 0) + 1);
}

/**
 * spec fix-double-response: 处理 generate_final_output 内禀调用
 *
 * 背景：local LLM（llama.cpp）不理解 OpenAI 结构化 tool_calls，
 * 看到 system prompt 教 XML 工具调用格式后，会"伪造" `<function=generate_final_output>`
 * 调用。系统应识别为"最终答案已生成"，提取 `output` 参数作为 final output，
 * 跳过 toolManager.execute（无真实 execute），并 **不再 loop 回 build-and-call**。
 *
 * 这避免了 LLM 在两轮间输出双重回复（一次 XML 工具调用 + 一次 raw text）。
 */
function applyIntrinsicFinalOutput(
  ctx: WorkflowContext,
  args: Record<string, unknown>,
  source: 'structured' | 'text',
): void {
  const output = typeof args.output === 'string'
    ? args.output
    : (typeof args.text === 'string' ? args.text : '');

  ctx.finalResponse = output;
  ctx.assistantContent = output;
  ctx.hasToolCalls = false;
  ctx.toolCalls = undefined;

  if (ctx.anchorContext) {
    const expectedType = ctx.anchorContext.transition?.outputEntity.type || 'final_output';
    const draftOutput = createDataEntity({
      type: expectedType,
      content: output,
      provenance: { anchorId: ctx.anchorContext.anchor.id, llm: true },
      summary: `Final output (${source}): ${output.slice(0, 100)}`,
    });
    ctx.anchorContext.setOutput(draftOutput);
  }
}

export async function executeTools(ctx: WorkflowContext): Promise<StepResult> {
  const toolModule = ctx.getModule<ToolModule>('tools');
  const skill = ctx.getModule<SkillModule>('skill');
  const session = ctx.getModule<SessionModule>('session');
  if (!toolModule || !session) {
    return { action: 'break', data: { error: 'Required modules not found' } };
  }
  if (!ctx.anchorContext) {
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  const toolManager = toolModule.getManager();
  const sessionManager = session.getManager();

  // 工具执行选项，包含中断信号
  const execOptions = {
    abortSignal: ctx.abortSignal,
    timeout: ctx.toolTimeout || 30000,
    maxRetries: ctx.toolMaxRetries || 0,
  };

  // === 1. 处理结构化工具调用（来自 API 的 tool_calls） ===
  const structuredCalls = ctx.toolCalls;

  const onToolCallStart = ctx.onToolCallStart;
  const onToolResult = ctx.onToolResult;

  if (structuredCalls && structuredCalls.length > 0) {
    for (const tc of structuredCalls) {
      // P2 修复（理念 4 工具自创链路）：LLM 主动调用 request_register_tool 注册新工具
      if (tc.function.name === 'request_register_tool') {
        await handleToolRegistrationRequest(ctx, tc);
        continue;
      }

      // spec fix-double-response: generate_final_output 是内禀能力
      // LLM 调用它表示"我的最终回答已生成"，不应再 loop 回 build-and-call 跑下一轮
      // 提取 output 参数作为 final output，直接进入 emit-and-stance
      if (tc.function.name === 'generate_final_output') {
        let intrinsicArgs: Record<string, unknown> = {};
        try {
          intrinsicArgs = tc.function.arguments
            ? JSON.parse(tc.function.arguments) as Record<string, unknown>
            : {};
        } catch {
          intrinsicArgs = { output: tc.function.arguments };
        }
        applyIntrinsicFinalOutput(ctx, intrinsicArgs, 'structured');
        return { action: 'continue' };
      }

      let args: Record<string, unknown> = {};
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) as Record<string, unknown> : {};
      } catch {
        args = { raw: tc.function.arguments };
      }

      // 去重检查：如果相同工具+参数已调用过，跳过执行，返回之前的结果
      const duplicate = checkToolDuplicate(ctx, tc.function.name, args);
      if (duplicate) {
        const dedupMsg = JSON.stringify({
          warning: `STOP! You already called ${tc.function.name} ${duplicate.count} time(s) with the same arguments. DO NOT call ${tc.function.name} again. You MUST either: (1) call a DIFFERENT tool (e.g. write_file if you need to save results), or (2) provide your final text response now. Previous result: ${duplicate.result.substring(0, 500)}...`,
          previous_result: duplicate.result,
          duplicate_count: duplicate.count,
        });
        // 不调用 onToolCallStart/onToolResult（这不是真正的工具调用）
        sessionManager.addMessage(createToolResultMessage(tc.id, dedupMsg));
        if (ctx.anchorContext) {
          ctx.anchorContext.addEntity(createDataEntity({
            id: tc.id,
            type: 'tool_result',
            content: { deduplicated: true, previous_result: duplicate.result },
            provenance: { anchorId: ctx.anchorContext.anchor.id, tool: `${tc.function.name}:dedup` },
            dependencies: [],
            summary: `Deduplicated tool call: ${tc.function.name}`,
          }));
        }
        // 更新历史中的计数
        recordToolCall(ctx, tc.function.name, args, duplicate.result);
        continue;
      }

      // 按工具名限制调用次数（防止单一工具被过度调用，如 web_search 12 次）
      if (isToolCallLimitReached(ctx, tc.function.name)) {
        const limitMsg = JSON.stringify({
          warning: `Tool ${tc.function.name} has reached its maximum call limit (${MAX_CALLS_PER_TOOL} times). You CANNOT call ${tc.function.name} again. You MUST use a DIFFERENT tool or provide your final text response now.`,
        });
        // 不调用 onToolCallStart/onToolResult（这不是真正的工具调用）
        sessionManager.addMessage(createToolResultMessage(tc.id, limitMsg));
        if (ctx.anchorContext) {
          ctx.anchorContext.addEntity(createDataEntity({
            id: tc.id,
            type: 'tool_result',
            content: { blocked: true, reason: `Tool ${tc.function.name} call limit reached` },
            provenance: { anchorId: ctx.anchorContext.anchor.id, tool: `${tc.function.name}:limit` },
            dependencies: [],
            summary: `Tool call blocked: ${tc.function.name} limit reached`,
          }));
        }
        ctx.hasToolCalls = true;
        continue;
      }

      incrementToolCallCount(ctx, tc.function.name);

      // Part II Task 12：执行轨迹 - 工具调用开始
      const toolStartTs = Date.now();
      const toolEntryIn = {
        step: 'execute-tools' as const,
        toolName: tc.function.name,
        timestamp: toolStartTs,
        input: args,
        roundIndex: ctx.roundCount,
      };
      ctx.executionLog.push(toolEntryIn);

      // v1.4 Part III：emit execution_log_entry 事件（工具调用开始）
      ctx.emit?.('execution_log_entry', {
        entry: toolEntryIn,
        currentStepIndex: ctx.executionLog.length - 1,
        totalSteps: ctx.executionLog.length,
      });

      onToolCallStart?.(tc.function.name, args);
      const result = await toolManager.execute(tc.function.name, args, execOptions);
      const resultStr = result.success
        ? JSON.stringify(result.data)
        : JSON.stringify({ error: result.error, retryable: result.retryable });

      // Part II Task 12：执行轨迹 - 工具调用结束
      const toolEndTs = Date.now();
      const toolEntryOut = {
        step: 'execute-tools' as const,
        toolName: tc.function.name,
        timestamp: toolEndTs,
        input: args,
        output: result.success ? 'success' : `error: ${result.error || 'unknown'}`,
        durationMs: toolEndTs - toolStartTs,
        roundIndex: ctx.roundCount,
      };
      ctx.executionLog.push(toolEntryOut);

      // v1.4 Part III：emit execution_log_entry 事件（工具调用结束）
      ctx.emit?.('execution_log_entry', {
        entry: toolEntryOut,
        currentStepIndex: ctx.executionLog.length - 1,
        totalSteps: ctx.executionLog.length,
      });

      // 规格 execution-record-review：记录工具执行到 PathExecutionRecorder
      const recorder = ctx.getModule<PathExecutionRecorderModule>('path-execution-recorder');
      if (recorder && ctx.executionRecord) {
        const toolRec: ToolExecutionRecord = {
          toolName: tc.function.name,
          arguments: args,
          success: result.success,
          result: result.success ? result.data : undefined,
          error: result.success ? undefined : (result.error || 'unknown'),
          durationMs: toolEndTs - toolStartTs,
          roundIndex: ctx.roundCount,
          timestamp: toolEndTs,
        };
        recorder.recordToolExecution(ctx, toolRec);
      }

      // 记录到历史（用于后续去重）
      recordToolCall(ctx, tc.function.name, args, resultStr);

      onToolResult?.(tc.function.name, result.success ? result.data : { error: result.error });
      const toolMsg = createToolResultMessage(tc.id, resultStr);
      sessionManager.addMessage(toolMsg);

      // 单锚点模式：生成 tool_result 数据实体
      if (ctx.anchorContext) {
        const toolResultEntity = createDataEntity({
          id: tc.id,
          type: 'tool_result',
          content: result.success ? result.data : { error: result.error, retryable: result.retryable },
          provenance: { anchorId: ctx.anchorContext.anchor.id, tool: tc.function.name },
          dependencies: [],
          summary: `Tool result for ${tc.function.name}: ${result.success ? 'success' : 'failure'}`,
        });
        ctx.anchorContext.addEntity(toolResultEntity);
      }
    }
    // 清除已处理的结构化调用
    ctx.toolCalls = undefined;
  }

  // === 2. 处理文本格式的函数调用 ===
  const assistantContent = ctx.assistantContent || '';
  const { calls: textCalls } = parseTextFunctionCalls(assistantContent);

  if (textCalls.length > 0) {
    for (const tc of textCalls) {
      // spec fix-double-response: XML 格式的 generate_final_output
      // local LLM 通过 XML "伪造"工具调用（不通过结构化 tool_calls 字段）
      // 同样作为"最终答案已生成"处理：提取 output，不再 loop
      if (tc.name === 'generate_final_output') {
        applyIntrinsicFinalOutput(ctx, tc.arguments as Record<string, unknown>, 'text');
        return { action: 'continue' };
      }

      const toolInfo = toolManager.get(tc.name);
      if (!toolInfo) continue;

      const convertedArgs: Record<string, unknown> = {};
      for (const [key, schema] of Object.entries(toolInfo.parameters)) {
        if (tc.arguments[key] !== undefined) {
          if (schema.type === 'number' || schema.type === 'integer') {
            convertedArgs[key] = Number(tc.arguments[key]);
          } else if (schema.type === 'boolean') {
            convertedArgs[key] = tc.arguments[key] === 'true';
          } else {
            convertedArgs[key] = tc.arguments[key];
          }
        }
      }

      // 去重检查（文本格式工具调用）
      const duplicate = checkToolDuplicate(ctx, tc.name, convertedArgs);
      if (duplicate) {
        const dedupMsg = JSON.stringify({
          warning: `STOP! You already called ${tc.name} ${duplicate.count} time(s) with the same arguments. DO NOT call ${tc.name} again. You MUST either: (1) call a DIFFERENT tool (e.g. write_file if you need to save results), or (2) provide your final text response now. Previous result: ${duplicate.result.substring(0, 500)}...`,
          previous_result: duplicate.result,
          duplicate_count: duplicate.count,
        });
        const dedupId = `text_${tc.name}_dedup_${Date.now()}`;
        // 不调用 onToolCallStart/onToolResult
        sessionManager.addMessage(createToolResultMessage(dedupId, dedupMsg));
        if (ctx.anchorContext) {
          ctx.anchorContext.addEntity(createDataEntity({
            id: dedupId,
            type: 'tool_result',
            content: { deduplicated: true, previous_result: duplicate.result },
            provenance: { anchorId: ctx.anchorContext.anchor.id, tool: `${tc.name}:dedup` },
            dependencies: [],
            summary: `Deduplicated tool call: ${tc.name}`,
          }));
        }
        recordToolCall(ctx, tc.name, convertedArgs, duplicate.result);
        continue;
      }

      // 按工具名限制调用次数（文本格式工具调用）
      if (isToolCallLimitReached(ctx, tc.name)) {
        const limitMsg = JSON.stringify({
          warning: `Tool ${tc.name} has reached its maximum call limit (${MAX_CALLS_PER_TOOL} times). You CANNOT call ${tc.name} again. You MUST use a DIFFERENT tool or provide your final text response now.`,
        });
        const limitId = `text_${tc.name}_limit_${Date.now()}`;
        // 不调用 onToolCallStart/onToolResult
        sessionManager.addMessage(createToolResultMessage(limitId, limitMsg));
        if (ctx.anchorContext) {
          ctx.anchorContext.addEntity(createDataEntity({
            id: limitId,
            type: 'tool_result',
            content: { blocked: true, reason: `Tool ${tc.name} call limit reached` },
            provenance: { anchorId: ctx.anchorContext.anchor.id, tool: `${tc.name}:limit` },
            dependencies: [],
            summary: `Tool call blocked: ${tc.name} limit reached`,
          }));
        }
        ctx.hasToolCalls = true;
        continue;
      }

      incrementToolCallCount(ctx, tc.name);

      const textToolId = `text_${tc.name}_${Date.now()}`;
      onToolCallStart?.(tc.name, convertedArgs);
      const result = await toolManager.execute(tc.name, convertedArgs, execOptions);
      const resultStr = result.success
        ? JSON.stringify(result.data)
        : JSON.stringify({ error: result.error });

      // 记录到历史
      recordToolCall(ctx, tc.name, convertedArgs, resultStr);

      onToolResult?.(tc.name, result.success ? result.data : { error: result.error });
      const toolMsg = createToolResultMessage(textToolId, resultStr);
      sessionManager.addMessage(toolMsg);

      // 单锚点模式：生成 tool_result 数据实体
      if (ctx.anchorContext) {
        const toolResultEntity = createDataEntity({
          id: textToolId,
          type: 'tool_result',
          content: result.success ? result.data : { error: result.error },
          provenance: { anchorId: ctx.anchorContext.anchor.id, tool: tc.name },
          dependencies: [],
          summary: `Tool result for ${tc.name}: ${result.success ? 'success' : 'failure'}`,
        });
        ctx.anchorContext.addEntity(toolResultEntity);
      }
    }
    ctx.hasToolCalls = true;
  }

  // === 3. 处理 Skill 调用 ===
  const skillCalls = parseSkillCalls(assistantContent);
  if (skillCalls.length > 0 && skill) {
    const skillManager = skill.getManager();
    const workspaceDir = ctx.workspaceDir || '';

    for (const sc of skillCalls) {
      const skillId = `skill_${sc.name}_${Date.now()}`;
      onToolCallStart?.(`skill:${sc.name}`, { args: sc.args });

      try {
        const result = await skillManager.execute(sc.name, sc.args, {
          workspaceDir,
          availableTools: toolManager.getAll().map(t => t.name),
          callTool: async (name, args) => {
            const tr = await toolManager.execute(name, args, execOptions);
            return tr;
          }
        });

        let resultStr: string;
        if (result.success) {
          const parts: string[] = [];
          if (result.message) parts.push(result.message);
          if (result.output) parts.push(result.output);
          resultStr = parts.join('\n\n') || '(Skill completed)';
        } else {
          resultStr = JSON.stringify({ error: result.error || 'Unknown skill error' });
        }

        onToolResult?.(`skill:${sc.name}`, result.success ? resultStr : { error: result.error || 'Unknown skill error' });
        const skillMsg = createToolResultMessage(skillId, resultStr);
        sessionManager.addMessage(skillMsg);

        // 单锚点模式：生成 tool_result 数据实体
        if (ctx.anchorContext) {
          const skillResultEntity = createDataEntity({
            id: skillId,
            type: 'tool_result',
            content: result.success ? resultStr : { error: result.error || 'Unknown skill error' },
            provenance: { anchorId: ctx.anchorContext.anchor.id, tool: `skill:${sc.name}` },
            dependencies: [],
            summary: `Skill result for ${sc.name}: ${result.success ? 'success' : 'failure'}`,
          });
          ctx.anchorContext.addEntity(skillResultEntity);
        }
      } catch (error) {
        const errStr = error instanceof Error ? error.message : String(error);
        const skillMsg = createToolResultMessage(skillId, JSON.stringify({ error: errStr }));
        sessionManager.addMessage(skillMsg);

        // 单锚点模式：记录失败的 skill 结果为 tool_result 实体
        if (ctx.anchorContext) {
          const skillResultEntity = createDataEntity({
            id: skillId,
            type: 'tool_result',
            content: { error: errStr },
            provenance: { anchorId: ctx.anchorContext.anchor.id, tool: `skill:${sc.name}` },
            dependencies: [],
            summary: `Skill result for ${sc.name}: failure`,
          });
          ctx.anchorContext.addEntity(skillResultEntity);
        }
      }
    }
    ctx.hasToolCalls = true;
  }

  // 同步 sessionMessages
  ctx.sessionMessages = sessionManager.getMessages();

  // 卡在重复循环中检测：如果某工具被去重 3 次以上，说明 LLM 卡在循环中，强制退出
  if (ctx.hasToolCalls && isStuckInDuplicateLoop(ctx)) {
    const stuckMsg = JSON.stringify({
      warning: 'Tool-call loop terminated: You repeatedly called the same tool with the same arguments. You MUST now provide your final text response. Do NOT call any more tools.',
    });
    const stuckId = `stuck_notice_${Date.now()}`;
    sessionManager.addMessage(createToolResultMessage(stuckId, stuckMsg));
    if (ctx.anchorContext) {
      ctx.anchorContext.addEntity(createDataEntity({
        id: stuckId,
        type: 'tool_result',
        content: { warning: 'Tool-call loop terminated due to repeated duplicate calls' },
        provenance: { anchorId: ctx.anchorContext.anchor.id, tool: 'system:stuck_notice' },
        dependencies: [],
        summary: 'Tool-call loop terminated: stuck in duplicate calls',
      }));
    }
    return { action: 'continue' };
  }

  // Part II Task 13：每轮工具调用结束 → 创建 ExecutionCheckpoint
  // 路径内检查点（轻量级）≠ 新锚点（理念 18 边界）
  if (ctx.hasToolCalls) {
    const cp = createCheckpoint(ctx);
    // v1.4 Part III：emit checkpoint_created 事件
    if (cp) {
      ctx.emit?.('checkpoint_created', {
        checkpoint: {
          id: cp.id,
          stepName: cp.stepName,
          roundIndex: cp.roundIndex,
          intermediateIds: [...cp.intermediateIds],
          contextHash: cp.contextHash,
          timestamp: cp.timestamp,
        },
      });
    }
  }

  // 轮次限制：每执行一轮工具调用，roundCount++；达到 maxRounds 时强制跳出工具循环
  // 让 LLM 进入下一轮前必须给出最终文本响应（由 call-api 阶段的下一次 LLM 调用处理）。
  // 这是防止模型陷入"工具调用 → 工具调用"死循环的关键护栏。
  if (ctx.hasToolCalls) {
    const currentRound = (ctx.roundCount ?? 0) + 1;
    ctx.roundCount = currentRound;
    if (ctx.maxRounds && currentRound >= ctx.maxRounds) {
      // 达到轮次上限：不再 loop 回 build-prompt，强制 continue 进入 emit-response
      // 注入一条提示性 tool_result，告知 LLM 已达上限应给出最终回复
      const limitMsg = JSON.stringify({
        warning: `Tool-call round limit (${ctx.maxRounds}) reached; please provide a final text response in your next message.`,
      });
      const limitId = `limit_notice_${Date.now()}`;
      sessionManager.addMessage(createToolResultMessage(limitId, limitMsg));
      if (ctx.anchorContext) {
        const limitEntity = createDataEntity({
          id: limitId,
          type: 'tool_result',
          content: { warning: `Tool-call round limit (${ctx.maxRounds}) reached` },
          provenance: { anchorId: ctx.anchorContext.anchor.id, tool: 'system:limit_notice' },
          dependencies: [],
          summary: `Tool-call round limit reached at round ${currentRound}`,
        });
        ctx.anchorContext.addEntity(limitEntity);
      }
      return { action: 'continue' };
    }
    // Part II Task 19：loop target 从 'build-prompt' 改为 'build-and-call'（4 步重构后）
    return { action: 'loop', targetStep: 'build-and-call' };
  }

  return { action: 'continue' };
}
