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
});
