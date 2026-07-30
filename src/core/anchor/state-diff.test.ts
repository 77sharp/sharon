/**
 * StateDiffCalculator 单元测试
 *
 * 验证 4 维分类：additions / removals / modifications / unchanged
 * 验证主匹配（id 相同）和次匹配（type + summary 关键词）
 * 验证边界场景：空 0a / 空 0b / 完全相同 / 完全不同
 */

import { describe, it, expect } from 'vitest';
import { computeStateDiff, computeStateChanges } from './state-diff.js';
import type { DataEntity } from './types.js';

function makeEntity(partial: Partial<DataEntity> & { id: string; type: DataEntity['type'] }): DataEntity {
  return {
    content: '',
    provenance: { anchorId: 'test' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

describe('computeStateDiff - 基础场景', () => {
  it('空 0a + 空 0b：所有数组都为空', () => {
    const diff = computeStateDiff([], []);
    expect(diff.additions).toEqual([]);
    expect(diff.removals).toEqual([]);
    expect(diff.modifications).toEqual([]);
    expect(diff.unchanged).toEqual([]);
  });

  it('空 0a + 非空 0b：全部为 additions', () => {
    const startState: DataEntity[] = [];
    const goalState = [
      makeEntity({ id: 'g1', type: 'draft_output', content: 'reply' }),
      makeEntity({ id: 'g2', type: 'expected_user_entity', content: { intent: 'done' } }),
    ];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.additions).toHaveLength(2);
    expect(diff.removals).toEqual([]);
    expect(diff.modifications).toEqual([]);
    expect(diff.unchanged).toEqual([]);
  });

  it('非空 0a + 空 0b：全部为 removals（除保护类型外）', () => {
    const startState = [
      makeEntity({ id: 's1', type: 'intermediate_data', content: 'cache' }),
      makeEntity({ id: 's2', type: 'tool_result', content: 'result' }),
    ];
    const diff = computeStateDiff(startState, []);
    expect(diff.additions).toEqual([]);
    expect(diff.removals).toHaveLength(2);
    expect(diff.modifications).toEqual([]);
  });

  it('完全相同 0a / 0b（同 id 同 content）：全部为 unchanged', () => {
    const e1 = makeEntity({ id: 'u1', type: 'user_entity', content: { intent: 'ask' } });
    const e2 = makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' } });
    const startState = [e1, e2];
    const goalState = [e1, e2];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.unchanged).toHaveLength(2);
    expect(diff.additions).toEqual([]);
    expect(diff.removals).toEqual([]);
    expect(diff.modifications).toEqual([]);
  });
});

describe('computeStateDiff - 主匹配（id 相同）', () => {
  it('id 相同但 content 变化：modification', () => {
    const startState = [
      makeEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'ask weather' } }),
    ];
    const goalState = [
      makeEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'weather answered' } }),
    ];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.modifications).toHaveLength(1);
    expect(diff.modifications[0].before.content).toEqual({ currentIntent: 'ask weather' });
    expect(diff.modifications[0].after.content).toEqual({ currentIntent: 'weather answered' });
    expect(diff.additions).toEqual([]);
    expect(diff.removals).toEqual([]);
    expect(diff.unchanged).toEqual([]);
  });

  it('id 相同 + content 相同：unchanged', () => {
    const entity = makeEntity({ id: 'u2', type: 'user_entity', content: { x: 1 } });
    const diff = computeStateDiff([entity], [entity]);
    expect(diff.unchanged).toHaveLength(1);
    expect(diff.modifications).toEqual([]);
  });

  it('id 相同 + content 是对象 vs 相同 JSON：unchanged', () => {
    const startState = [
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly', extra: { a: 1 } } }),
    ];
    // 不同对象引用但内容相同
    const goalState = [
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly', extra: { a: 1 } } }),
    ];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.unchanged).toHaveLength(1);
  });
});

describe('computeStateDiff - 次匹配（type + summary 关键词）', () => {
  it('id 不同但 type + summary 关键词匹配 + content 变化：modification', () => {
    const startState = [
      makeEntity({ id: 'u2', type: 'user_entity', content: { intent: 'ask' }, summary: 'user state' }),
    ];
    // 0b 用 expected_user_entity 类型（不同 type），但 summary 关键词匹配
    const goalState = [
      makeEntity({
        id: 'g2',
        type: 'expected_user_entity',
        content: { intent: 'done' },
        summary: 'user state advanced',
      }),
    ];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.modifications).toHaveLength(1);
    expect(diff.modifications[0].before.type).toBe('user_entity');
    expect(diff.modifications[0].after.type).toBe('expected_user_entity');
  });

  it('id 不同 + type 不同 + summary 关键词不匹配：addition', () => {
    const startState = [
      makeEntity({ id: 'f1', type: 'file', content: '/a.txt', summary: 'old data' }),
    ];
    const goalState = [
      makeEntity({ id: 'g1', type: 'document', content: 'summary', summary: 'completely different' }),
    ];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.additions).toHaveLength(1);
    expect(diff.removals).toHaveLength(1);
  });
});

