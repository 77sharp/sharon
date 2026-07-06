/**
 * build-prompt 步骤单元测试
 * 覆盖锚点级工具过滤与兼容模式
 */

import { describe, it, expect, vi } from 'vitest';
import { buildPrompt } from './build-prompt.js';
import type { WorkflowContext } from '../types.js';
import type { AnchorContext, DataEntity } from '../../src/core/anchor/types.js';
import type { AgentTool } from '../../src/types/agent.js';

function createTool(name: string): AgentTool {
  return {
    name,
    description: `${name} tool`,
    parameters: {},
    execute: vi.fn(),
  };
}

function createContext(options: {
  tools: AgentTool[];
  availableTools?: string[];
  withAnchorContext?: boolean;
}): WorkflowContext {
  const buildSystemPrompt = vi.fn().mockResolvedValue('system prompt');
  const promptModule = { buildSystemPrompt } as unknown as import('../../src/core/module-registry.js').PromptModule;

  const toolManager = {
    getAll: () => options.tools,
  };
  const toolModule = {
    getManager: () => toolManager,
  } as unknown as import('../../src/core/module-registry.js').ToolModule;

  const modules = new Map<string, unknown>([
    ['prompt', promptModule],
    ['tools', toolModule],
  ]);

  const anchorContext = options.withAnchorContext !== false && options.availableTools
    ? ({
        anchor: {
          id: 'anchor-1',
          name: 'test anchor',
          availableTools: options.availableTools,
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
    metadata: {},
  };
}

describe('buildPrompt', () => {
  it('filters tools by anchor.availableTools when anchorContext exists', async () => {
    const tools = [createTool('read_file'), createTool('web_search')];
    const ctx = createContext({ tools, availableTools: ['read_file'], withAnchorContext: true });

    await buildPrompt(ctx);

    const promptModule = ctx.getModule<import('../../src/core/module-registry.js').PromptModule>('prompt');
    expect(promptModule!.buildSystemPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [tools[0]],
      }),
    );
  });

  it('passes all tools when anchorContext is not available', async () => {
    const tools = [createTool('read_file'), createTool('web_search')];
    const ctx = createContext({ tools, availableTools: undefined, withAnchorContext: false });

    await buildPrompt(ctx);

    const promptModule = ctx.getModule<import('../../src/core/module-registry.js').PromptModule>('prompt');
    expect(promptModule!.buildSystemPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        tools,
      }),
    );
  });

  it('passes empty tool list when anchor.availableTools is empty', async () => {
    const tools = [createTool('read_file'), createTool('web_search')];
    const ctx = createContext({ tools, availableTools: [], withAnchorContext: true });

    await buildPrompt(ctx);

    const promptModule = ctx.getModule<import('../../src/core/module-registry.js').PromptModule>('prompt');
    expect(promptModule!.buildSystemPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [],
      }),
    );
  });
});
