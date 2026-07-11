/**
 * 步骤：构建提示词
 * 通过 ContextBuilderModule 为当前锚点构造上下文（per-anchor 实体选择 + token 预算），
 * 附加 memory/skill sections，组装系统提示词与 API 消息列表。
 *
 * 锚点上下文为唯一执行路径（compat mode 已于 P7 移除）。
 */
import type { WorkflowContext, StepResult } from '../types.js';
import type {
  PromptModule, MemoryModule, SkillModule
} from '../../src/core/module-registry.js';
import type { ContextBuilderModule } from '../../src/core/modules/context-builder-module.js';
import type { DataEntity, Transition } from '../../src/core/anchor/types.js';

export async function buildPrompt(ctx: WorkflowContext): Promise<StepResult> {
  const prompt = ctx.getModule<PromptModule>('prompt');
  if (!prompt) {
    return { action: 'break', data: { error: 'PromptModule not found' } };
  }

  if (!ctx.anchorContext) {
    return { action: 'break', data: { error: 'anchorContext is required (compat mode removed)' } };
  }

  // 优先用 ContextBuilderModule.buildForAnchor（per-anchor 上下文设计：importance 选择 + token 预算）
  const contextBuilder = ctx.getModule<ContextBuilderModule>('context');
  if (!contextBuilder) {
    return { action: 'break', data: { error: 'ContextBuilderModule not found' } };
  }

  // 理念 14：Transition 承载任务操作字段，若无则使用默认值
  const transition: Transition = ctx.transition ?? {
    from: '',
    to: ctx.anchorContext.anchor.id,
    name: `->${ctx.anchorContext.anchor.id}`,
    action: async (actx) => actx,
    inputEntity: ctx.anchorContext.anchor.inputEntities[0] ?? { type: 'user_input', mustExist: true, description: 'input' },
    outputEntity: { type: 'draft_output', mustExist: false, description: 'draft output' },
    promptTemplate: 'Transform input into draft_output.',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
  };

  // 理念 10：每个锚点拥有各自的用户实体与系统立场实体，将其纳入上下文构建
  const entities: DataEntity[] = [
    ctx.anchorContext.userEntity,
    ...ctx.anchorContext.getInputEntities(),
    ...ctx.anchorContext.getIntermediateEntities(),
  ];
  const tokenBudget = ctx.contextWindowSize ?? 2048;
  const built = await contextBuilder.buildForAnchor({
    transition,
    anchor: ctx.anchorContext.anchor,
    entities,
    tokenBudget,
    systemStance: ctx.anchorContext.systemStanceEntity,
    basePrompt: ctx.basePrompt,
    model: ctx.model,
    workspaceDir: ctx.workspaceDir,
    language: ctx.language,
    // Part II Task 22 治本 D：传递 EFSM 任务进度，让 LLM 知道"我在第几段、还剩几段"
    efsmProgress: ctx.efsmProgress,
  });

  // 附加 memory/skill sections
  const memory = ctx.getModule<MemoryModule>('memory');
  let memorySection = '';
  if (memory && ctx.memoryEnabled === true) {
    try { memorySection = await memory.getManager().buildSystemPromptSection(); } catch { /* ignore */ }
  }
  const skill = ctx.getModule<SkillModule>('skill');
  let skillSection = '';
  if (skill) skillSection = skill.getManager().buildSkillsPrompt();

  const parts = [built.system];
  if (memorySection) parts.push(memorySection);
  if (skillSection) parts.push(skillSection);

  ctx.messages.length = 0;
  ctx.messages.push({ role: 'system', content: parts.join('\n\n') });
  ctx.messages.push(...built.messages);

  // 防止 prefill 错误：llama.cpp 的 enable_thinking 不允许消息列表最后一条是 assistant
  // 如果最后一条是 assistant/tool 消息，追加一条 user 消息引导 LLM 继续生成
  const lastMsg = ctx.messages[ctx.messages.length - 1];
  if (lastMsg && (lastMsg.role === 'assistant' || lastMsg.role === 'tool')) {
    ctx.messages.push({
      role: 'user',
      content: '请根据以上上下文继续执行当前任务。',
    });
  }

  return { action: 'continue' };
}