describe('computeStateDiff - 混合场景', () => {
  it('典型自然语言任务：0a → 0b，含 draft_output addition + user_entity/system_stance modification', () => {
    const startState = [
      makeEntity({ id: 'u1', type: 'user_input', content: '查天气', summary: 'user input' }),
      makeEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'ask weather' }, summary: 'user state' }),
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' }, summary: 'system tone' }),
    ];
    // 0b 是 0a 推出来的预期目标
    const goalState = [
      // user_input 仍然存在 → unchanged
      makeEntity({ id: 'u1', type: 'user_input', content: '查天气', summary: 'user input' }),
      // user_entity 同 id，content 变化 → modification
      makeEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'weather answered' }, summary: 'user state' }),
      // system_stance 同 id，content 变化 → modification
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'informative' }, summary: 'system tone' }),
      // draft_output 是新增
      makeEntity({ id: 'g1', type: 'draft_output', content: 'weather reply', summary: 'reply text' }),
    ];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.additions).toHaveLength(1);
    expect(diff.additions[0].type).toBe('draft_output');
    expect(diff.modifications).toHaveLength(2);
    expect(diff.modifications.map((m) => m.before.type).sort()).toEqual(['system_stance', 'user_entity']);
    expect(diff.unchanged).toHaveLength(1);
    expect(diff.unchanged[0].type).toBe('user_input');
  });

  it('混合：additions + modifications + unchanged + removals 全部出现', () => {
    const startState = [
      makeEntity({ id: 'u2', type: 'user_entity', content: { intent: 'old' } }),  // modification
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' } }),  // unchanged
      makeEntity({ id: 'cache1', type: 'intermediate_data', content: 'old cache' }),  // removal
    ];
    const goalState = [
      makeEntity({ id: 'u2', type: 'user_entity', content: { intent: 'new' } }),  // modification
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' } }),  // unchanged
      makeEntity({ id: 'g1', type: 'draft_output', content: 'reply' }),  // addition
    ];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.additions).toHaveLength(1);
    expect(diff.additions[0].type).toBe('draft_output');
    expect(diff.modifications).toHaveLength(1);
    expect(diff.modifications[0].before.id).toBe('u2');
    expect(diff.modifications[0].after.id).toBe('u2');
    expect(diff.unchanged).toHaveLength(1);
    expect(diff.unchanged[0].id).toBe('s1');
    expect(diff.removals).toHaveLength(1);
    expect(diff.removals[0].id).toBe('cache1');
  });
});

describe('computeStateChanges - 简化版', () => {
  it('返回 3 个变化部分（不含 unchanged）', () => {
    const startState = [
      makeEntity({ id: 'u2', type: 'user_entity', content: { intent: 'old' } }),
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' } }),
    ];
    const goalState = [
      makeEntity({ id: 'u2', type: 'user_entity', content: { intent: 'new' } }),
      makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' } }),
      makeEntity({ id: 'g1', type: 'draft_output', content: 'reply' }),
    ];
    const changes = computeStateChanges(startState, goalState);
    expect(changes.additions).toHaveLength(1);
    expect(changes.modifications).toHaveLength(1);
    expect(changes.removals).toEqual([]);
    // 注意：没有 unchanged 字段
    expect((changes as any).unchanged).toBeUndefined();
  });
});

describe('computeStateDiff - 边界场景', () => {
  it('0a 有 0b 没有的实体 + 0b 实体类型与 0a 都不同：clean diff', () => {
    const startState = [makeEntity({ id: 'a1', type: 'file', content: '/a.txt' })];
    const goalState = [makeEntity({ id: 'b1', type: 'document', content: 'summary' })];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.additions).toHaveLength(1);
    expect(diff.removals).toHaveLength(1);
    expect(diff.modifications).toEqual([]);
    expect(diff.unchanged).toEqual([]);
  });

  it('content 是对象但字段顺序不同：JSON 序列化后相等 → unchanged', () => {
    const startState = [makeEntity({ id: 'u2', type: 'user_entity', content: { a: 1, b: 2 } })];
    const goalState = [makeEntity({ id: 'u2', type: 'user_entity', content: { b: 2, a: 1 } })];
    const diff = computeStateDiff(startState, goalState);
    expect(diff.unchanged).toHaveLength(1);
  });

  it('大量实体性能：100 个 unchanged 实体应在 < 100ms 内完成', () => {
    const startState = Array.from({ length: 100 }, (_, i) =>
      makeEntity({ id: `e${i}`, type: 'file', content: `content ${i}` }),
    );
    const goalState = Array.from({ length: 100 }, (_, i) =>
      makeEntity({ id: `e${i}`, type: 'file', content: `content ${i}` }),
    );
    const startTime = Date.now();
    const diff = computeStateDiff(startState, goalState);
    const elapsed = Date.now() - startTime;
    expect(diff.unchanged).toHaveLength(100);
    expect(elapsed).toBeLessThan(100);
  });
});
