import { describe, it, expect, beforeEach } from 'vitest';
import { AnchorContextImpl } from './anchor-context.js';
import { EntityRepositoryImpl } from './entity-repository.js';
import type { Anchor, DataEntity } from './types.js';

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

function createAnchor(partial: Partial<Anchor> & { id: string }): Anchor {
  return {
    name: partial.id,
    inputEntities: [],
    outputEntity: { type: 'final_output', mustExist: false, description: '' },
    promptTemplate: '',
    availableTools: [],
    maxRounds: 3,
    verifiers: [],
    ...partial
  };
}

describe('AnchorContextImpl', () => {
  let repository: EntityRepositoryImpl;

  beforeEach(() => {
    repository = new EntityRepositoryImpl();
  });

  it('should filter inputs by anchor inputEntities on construction', () => {
    const userInput = createEntity({ id: 'u1', type: 'user_input' });
    const userProfile = createEntity({ id: 'p1', type: 'user_profile' });
    const file = createEntity({ id: 'f1', type: 'file' });

    repository.add(userInput);
    repository.add(userProfile);
    repository.add(file);

    const anchor = createAnchor({
      id: 'anchor-1',
      inputEntities: [
        { type: 'user_input', mustExist: true, description: '用户输入' },
        { type: 'user_profile', mustExist: true, description: '用户画像' }
      ]
    });

    const context = new AnchorContextImpl(anchor, repository, 'session-1');

    expect(context.getInputEntities()).toHaveLength(2);
    expect(context.getInputEntities().map((e) => e.id).sort()).toEqual(['p1', 'u1']);
    expect(context.entities).toEqual(repository.getAll());
  });

  it('should return empty inputs when anchor has no inputEntities', () => {
    const entity = createEntity({ id: 'e1', type: 'user_input' });
    repository.add(entity);

    const anchor = createAnchor({ id: 'anchor-empty', inputEntities: [] });
    const context = new AnchorContextImpl(anchor, repository, 'session-1');

    expect(context.getInputEntities()).toHaveLength(0);
  });

  it('should add and retrieve intermediate entities', () => {
    const anchor = createAnchor({ id: 'anchor-1' });
    const context = new AnchorContextImpl(anchor, repository, 'session-1');

    const intermediate1 = createEntity({ id: 'i1', type: 'intermediate_data' });
    const intermediate2 = createEntity({ id: 'i2', type: 'tool_result' });

    context.addIntermediate(intermediate1);
    context.addIntermediate(intermediate2);

    expect(context.getIntermediateEntities()).toEqual([intermediate1, intermediate2]);
  });

  it('should set, get and reset output entity', () => {
    const anchor = createAnchor({ id: 'anchor-1' });
    const context = new AnchorContextImpl(anchor, repository, 'session-1');

    expect(context.getOutput()).toBeUndefined();

    const output = createEntity({ id: 'o1', type: 'final_output' });
    context.setOutput(output);

    expect(context.getOutput()).toBe(output);

    context.resetOutput();
    expect(context.getOutput()).toBeUndefined();
  });

  it('should increment round count', () => {
    const anchor = createAnchor({ id: 'anchor-1' });
    const context = new AnchorContextImpl(anchor, repository, 'session-1');

    expect(context.roundCount).toBe(0);

    context.incrementRound();
    expect(context.roundCount).toBe(1);

    context.incrementRound();
    expect(context.roundCount).toBe(2);
  });

  it('should store sessionId and abortSignal', () => {
    const anchor = createAnchor({ id: 'anchor-1' });
    const controller = new AbortController();
    const context = new AnchorContextImpl(anchor, repository, 'session-42', controller.signal);

    expect(context.sessionId).toBe('session-42');
    expect(context.abortSignal).toBe(controller.signal);
  });
});
