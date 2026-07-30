/**
 * 多轮对话集成测试（spec fix-user-input-cumulative v2 治本验证）
 *
 * 验证当用户连续输入 2 句时：
 * - 第 2 句作为 user_input 实体进入仓库
 * - 第 1 句被标 stale 且不进入 messages
 * - user_entity 的 inputHistory 不会污染 messages
 * - LLM 收到的 messages 中只包含第 2 句的"我想和你一起喝茶可以么？"
 * - 不会包含第 1 句的"你好"
 */

import { describe, it, expect } from 'vitest';
import { EntityParser } from '../src/core/anchor/entity-parser.js';
import { EntityRepositoryImpl } from '../src/core/anchor/entity-repository.js';
import { ContextBuilderModule, entityToMessage } from '../src/core/modules/context-builder-module.js';
import type { Anchor, Transition, DataEntity } from '../src/core/anchor/types.js';
import type { AgentTool } from '../src/types/agent.js';

function makeAnchor(): Anchor {
  return { id: 'a1', name: 'main', inputEntities: [] };
}

function makeTransition(): Transition {
  return {
    from: '',
    to: 'a1',
    name: '->a1',
    action: async (ctx) => ctx,
    inputEntity: { type: 'user_input', mustExist: true, description: 'user input' },
    outputEntity: { type: 'draft_output', mustExist: false, description: 'output' },
    promptTemplate: '回复用户。',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
  };
}

function makeModule(): ContextBuilderModule {
  const mod = new ContextBuilderModule();
  const buildSystemPrompt = async (o: { tools?: AgentTool[] }) =>
    `system(${o?.tools ? o.tools.length : 0})`;
  mod.initialize?.({
    getModule: (name: string) => {
      if (name === 'prompt') return { buildSystemPrompt };
      if (name === 'tools') {
        return { name: 'tools', getManager: () => ({ getAll: () => [] }) };
      }
      return undefined;
    },
    hasModule: () => true,
    config: {},
  } as never);
  return mod;
}

describe('多轮对话：第 2 句不被第 1 句污染', () => {
  it('仓库层：第 1 句被标 stale，第 2 句是新鲜的', async () => {
    const repo = new EntityRepositoryImpl();
    const parser = new EntityParser({});
    await parser.parseUserInput('你好', 'sess', repo);
    await parser.parseUserInput('我想和你一起喝茶可以么？', 'sess', repo);

    const all = repo.findByType('user_input');
    expect(all).toHaveLength(2);
    const staleOnes = all.filter((e) => e.stale === true);
    const freshOnes = all.filter((e) => e.stale !== true);
    expect(staleOnes).toHaveLength(1);
    expect(freshOnes).toHaveLength(1);
    expect(staleOnes[0].content).toBe('你好');
    expect(freshOnes[0].content).toBe('我想和你一起喝茶可以么？');
  });

  it('messages 层：第 2 句进 messages，第 1 句不进', async () => {
    const repo = new EntityRepositoryImpl();
    const parser = new EntityParser({});
    await parser.parseUserInput('你好', 'sess', repo);
    const r2 = await parser.parseUserInput('我想和你一起喝茶可以么？', 'sess', repo);

    const allUserInputs = repo.findByType('user_input');
    for (const u of allUserInputs) {
      const msg = entityToMessage(u);
      if (u.stale === true) {
        expect(msg).toBeUndefined();
      } else {
        expect(msg).toEqual({ role: 'user', content: '我想和你一起喝茶可以么？' });
      }
    }
  });

  it('user_entity 的 inputHistory 不会泄漏到 LLM 的 messages 里', async () => {
    const repo = new EntityRepositoryImpl();
    const parser = new EntityParser({});
    await parser.parseUserInput('你好', 'sess', repo);
    const r2 = await parser.parseUserInput('我想和你一起喝茶可以么？', 'sess', repo);

    const mod = makeModule();
    const entities: DataEntity[] = [
      r2.userEntity,
      ...repo.findByType('user_input').filter((e) => e.stale !== true),
    ];
    const { messages, system } = await mod.buildForAnchor({
      transition: makeTransition(),
      anchor: makeAnchor(),
      entities,
      tokenBudget: 4096,
      systemStance: r2.systemStance,
    });

    // system prompt 应包含 user_entity 的 lastInput / currentIntent
    expect(system).toContain('我想和你一起喝茶可以么？');

    // messages 里**绝对不能**出现"你好"（第 1 句）
    for (const m of messages) {
      const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      expect(c).not.toContain('你好');
    }

    // messages 里**绝对不能**出现 inputHistory 字段名
    for (const m of messages) {
      const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      expect(c).not.toContain('inputHistory');
    }

    // messages 里应只包含第 2 句作为 user 消息
    const userMsgs = messages.filter((m) => m.role === 'user');
    expect(userMsgs.length).toBe(1);
    expect(userMsgs[0].content).toBe('我想和你一起喝茶可以么？');
  });

  it('system prompt 含"user 状态"段，提示 LLM focus on most recent', async () => {
    const repo = new EntityRepositoryImpl();
    const parser = new EntityParser({});
    await parser.parseUserInput('你好', 'sess', repo);
    const r2 = await parser.parseUserInput('我想和你一起喝茶可以么？', 'sess', repo);

    const mod = makeModule();
    const entities: DataEntity[] = [r2.userEntity, ...repo.findByType('user_input')];
    const { system } = await mod.buildForAnchor({
      transition: makeTransition(),
      anchor: makeAnchor(),
      entities,
      tokenBudget: 4096,
      systemStance: r2.systemStance,
    });
    expect(system).toContain('# User State');
    expect(system).toContain('Latest user input: 我想和你一起喝茶可以么？');
    expect(system).toMatch(/focus on the most recent input/i);
  });
});
