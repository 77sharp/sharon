/**
 * build-prompt 步骤单元测试
 * P7 后锚点上下文为唯一路径，ContextBuilderModule.buildForAnchor 被调用
 */

import { describe, it, expect, vi } from 'vitest';
import { buildPrompt } from './build-prompt.js';
import type { WorkflowContext } from '../types.js';
import type { AnchorContext, DataEntity } from '../../src/core/anchor/types.js';

function createContext(options: {
  withAnchorContext?: boolean;
  withContextBuilder?: boolean;
  withPrompt?: boolean;
}): WorkflowContext {
  const buildSystemPrompt = vi.fn().mockResolvedValue('system prompt');
  const promptModule = options.withPrompt !== false
    ? { buildSystemPrompt } as unknown as import('../../src/core/module-registry.js').PromptModule
    : undefined;

  const buildForAnchor = vi.fn().mockResolvedValue({
    system: 'built system',
    messages: [{ role: 'user', content: 'hello' }],
  });
  const contextBuilder = options.withContextBuilder !== false
    ? { buildForAnchor } as unknown as import('../../src/core/modules/context-builder-module.js').ContextBuilderModule
    : undefined;

  const modules = new Map<string, unknown>();
  if (promptModule) modules.set('prompt', promptModule);
  if (contextBuilder) modules.set('context', contextBuilder);

  const anchorContext = options.withAnchorContext !== false
    ? ({
        anchor: {
          id: 'anchor-1',
          name: 'test anchor',
          availableTools: ['read_file'],
        },
        getInputEntities: () => [] as DataEntity[],
        getIntermediateEntities: () => [] as DataEntity[],
      } as unknown as AnchorContext)
    : undefined;

  return {
    userInput: 'hello',
    messages: [],
    sessionMessages: [],
    finalResponse: null,
    roundCount: 0,
    maxRounds: 10,
    hasToolCalls: false,
    isStreaming: false,
    abortSignal: undefined,
    anchorContext,
    snapshots: [],
    entityRepository: undefined,
    getModule: ((name: string) => modules.get(name)) as WorkflowContext['getModule'],
    contextWindowSize: 2048,
    metadata: {},
  };
}

describe('buildPrompt', () => {
  it('breaks when PromptModule is missing', async () => {
    const ctx = createContext({ withPrompt: false });
    const result = await buildPrompt(ctx);
    expect(result.action).toBe('break');
  });

  it('breaks when anchorContext is missing (compat mode removed)', async () => {
    const ctx = createContext({ withAnchorContext: false });
    const result = await buildPrompt(ctx);
    expect(result.action).toBe('break');
    expect((result as { data?: { error?: string } }).data?.error).toContain('anchorContext');
  });

  it('breaks when ContextBuilderModule is missing', async () => {
    const ctx = createContext({ withContextBuilder: false });
    const result = await buildPrompt(ctx);
    expect(result.action).toBe('break');
    expect((result as { data?: { error?: string } }).data?.error).toContain('ContextBuilderModule');
  });

  it('calls ContextBuilderModule.buildForAnchor and assembles messages', async () => {
    const ctx = createContext({});
    await buildPrompt(ctx);

    const contextBuilder = ctx.getModule<import('../../src/core/modules/context-builder-module.js').ContextBuilderModule>('context');
    expect(contextBuilder!.buildForAnchor).toHaveBeenCalledWith(
      expect.objectContaining({
        anchor: expect.objectContaining({ id: 'anchor-1' }),
        tokenBudget: 2048,
      }),
    );
    expect(ctx.messages).toHaveLength(2);
    expect(ctx.messages[0]).toEqual({ role: 'system', content: 'built system' });
    expect(ctx.messages[1]).toEqual({ role: 'user', content: 'hello' });
  });
});
