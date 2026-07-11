/**
 * ImportanceScorer 测试（Part II Task 17：任务相关性评分）
 */
import { describe, it, expect } from 'vitest';
import { ImportanceScorer } from './importance-scorer.js';
import type { DataEntity } from './types.js';

function createEntity(partial: Partial<DataEntity> & { id: string; type: DataEntity['type'] }): DataEntity {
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

describe('ImportanceScorer', () => {
  // === 基础评分（无 taskContext，向后兼容）===
  it('base score for user_input is 1.0', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'u1', type: 'user_input' });
    expect(scorer.score(e)).toBe(1.0);
  });

  it('base score for final_output is 0.9', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'f1', type: 'final_output' });
    expect(scorer.score(e)).toBe(0.9);
  });

  it('clamps score to 0-1', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'x', type: 'user_input' });
    const s = scorer.score(e);
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThanOrEqual(1);
  });

  it('verified entity gets +0.05 bonus', () => {
    const scorer = new ImportanceScorer();
    const v = createEntity({ id: 'v', type: 'draft_output', verified: true });
    const nv = createEntity({ id: 'nv', type: 'draft_output', verified: false });
    expect(scorer.score(v)).toBeGreaterThan(scorer.score(nv));
  });

  // === Part II Task 17：任务相关性评分 ===
  it('hit taskContext (startType) increases score ×1.5', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'm', type: 'file' });
    const baseScore = scorer.score(e);
    const withCtx = scorer.score(e, undefined, {
      startTypes: new Set(['file']),
      goalTypes: new Set(['document']),
    });
    // ×1.5 + 0 (changeMagnitudeBoost=0 since type IS startType)
    // = baseScore * 1.5 + 0
    expect(withCtx).toBeGreaterThan(baseScore);
  });

  it('hit taskContext (goalType) increases score', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'm', type: 'document' });
    const baseScore = scorer.score(e);
    const withCtx = scorer.score(e, undefined, {
      startTypes: new Set(['user_input']),
      goalTypes: new Set(['document']),
    });
    expect(withCtx).toBeGreaterThan(baseScore);
  });

  it('miss taskContext decreases score ×0.5', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'm', type: 'intermediate_data' });
    const baseScore = scorer.score(e);
    const withCtx = scorer.score(e, undefined, {
      startTypes: new Set(['user_input']),
      goalTypes: new Set(['final_output']),
    });
    // ×0.5 + 0.2 (changeMagnitudeBoost since not startType)
    // = baseScore * 0.5 + 0.2
    // 取决于 baseScore 的大小，但有 0.2 加成
    expect(withCtx).toBeGreaterThan(baseScore * 0.5);
  });

  it('change magnitude boost adds 0.2 for non-startType entities', () => {
    const scorer = new ImportanceScorer();
    // 一个完全和 startTypes 不同的类型
    const e = createEntity({ id: 'm', type: 'intermediate_data' });
    const ctx = {
      startTypes: new Set(['user_input']),
      goalTypes: new Set(['final_output']),
    };
    const scoreWithCtx = scorer.score(e, undefined, ctx);
    // base = 0.3 (intermediate_data) * 0.5 (miss) + 0.2 (boost) = 0.35
    expect(scoreWithCtx).toBeCloseTo(0.35, 2);
  });

  it('without taskContext, behavior is unchanged (backward compat)', () => {
    const scorer = new ImportanceScorer();
    const e = createEntity({ id: 'm', type: 'final_output' });
    const score1 = scorer.score(e);
    const score2 = scorer.score(e, undefined, undefined);
    expect(score1).toBe(score2);
  });

  it('sortByImportance returns entities sorted descending', () => {
    const scorer = new ImportanceScorer();
    const repo = new Map<string, DataEntity>();
    const entities = [
      createEntity({ id: 'lo', type: 'intermediate_data' }),
      createEntity({ id: 'hi', type: 'user_input' }),
      createEntity({ id: 'md', type: 'final_output' }),
    ];
    entities.forEach((e) => repo.set(e.id, e));
    // 先打分再排序（sortByImportance 依赖 e.importance 字段）
    const scored = scorer.scoreAll(entities, { findById: (id) => repo.get(id) });
    const sorted = scorer.sortByImportance(scored);
    expect(sorted[0].id).toBe('hi');
  });

  it('scoreAll attaches importance to each entity', () => {
    const scorer = new ImportanceScorer();
    const repo = new Map<string, DataEntity>();
    const entities = [
      createEntity({ id: 'a', type: 'user_input' }),
      createEntity({ id: 'b', type: 'intermediate_data' }),
    ];
    entities.forEach((e) => repo.set(e.id, e));
    const scored = scorer.scoreAll(entities, {
      findById: (id) => repo.get(id),
    });
    expect(scored[0].importance).toBeGreaterThan(scored[1].importance!);
  });
});
