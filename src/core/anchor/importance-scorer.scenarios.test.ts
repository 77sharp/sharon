/**
 * ImportanceScorer 场景测试（S39-S43）
 *
 * 覆盖高/低重要性实体评分、taskContext 加权（×1.5）/降权（×0.5）、无 taskContext 场景。
 */

import { describe, it, expect } from 'vitest';
import { ImportanceScorer } from './importance-scorer.js';
import type { DataEntity } from './types.js';

function createEntity(
  partial: Partial<DataEntity> & { id: string; type: DataEntity['type'] },
): DataEntity {
  return {
    content: '',
    provenance: { anchorId: 'anchor-1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

describe('ImportanceScorer 场景测试 (S39-S43)', () => {
  it('S39: 高重要性实体 — score() 返回 > 0.7', () => {
    const scorer = new ImportanceScorer();
    // final_output 类型 base=0.9，无其他加成
    const e = createEntity({
      id: 'hi',
      type: 'final_output',
      importance: 0.9,
    });
    const score = scorer.score(e);
    expect(score).toBeGreaterThan(0.7);
    expect(score).toBe(0.9);
  });

  it('S40: 低重要性实体 — score() 返回 < 0.3', () => {
    // intermediate_data 默认 base=0.3，不满足 < 0.3
    // 使用自定义 typeBase 将 intermediate_data 降到 0.1
    const scorer = new ImportanceScorer({
      typeBase: { intermediate_data: 0.1 },
    });
    const e = createEntity({
      id: 'lo',
      type: 'intermediate_data',
      importance: 0.1,
    });
    const score = scorer.score(e);
    expect(score).toBeLessThan(0.3);
    expect(score).toBe(0.1);
  });

  it('S41: taskContext 加权 — startTypes 命中时 ×1.5', () => {
    const scorer = new ImportanceScorer();
    // user_input base=1.0，×1.5=1.5 → 钳位到 1.0，无法直接观察 ×1.5
    // 使用 file 类型（base=0.5）避免钳位，验证 ×1.5 效果
    const e = createEntity({ id: 'f1', type: 'file' });
    const baseScore = scorer.score(e); // 0.5
    const withCtx = scorer.score(e, undefined, {
      startTypes: new Set(['file'] as never),
      goalTypes: new Set(['final_output'] as never),
    });
    // file 是 startType: 0.5 * 1.5 + 0 (changeMagnitudeBoost=0) = 0.75
    expect(withCtx).toBeCloseTo(baseScore * 1.5, 2);
    expect(withCtx).toBe(0.75);

    // 同时验证 user_input 场景（task 要求 entity.type='user_input'）
    const userInput = createEntity({ id: 'u1', type: 'user_input' });
    const userBase = scorer.score(userInput); // 1.0
    const userWithCtx = scorer.score(userInput, undefined, {
      startTypes: new Set(['user_input'] as never),
      goalTypes: new Set(['final_output'] as never),
    });
    // 1.0 * 1.5 = 1.5 → 钳位到 1.0
    expect(userWithCtx).toBe(1.0);
    expect(userWithCtx).toBeGreaterThanOrEqual(userBase);
  });

  it('S42: taskContext 降权 — 非 start/goal 类型 ×0.5', () => {
    const scorer = new ImportanceScorer();
    // intermediate_data base=0.3，不在 startTypes/goalTypes 中
    const e = createEntity({ id: 'i1', type: 'intermediate_data' });
    const baseScore = scorer.score(e); // 0.3
    const withCtx = scorer.score(e, undefined, {
      startTypes: new Set(['user_input'] as never),
      goalTypes: new Set(['final_output'] as never),
    });
    // 非 start/goal: 0.3 * 0.5 + 0.2 (changeMagnitudeBoost) = 0.35
    expect(withCtx).toBeCloseTo(baseScore * 0.5 + 0.2, 2);
    expect(withCtx).toBe(0.35);
    // 降权后仍大于纯 base*0.5（因为有 +0.2 变化幅度加成）
    expect(withCtx).toBeGreaterThan(baseScore * 0.5);
  });

  it('S43: 无 taskContext — 返回原始 importance（不调整）', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'f1', type: 'final_output' });
    const scoreNoCtx = scorer.score(e);
    const scoreUndefined = scorer.score(e, undefined, undefined);
    // 两者应相同，均为 0.9（final_output base）
    expect(scoreNoCtx).toBe(scoreUndefined);
    expect(scoreNoCtx).toBe(0.9);
  });
});
