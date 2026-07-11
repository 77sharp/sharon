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

  // === Part II Task 17 集成：taskContext 评分影响 token 预算选择 ===
  it('taskContext: goal-matching entity outranks unrelated entity in tight budget', async () => {
    const mod = makeModule();
    // 两个实体在无 taskContext 时 importance 接近，但 taskContext 应把"goal 类型"排前
    const relatedToGoal = makeEntity('rel', 'document', 'x'.repeat(50), 0.5);  // type=document（goal）
    const unrelated = makeEntity('unr', 'intermediate_data', 'y'.repeat(50), 0.5);
    // 重新设置 type 后 makeEntity 才能用对应 type —— 修正：makeEntity 接受 type 参数
    const anchor = makeAnchor();
    const transition: Transition = {
      ...makeTransition(),
      inputEntity: { type: 'user_input', mustExist: true, description: 'user input' },
      outputEntity: { type: 'document', mustExist: false, description: 'produce document' },
    };

    // 小 budget：50 字符 ≈ 13 tokens，budget=14 只够一个实体
    // 验证 taskContext 排序后 goal 类型（document）排在 unrelated 之前
    const { messages } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [unrelated, relatedToGoal],  // unrelated 故意排前面
      tokenBudget: 14, // 只够一个 50 字符实体
    });

    // 任务相关的 document 应被选中，unrelated 应被裁剪
    const contents = messages.map((m) => m.content);
    expect(contents).toContain('x'.repeat(50));
    expect(contents).not.toContain('y'.repeat(50));
  });

  it('taskContext: 当 inputEntity type 命中实体时评分提升', async () => {
    const mod = makeModule();
    // 当前 transition 的 input=tool_result — 加分 tool_result 实体
    const toolResult = makeEntity('tr', 'tool_result', 'A'.repeat(40), 0.5);
    const document = makeEntity('doc', 'document', 'B'.repeat(40), 0.5);
    const anchor = makeAnchor();
    const transition: Transition = {
      ...makeTransition(),
      inputEntity: { type: 'tool_result', mustExist: true, description: 'input' },
      outputEntity: { type: 'draft_output', mustExist: false, description: 'output' },
    };

    // 40 字符 ≈ 10 tokens，budget=12 只够一个
    const { messages } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [document, toolResult],  // document 故意排前面
      tokenBudget: 12, // 只够一个
    });

    // tool_result（命中 input type）应被选中
    const contents = messages.map((m) => m.content);
    expect(contents).toContain('A'.repeat(40));
    expect(contents).not.toContain('B'.repeat(40));
  });

  // === Part II Task 22 治本 D：EFSM 任务进度信号 ===
  it('efsmProgress: 多段路径时 system 包含 "Segment X/Y" 进度信号', async () => {
    const mod = makeModule();
    const anchor = makeAnchor();
    const transition = makeTransition();
    const { system } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [],
      tokenBudget: 1000,
      efsmProgress: {
        currentIndex: 2, // 第 3 段（0-based）
        totalCount: 5,
        originalGoal: '搜集互联网的资料，生成一个关于丝袜样式的总结',
      },
    });
    expect(system).toContain('# Task Progress');
    expect(system).toContain('Segment 3/5');
    expect(system).toContain('ORIGINAL TASK: 搜集互联网的资料，生成一个关于丝袜样式的总结');
    expect(system).toContain('Do NOT jump to the final output');
  });

  it('efsmProgress: 单段路径（totalCount=1）不注入进度信号', async () => {
    const mod = makeModule();
    const anchor = makeAnchor();
    const transition = makeTransition();
    const { system } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [],
      tokenBudget: 1000,
      efsmProgress: { currentIndex: 0, totalCount: 1 },
    });
    expect(system).not.toContain('# Task Progress');
  });

  it('efsmProgress: 未传 progress 时不注入', async () => {
    const mod = makeModule();
    const anchor = makeAnchor();
    const transition = makeTransition();
    const { system } = await mod.buildForAnchor({
      transition,
      anchor,
      entities: [],
      tokenBudget: 1000,
    });
    expect(system).not.toContain('# Task Progress');
  });
});
