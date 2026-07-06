/**
 * 步骤：解析并执行工具调用
 * 处理结构化的工具调用、文本格式的函数调用和 Skill 调用
 * 将执行结果加入会话
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type { ToolModule, SkillModule, SessionModule } from '../../src/core/module-registry.js';
import { createToolResultMessage } from '../../src/core/session-manager.js';
import { createDataEntity } from '../../src/core/anchor/anchor-context.js';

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

  const toolManager = toolModule.getManager();
  const sessionManager = session.getManager();

  // 工具执行选项，包含中断信号
  const execOptions = {
    abortSignal: ctx.abortSignal,
    timeout: (ctx.metadata.toolTimeout as number) || 30000,
    maxRetries: (ctx.metadata.toolMaxRetries as number) || 0,
  };

  // === 1. 处理结构化工具调用（来自 API 的 tool_calls） ===
  const structuredCalls = ctx.metadata.toolCalls as Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }> | undefined;

  const onToolCallStart = ctx.metadata.onToolCallStart as ((name: string, args: Record<string, unknown>) => void) | undefined;
  const onToolResult = ctx.metadata.onToolResult as ((name: string, result: unknown) => void) | undefined;

  if (structuredCalls && structuredCalls.length > 0) {
    for (const tc of structuredCalls) {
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
    delete ctx.metadata.toolCalls;
  }

  // === 2. 处理文本格式的函数调用 ===
  const assistantContent = ctx.metadata.assistantContent as string || '';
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
    const workspaceDir = ctx.metadata.workspaceDir as string || '';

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

  // 如果有工具被调用过，需要 loop 回 build-prompt 重新构建
  if (ctx.hasToolCalls) {
    return { action: 'loop', targetStep: 'build-prompt' };
  }

  return { action: 'continue' };
}
