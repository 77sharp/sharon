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
import type { DataEntity } from '../../src/core/anchor/types.js';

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

  const entities: DataEntity[] = [
    ...ctx.anchorContext.getInputEntities(),
    ...ctx.anchorContext.getIntermediateEntities(),
  ];
  const tokenBudget = ctx.contextWindowSize ?? 2048;
  const built = await contextBuilder.buildForAnchor({
    anchor: ctx.anchorContext.anchor,
    entities,
    tokenBudget,
    basePrompt: ctx.basePrompt,
    model: ctx.model,
    workspaceDir: ctx.workspaceDir,
    language: ctx.language,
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
  return { action: 'continue' };
}
