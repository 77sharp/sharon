/**
 * 步骤：构建提示词
 * 组装系统提示词，注入记忆、任务、技能等上下文
 * 将系统提示词与会话历史合并为 API 消息列表
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type {
  PromptModule, ToolModule, MemoryModule,
  PlanningModule, SkillModule, SessionModule
} from '../../src/core/module-registry.js';
import type { Message } from '../../src/types/api.js';
import type { DataEntity } from '../../src/core/anchor/types.js';

/** 将数据实体转换为 API 消息 */
function entityToMessage(entity: DataEntity): Message | undefined {
  const textContent = typeof entity.content === 'string' ? entity.content : JSON.stringify(entity.content);

  switch (entity.type) {
    case 'user_input':
      return { role: 'user', content: textContent };
    case 'draft_output':
      return { role: 'assistant', content: textContent };
    case 'tool_result':
      return { role: 'tool', content: textContent, toolCallId: entity.id };
    case 'intermediate_data': {
      if (entity.content && typeof entity.content === 'object') {
        const record = entity.content as Record<string, unknown>;
        if (record.role === 'assistant') {
          const msg: Message = {
            role: 'assistant',
            content: typeof record.content === 'string' ? record.content : JSON.stringify(record.content),
          };
          if (record.toolCalls) {
            msg.toolCalls = record.toolCalls as Message['toolCalls'];
          }
          return msg;
        }
      }
      return { role: 'assistant', content: textContent };
    }
    default:
      return { role: 'user', content: textContent };
  }
}

export async function buildPrompt(ctx: WorkflowContext): Promise<StepResult> {
  const prompt = ctx.getModule<PromptModule>('prompt');
  if (!prompt) {
    return { action: 'break', data: { error: 'PromptModule not found' } };
  }

  const tools = ctx.getModule<ToolModule>('tools');
  const toolModule = tools?.getManager();
  const allTools = toolModule ? toolModule.getAll() : [];

  // 锚点级工具过滤：只注入当前锚点允许使用的工具
  let selectedTools = allTools;
  if (ctx.anchorContext) {
    const allowed = new Set(ctx.anchorContext.anchor.availableTools);
    selectedTools = allTools.filter((tool) => allowed.has(tool.name));
  }

  // 构建动态系统提示词
  const systemContent = await prompt.buildSystemPrompt({
    basePrompt: ctx.metadata.basePrompt as string | undefined,
    tools: selectedTools,
    model: ctx.metadata.model as string | undefined,
    workspaceDir: ctx.metadata.workspaceDir as string | undefined,
    language: ctx.metadata.language as string | undefined,
  });

  // 构建记忆 section
  const memory = ctx.getModule<MemoryModule>('memory');
  let memorySection = '';
  if (memory && ctx.metadata.memoryEnabled === true) {
    try {
      memorySection = await memory.getManager().buildSystemPromptSection();
    } catch { /* ignore */ }
  }

  // 构建任务 section
  const planning = ctx.getModule<PlanningModule>('planning');
  let taskSection = '';
  if (planning && ctx.metadata.planningEnabled === true) {
    const taskSummary = planning.getManager().getSummary();
    if (taskSummary !== 'No tasks.') {
      taskSection = `\n\n# Current Tasks\n\n${taskSummary}`;
    }
  }

  // 构建技能 section
  const skill = ctx.getModule<SkillModule>('skill');
  let skillSection = '';
  if (skill) {
    skillSection = skill.getManager().buildSkillsPrompt();
  }

  // 组装完整系统提示词
  const parts = [systemContent];
  if (memorySection) parts.push(memorySection);
  if (taskSection) parts.push(taskSection);
  if (skillSection) parts.push(skillSection);
  const fullSystemPrompt = parts.join('\n\n');

  // 构建 API 消息列表：system + 当前会话消息 / 锚点实体
  const messages = ctx.messages;
  messages.length = 0;
  messages.push({ role: 'system', content: fullSystemPrompt });

  if (ctx.anchorContext) {
    // 单锚点模式：从输入实体和中间实体构建消息
    for (const entity of ctx.anchorContext.getInputEntities()) {
      const msg = entityToMessage(entity);
      if (msg) messages.push(msg);
    }
    for (const entity of ctx.anchorContext.getIntermediateEntities()) {
      const msg = entityToMessage(entity);
      if (msg) messages.push(msg);
    }
  } else {
    // 兼容模式：使用会话历史
    const session = ctx.getModule<SessionModule>('session');
    if (session) {
      const sessionMsgs = session.getManager().getMessages();
      for (const msg of sessionMsgs) {
        if (msg.role === 'user') {
          messages.push({ role: 'user', content: msg.content });
        } else if (msg.role === 'assistant') {
          const entry: Record<string, unknown> = { role: 'assistant', content: msg.content };
          if (msg.toolCalls && msg.toolCalls.length > 0) {
            entry.toolCalls = msg.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function' as const,
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
            }));
          }
          messages.push(entry as unknown as Message);
        } else if (msg.role === 'tool') {
          messages.push({ role: 'tool', content: msg.content, toolCallId: msg.toolCallId } as Message);
        }
      }
    }
  }

  return { action: 'continue' };
}
