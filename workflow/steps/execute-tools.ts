/**
 * 步骤：解析并执行工具调用
 * 处理结构化的工具调用、文本格式的函数调用和 Skill 调用
 * 将执行结果加入会话
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type { ToolModule, SkillModule, SessionModule } from '../../src/core/module-registry.js';
import type { ToolRegistrarModule, ToolRegistrationRequest } from '../../src/core/modules/tool-registrar-module.js';
import { createToolResultMessage } from '../../src/core/session-manager.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';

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
      let args: Record<string, unknown> = {};
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) as Record<string, unknown> : {};
      } catch {
        args = { raw: tc.function.arguments };
      }
      onToolCallStart?.(tc.function.name, args);
      const result = await toolManager.execute(tc.function.name, args, execOptions);
      const resultStr = result.success
        ? JSON.stringify(result.data)
        : JSON.stringify({ error: result.error, retryable: result.retryable });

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

      const textToolId = `text_${tc.name}_${Date.now()}`;
      onToolCallStart?.(tc.name, convertedArgs);
      const result = await toolManager.execute(tc.name, convertedArgs, execOptions);
      const resultStr = result.success
        ? JSON.stringify(result.data)
        : JSON.stringify({ error: result.error });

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
    return { action: 'loop', targetStep: 'build-prompt' };
  }

  return { action: 'continue' };
}
