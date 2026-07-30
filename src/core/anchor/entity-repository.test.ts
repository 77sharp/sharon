import { describe, it, expect, beforeEach } from 'vitest';
import { EntityRepositoryImpl } from './entity-repository.js';
import type { DataEntity } from './types.js';

function createEntity(partial: Partial<DataEntity> & { id: string; type: DataEntity['type'] }): DataEntity {
  return {
    content: '',
    provenance: { anchorId: 'anchor-1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial
  };
}

describe('EntityRepositoryImpl', () => {
  let repo: EntityRepositoryImpl;

  beforeEach(() => {
    repo = new EntityRepositoryImpl();
  });

  it('should add and retrieve entity by id', () => {
    const entity = createEntity({ id: 'e1', type: 'user_input', content: 'hello' });
    repo.add(entity);

    expect(repo.findById('e1')).toBe(entity);
    expect(repo.findById('missing')).toBeUndefined();
  });

  it('should find entities by type', () => {
    const input = createEntity({ id: 'e1', type: 'user_input' });
    const file = createEntity({ id: 'e2', type: 'file' });
    const anotherInput = createEntity({ id: 'e3', type: 'user_input' });

    repo.add(input);
    repo.add(file);
    repo.add(anotherInput);

    const results = repo.findByType('user_input');
    expect(results).toHaveLength(2);
    expect(results.map((e) => e.id)).toEqual(['e1', 'e3']);
    expect(repo.findByType('file')).toEqual([file]);
    expect(repo.findByType('tool_result')).toHaveLength(0);
  });

  it('should find entities by dependency', () => {
    const parent = createEntity({ id: 'parent', type: 'file' });
    const child1 = createEntity({ id: 'child1', type: 'intermediate_data', dependencies: ['parent'] });
    const child2 = createEntity({ id: 'child2', type: 'intermediate_data', dependencies: ['parent', 'other'] });
    const unrelated = createEntity({ id: 'unrelated', type: 'intermediate_data', dependencies: ['other'] });

    repo.add(parent);
    repo.add(child1);
    repo.add(child2);
    repo.add(unrelated);

    const results = repo.findByDependency('parent');
    expect(results).toHaveLength(2);
    expect(results.map((e) => e.id).sort()).toEqual(['child1', 'child2']);
    expect(repo.findByDependency('missing')).toHaveLength(0);
  });

  it('should return all entities in insertion order', () => {
    const e1 = createEntity({ id: 'e1', type: 'user_input' });
    const e2 = createEntity({ id: 'e2', type: 'draft_output' });
    const e3 = createEntity({ id: 'e3', type: 'final_output' });

    repo.add(e1);
    repo.add(e2);
    repo.add(e3);

    expect(repo.getAll()).toEqual([e1, e2, e3]);
  });

  it('should replace entity with same id on add', () => {
    const original = createEntity({ id: 'e1', type: 'user_input', content: 'old' });
    const updated = createEntity({ id: 'e1', type: 'user_input', content: 'new' });

    repo.add(original);
    repo.add(updated);

    expect(repo.getAll()).toHaveLength(1);
    expect(repo.findById('e1')).toBe(updated);
  });

  it('should restore entities from a snapshot', () => {
    const e1 = createEntity({ id: 'e1', type: 'user_input' });
    const e2 = createEntity({ id: 'e2', type: 'draft_output' });
    repo.add(e1);
    repo.add(e2);

    const snapshot = [e1];
    repo.restore(snapshot);

    expect(repo.getAll()).toHaveLength(1);
    expect(repo.findById('e1')).toBe(e1);
    expect(repo.findById('e2')).toBeUndefined();
  });

  // ====================================================================
  // Part I Task 4 + Part II Task 14：SystemState captureState / restoreState
  // ====================================================================

  describe('captureState/restoreState (Part I Task 4 状态快照)', () => {
    it('captureState 返回完整 SystemState（含 stateId / capturedAt / entities / stance / user）', () => {
      const e1 = createEntity({
        id: 'e1',
        type: 'user_entity',
        content: { profile: {}, lastInput: 'hi', inputHistory: [], currentIntent: 'hi' },
      });
      const e2 = createEntity({ id: 'e2', type: 'draft_output' });
      const stance = createEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' } });
      repo.add(e1);
      repo.add(e2);
      repo.add(stance);

      const state = repo.captureState();

      expect(state.stateId).toMatch(/^state_/);
      expect(typeof state.capturedAt).toBe('number');
      expect(state.entities).toHaveLength(3);
      expect(state.entities.map((e) => e.id).sort()).toEqual(['e1', 'e2', 's1']);
      // stance 字段正确提取
      expect(state.stance.id).toBe('s1');
      expect(state.stance.type).toBe('system_stance');
      // user 字段指向 user_entity 实体
      expect(state.user.id).toBe('e1');
      expect(state.user.type).toBe('user_entity');
      // workspace 默认为空（内存实现）
      expect(state.workspace.files).toBeInstanceOf(Map);
      expect(state.workspace.files.size).toBe(0);
    });

    it('captureState 无 system_stance 时自动创建空 stance 实体', () => {
      repo.add(createEntity({
        id: 'e1',
        type: 'user_entity',
        content: { profile: {}, lastInput: '', inputHistory: [], currentIntent: '' },
      }));
      const state = repo.captureState();
      expect(state.stance.type).toBe('system_stance');
      expect(state.stance.id).toMatch(/^empty_system_stance_/);
    });

    it('captureState 无 user_entity 时自动创建空 user_entity 占位', () => {
      const state = repo.captureState();
      expect(state.user.type).toBe('user_entity');
      expect(state.user.id).toMatch(/^empty_user_entity_/);
      expect((state.user.content as { profile: unknown }).profile).toEqual({});
    });

    it('restoreState 完整恢复 entities（删除新加的、还原旧的）', () => {
      const e1 = createEntity({ id: 'e1', type: 'user_input' });
      const e2 = createEntity({ id: 'e2', type: 'draft_output' });
      repo.add(e1);
      repo.add(e2);

      // 快照只有 e1
      const state = repo.captureState();
      // 删除 e1
      repo.remove('e1');
      // 添加新实体 e3
      repo.add(createEntity({ id: 'e3', type: 'final_output' }));
      expect(repo.getAll().map((e) => e.id).sort()).toEqual(['e2', 'e3']);

      // 恢复到快照
      repo.restoreState(state);
      expect(repo.getAll().map((e) => e.id).sort()).toEqual(['e1', 'e2']);
    });

    it('多次 capture/restore 状态一致（无副作用）', () => {
      const e1 = createEntity({ id: 'e1', type: 'user_input', content: 'first' });
      repo.add(e1);

      const state1 = repo.captureState();
      // 修改 e1 内容
      const e1Updated = { ...e1, content: 'modified' };
      repo.add(e1Updated);
      // 恢复
      repo.restoreState(state1);
      expect(repo.findById('e1')?.content).toBe('first');

      // 再次 capture 应该一致
      const state2 = repo.captureState();
      expect(state2.entities.find((e) => e.id === 'e1')?.content).toBe('first');
      expect(state1.capturedAt).toBeLessThanOrEqual(state2.capturedAt);
    });
  });
});
