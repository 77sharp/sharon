/**
 * ContextBuilderModule 测试
 * 覆盖：buildForAnchor 的 importance 选择 + token 预算裁剪 + 锚点目标指引
 */

import { describe, it, expect, vi } from 'vitest';
import { ContextBuilderModule } from './context-builder-module.js';
import type { Anchor, Transition, DataEntity } from '../anchor/types.js';
import type { AgentTool } from '../../types/agent.js';

function makeEntity(id: string, type: DataEntity['type'], content: string, importance = 0.5): DataEntity {
  return {
    id,
    type,
    content,
    provenance: { anchorId: 'a1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: id,
    importance,
  };
}

function makeAnchor(availableTools: string[] = []): Anchor {
  return {
    id: 'a1',
    name: 'test anchor',
    inputEntities: [],
  };
}

function makeTransition(availableTools: string[] = []): Transition {
  return {
    from: '',
    to: 'a1',
    name: '->a1',
    action: async (ctx) => ctx,
    inputEntity: { type: 'user_input', mustExist: true, description: 'user input' },
    outputEntity: { type: 'final_output', mustExist: false, description: 'produce final output' },
    promptTemplate: 'Transform user_input into final_output.',
    availableTools,
    maxRounds: 5,
    verifiers: [],
  };
}

function makeModule(opts: { tools?: AgentTool[]; systemPrompt?: string } = {}): ContextBuilderModule {
  const mod = new ContextBuilderModule();
  const buildSystemPrompt = vi.fn(async (o: { tools?: AgentTool[] }) =>
    `system prompt(${o.tools ? o.tools.length : 0} tools)`,
  );
  const ctx = {
    getModule: (name: string) => {
      if (name === 'prompt') return { buildSystemPrompt };
      if (name === 'tools') {
        return {
          name: 'tools',
          getManager: () => ({ getAll: () => opts.tools ?? [] }),
        };
      }
      return undefined;
    },
    hasModule: () => true,
    config: {},
  };
  void mod.initialize?.(ctx as never);
  return mod;
}

describe('ContextBuilderModule.buildForAnchor', () => {
  it('selects entities by importance within token budget', async () => {
    const mod = makeModule();
    // 高 importance 的大实体 + 低 importance 的小实体
    const important = makeEntity('imp', 'user_input', 'x'.repeat(20), 1.0);
    const minor = makeEntity('min', 'intermediate_data', 'y'.repeat(2000), 0.1);
    const anchor = makeAnchor();
    const transition = makeTransition();

    const { messages } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [minor, important],
      tokenBudget: 100, // 很小预算
    });

    // 重要实体应被选入；低重要性大实体应被裁剪
    const ids = messages.map((m) => m.content?.slice(0, 3));
    expect(messages.some((m) => m.content === 'x'.repeat(20))).toBe(true);
    expect(messages.some((m) => m.content === 'y'.repeat(2000))).toBe(false);
    expect(ids).toBeDefined();
  });

  it('includes anchor goal guidance in system prompt', async () => {
    const mod = makeModule();
    const anchor = makeAnchor();
    const transition = makeTransition();
    const { system } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [],
      tokenBudget: 1000,
    });
    expect(system).toContain('# Anchor Goal');
    expect(system).toContain('Transform user_input into final_output.');
  });

  it('filters tools by transition.availableTools', async () => {
    const toolA: AgentTool = { name: 'tool_a', description: 'A', parameters: {}, execute: vi.fn() };
    const toolB: AgentTool = { name: 'tool_b', description: 'B', parameters: {}, execute: vi.fn() };
    const mod = makeModule({ tools: [toolA, toolB] });
    const anchor = makeAnchor();
    const transition = makeTransition(['tool_a']);
    const { system } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [],
      tokenBudget: 1000,
    });
    // system prompt 收到 1 个工具
    expect(system).toContain('1 tools');
  });
});
