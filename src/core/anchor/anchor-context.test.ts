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

  // 理念 10：每个锚点的基本数据实体维护
  describe('per-anchor entities (理念 10)', () => {
    it('should expose userEntity and systemStanceEntity on construction', () => {
      const anchor = createAnchor({ id: 'anchor-1' });
      const context = new AnchorContextImpl(anchor, repository, 'session-1');

      expect(context.userEntity).toBeDefined();
      expect(context.systemStanceEntity).toBeDefined();
      expect(context.userEntity.type).toBe('user_input');
      expect(context.systemStanceEntity.type).toBe('system_stance');
    });

    it('should auto-resolve existing user_input and system_stance from repository', () => {
      const userInput = createEntity({ id: 'u-existing', type: 'user_input', content: 'hello' });
      const systemStance = createEntity({ id: 's-existing', type: 'system_stance', content: { tone: 'formal' } });
      repository.add(userInput);
      repository.add(systemStance);

      const anchor = createAnchor({ id: 'anchor-1' });
      const context = new AnchorContextImpl(anchor, repository, 'session-1');

      expect(context.userEntity.id).toBe('u-existing');
      expect(context.systemStanceEntity.id).toBe('s-existing');
    });

    it('should create default user_input and system_stance when repository is empty', () => {
      const anchor = createAnchor({ id: 'anchor-1' });
      const context = new AnchorContextImpl(anchor, repository, 'session-1');

      // 默认创建的实体应被加入仓库
      const userInputEntities = repository.findByType('user_input');
      const stanceEntities = repository.findByType('system_stance');
      expect(userInputEntities).toHaveLength(1);
      expect(stanceEntities).toHaveLength(1);
      expect(context.userEntity.id).toBe(userInputEntities[0].id);
      expect(context.systemStanceEntity.id).toBe(stanceEntities[0].id);
    });

    it('should use custom entities when provided via options', () => {
      const anchor = createAnchor({ id: 'anchor-1' });
      const customUser = createEntity({ id: 'custom-u', type: 'user_input', content: 'custom' });
      const customStance = createEntity({ id: 'custom-s', type: 'system_stance', content: { tone: 'strict' } });

      const context = new AnchorContextImpl(anchor, repository, 'session-1', undefined, {
        userEntity: customUser,
        systemStanceEntity: customStance,
      });

      expect(context.userEntity).toBe(customUser);
      expect(context.systemStanceEntity).toBe(customStance);
    });

    it('should give different anchor instances their own default entity copies when none pre-exist', () => {
      const anchor1 = createAnchor({ id: 'anchor-1' });
      const anchor2 = createAnchor({ id: 'anchor-2' });

      const repo1 = new EntityRepositoryImpl();
      const repo2 = new EntityRepositoryImpl();

      const context1 = new AnchorContextImpl(anchor1, repo1, 'session-1');
      const context2 = new AnchorContextImpl(anchor2, repo2, 'session-1');

      // 不同实例拥有各自的实体副本（不同 ID）
      expect(context1.userEntity.id).not.toBe(context2.userEntity.id);
      expect(context1.systemStanceEntity.id).not.toBe(context2.systemStanceEntity.id);
    });

    it('should use custom entities independently per instance', () => {
      const anchor1 = createAnchor({ id: 'anchor-1' });
      const anchor2 = createAnchor({ id: 'anchor-2' });

      const customUser1 = createEntity({ id: 'cu1', type: 'user_input', content: 'one' });
      const customStance1 = createEntity({ id: 'cs1', type: 'system_stance', content: { tone: 'a' } });
      const customUser2 = createEntity({ id: 'cu2', type: 'user_input', content: 'two' });
      const customStance2 = createEntity({ id: 'cs2', type: 'system_stance', content: { tone: 'b' } });

      const context1 = new AnchorContextImpl(anchor1, repository, 'session-1', undefined, {
        userEntity: customUser1,
        systemStanceEntity: customStance1,
      });
      const context2 = new AnchorContextImpl(anchor2, repository, 'session-1', undefined, {
        userEntity: customUser2,
        systemStanceEntity: customStance2,
      });

      expect(context1.userEntity).toBe(customUser1);
      expect(context2.userEntity).toBe(customUser2);
      expect(context1.systemStanceEntity).toBe(customStance1);
      expect(context2.systemStanceEntity).toBe(customStance2);
    });
  });
});
