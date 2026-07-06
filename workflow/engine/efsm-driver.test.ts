/**
 * EFSM 状态机驱动器测试
 * 覆盖：主路径执行、goal 达成退出、guard 失败走候选绕行、无 transition 终端、executeAnchor 失败回退
 */

import { describe, it, expect, vi } from 'vitest';
import { driveEFSM } from './efsm-driver.js';
import type {
  Anchor,
  AnchorContext,
  DataEntity,
  EFSMDefinition,
  EntityRepository,
  Snapshot,
} from '../../src/core/anchor/types.js';

function makeAnchor(id: string, name: string = id): Anchor {
  return {
    id,
    name,
    inputEntities: [],
    outputEntity: { type: 'draft_output', mustExist: false, description: '' },
    promptTemplate: '',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
  };
}

function makeEntity(id: string, anchorId: string, type: DataEntity['type'] = 'draft_output'): DataEntity {
  return {
    id,
    type,
    content: '',
    provenance: { anchorId, llm: true },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
  };
}

/** 构造一个记录 output 的 AnchorContext mock */
function makeContextMock(output?: DataEntity): AnchorContext {
  return {
    anchor: makeAnchor('x'),
    sessionId: 's1',
    entities: [],
    inputs: [],
    intermediate: [],
    output,
    roundCount: 0,
    addIntermediate: () => {},
    setOutput: () => {},
    getInputEntities: () => [],
    getIntermediateEntities: () => [],
    getOutput: () => output,
    incrementRound: () => {},
    resetOutput: () => {},
    addEntity: () => {},
  } as unknown as AnchorContext;
}

function makeRepo(initial: DataEntity[] = []): EntityRepository {
  let entities = [...initial];
  return {
    add: (e) => { entities.push(e); },
    update: (e) => {
      const i = entities.findIndex((x) => x.id === e.id);
      if (i >= 0) entities[i] = e; else entities.push(e);
    },
    remove: async (id) => { entities = entities.filter((x) => x.id !== id); },
    findByType: () => [],
    findById: () => undefined,
    findByDependency: () => [],
    getAll: () => entities,
    restore: (list) => { entities = [...list]; },
  };
}

describe('driveEFSM', () => {
  it('drives main path and reaches goal', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2],
      transitions: [{ from: 'a1', to: 'a2', name: 'a1->a2' }],
      start: 'a1',
      goal: {
        description: 'a2 produced output',
        evaluate: (entities) => entities.some((e) => e.provenance?.anchorId === 'a2'),
      },
    };

    const repo = makeRepo();
    const executed: string[] = [];
    const result = await driveEFSM({
      efsm,
      repository: repo,
      snapshots: [],
      executeAnchor: async (anchor) => {
        executed.push(anchor.id);
        const out = makeEntity(`out-${anchor.id}`, anchor.id);
        repo.add(out);
        return makeContextMock(out);
      },
    });

    expect(executed).toEqual(['a1', 'a2']);
    expect(result.goalReached).toBe(true);
    expect(result.lastOutput?.id).toBe('out-a2');
  });

  it('takes candidate bypass transition when main guard fails', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const a3 = makeAnchor('a3'); // 备用绕行目标
    const efsm: EFSMDefinition = {
      anchors: [a1, a2, a3],
      transitions: [
        {
          from: 'a1',
          to: 'a2',
          name: 'main',
          guard: { description: 'always false', evaluate: () => false },
        },
        {
          from: 'a1',
          to: 'a3',
          name: 'bypass',
          guard: { description: 'always true', evaluate: () => true },
        },
      ],
      start: 'a1',
      goal: {
        description: 'reached',
        evaluate: (entities) => entities.some((e) => e.provenance?.anchorId === 'a3'),
      },
    };

    const repo = makeRepo();
    const executed: string[] = [];
    const result = await driveEFSM({
      efsm,
      repository: repo,
      snapshots: [],
      executeAnchor: async (anchor) => {
        executed.push(anchor.id);
        const out = makeEntity(`out-${anchor.id}`, anchor.id);
        repo.add(out);
        return makeContextMock(out);
      },
    });

    // 主路径 guard 失败 → 走 bypass 到 a3，未执行 a2
    expect(executed).toEqual(['a1', 'a3']);
    expect(result.goalReached).toBe(true);
  });

  it('ends at terminal anchor with no outgoing transitions', async () => {
    const a1 = makeAnchor('a1');
    const efsm: EFSMDefinition = {
      anchors: [a1],
      transitions: [],
      start: 'a1',
      goal: {
        description: 'never satisfied',
        evaluate: () => false,
      },
    };

    const repo = makeRepo();
    const result = await driveEFSM({
      efsm,
      repository: repo,
      snapshots: [],
      executeAnchor: async (anchor) => {
        const out = makeEntity(`out-${anchor.id}`, anchor.id);
        repo.add(out);
        return makeContextMock(out);
      },
    });

    expect(result.goalReached).toBe(false);
    expect(result.lastOutput?.id).toBe('out-a1');
  });

  it('rolls back to previous snapshot when executeAnchor fails', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2],
      transitions: [{ from: 'a1', to: 'a2', name: 'a1->a2' }],
      start: 'a1',
      goal: { description: 'never', evaluate: () => false },
    };

    const repo = makeRepo();
    const snapshot: Snapshot = {
      id: 'snap-1',
      anchorId: 'a1',
      sessionId: 's1',
      entities: [makeEntity('pre', 'a1')],
      result: 'success',
      createdAt: Date.now(),
    };
    const restoreSpy = vi.spyOn(repo, 'restore');

    let firstCall = true;
    await expect(
      driveEFSM({
        efsm,
        repository: repo,
        snapshots: [snapshot],
        executeAnchor: async () => {
          if (firstCall) {
            firstCall = false;
            const out = makeEntity('out-a1', 'a1');
            repo.add(out);
            return makeContextMock(out);
          }
          throw new Error('a2 failed');
        },
      }),
    ).rejects.toThrow('a2 failed');

    expect(restoreSpy).toHaveBeenCalledWith(snapshot.entities);
  });

  it('throws when no transition has a passing guard and goal not met', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2],
      transitions: [
        { from: 'a1', to: 'a2', name: 'blocked', guard: { description: 'false', evaluate: () => false } },
      ],
      start: 'a1',
      goal: { description: 'never', evaluate: () => false },
    };

    const repo = makeRepo();
    await expect(
      driveEFSM({
        efsm,
        repository: repo,
        snapshots: [],
        executeAnchor: async (anchor) => {
          const out = makeEntity(`out-${anchor.id}`, anchor.id);
          repo.add(out);
          return makeContextMock(out);
        },
      }),
    ).rejects.toThrow('no transition from "a1" has a passing guard');
  });
});
