/**
 * EFSM 状态机驱动器测试
 * 覆盖：主路径执行、goal 达成退出、guard 失败走候选绕行、无 transition 终端、action 失败回退、备用路径
 *
 * 理念 14：transition.action 承载任务操作；createContext 仅构造空 AnchorContext（状态检查点）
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
  Transition,
} from '../../src/core/anchor/types.js';

function makeAnchor(id: string, name: string = id): Anchor {
  return {
    id,
    name,
    inputEntities: [],
    outputEntity: { type: 'draft_output', mustExist: false, description: '' },
  };
}

function makeEntity(
  id: string,
  anchorId: string,
  type: DataEntity['type'] = 'draft_output',
): DataEntity {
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

/**
 * 默认 action（幂等）：在 ctx 上设置 output 并加入仓库
 *
 * 在新模型下，每个 transition.action 会被调用两次：
 * 1. incoming（进入目标锚点时）：执行实际操作
 * 2. outgoing（离开当前锚点时）：仅做状态跳转，应跳过已完成的 output 设置
 * 幂等性保证第二次调用不会重复产出。
 */
async function defaultAction(ctx: AnchorContext): Promise<AnchorContext> {
  if (ctx.getOutput()) {
    return ctx;
  }
  const out = makeEntity(`out-${ctx.anchor.id}`, ctx.anchor.id);
  ctx.setOutput(out);
  ctx.addEntity(out);
  return ctx;
}

/** 创建带 action 的 Transition（默认 action 模拟 inner loop 产出 output） */
function makeTransition(
  from: string,
  to: string,
  action: Transition['action'] = defaultAction,
  guard?: Transition['guard'],
): Transition {
  return {
    from,
    to,
    name: `${from}->${to}`,
    action,
    guard,
    promptTemplate: '',
    availableTools: [],
    maxRounds: 5,
    verifiers: [],
  };
}

/** 简单的 AnchorContext mock（持有 repository 引用，支持 addEntity 写入） */
class MockAnchorContext implements AnchorContext {
  anchor: Anchor;
  sessionId: string = 's1';
  entities: DataEntity[];
  inputs: DataEntity[] = [];
  intermediate: DataEntity[] = [];
  output?: DataEntity;
  userEntity: DataEntity;
  systemStanceEntity: DataEntity;
  roundCount: number = 0;
  abortSignal?: AbortSignal;

  private repository: EntityRepository;

  constructor(anchor: Anchor, repository: EntityRepository) {
    this.anchor = anchor;
    this.repository = repository;
    this.entities = repository.getAll();
    this.userEntity = makeEntity(`user-${anchor.id}`, anchor.id, 'user_input');
    this.systemStanceEntity = makeEntity(`stance-${anchor.id}`, anchor.id, 'system_stance');
  }

  addIntermediate(e: DataEntity): void {
    this.intermediate.push(e);
  }
  setOutput(e: DataEntity): void {
    this.output = e;
  }
  getInputEntities(): DataEntity[] {
    return this.inputs;
  }
  getIntermediateEntities(): DataEntity[] {
    return this.intermediate;
  }
  getOutput(): DataEntity | undefined {
    return this.output;
  }
  incrementRound(): void {
    this.roundCount += 1;
  }
  resetOutput(): void {
    this.output = undefined;
  }
  addEntity(e: DataEntity): void {
    this.repository.add(e);
  }
}

function createMockContext(anchor: Anchor, repository: EntityRepository): AnchorContext {
  return new MockAnchorContext(anchor, repository);
}

function makeRepo(initial: DataEntity[] = []): EntityRepository {
  let entities = [...initial];
  return {
    add: (e) => {
      entities.push(e);
    },
    update: (e) => {
      const i = entities.findIndex((x) => x.id === e.id);
      if (i >= 0) entities[i] = e;
      else entities.push(e);
    },
    remove: async (id) => {
      entities = entities.filter((x) => x.id !== id);
    },
    findByType: () => [],
    findById: () => undefined,
    findByDependency: () => [],
    getAll: () => entities,
    restore: (list) => {
      entities = [...list];
    },
  };
}

describe('driveEFSM', () => {
  it('drives main path and reaches goal', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2],
      transitions: [makeTransition('a1', 'a2')],
      start: 'a1',
      goal: {
        description: 'a2 produced output',
        evaluate: (entities) => entities.some((e) => e.provenance?.anchorId === 'a2'),
      },
    };

    const repo = makeRepo();
    const anchorLog: string[] = [];
    const result = await driveEFSM({
      efsm,
      repository: repo,
      snapshots: [],
      createContext: (anchor) => createMockContext(anchor, repo),
      onAnchorExecuted: (anchorId) => {
        anchorLog.push(anchorId);
      },
    });

    // 新模型：a1（无 incoming）→ outgoing a1->a2 产出 out-a1；
    //        入 a2 后 incoming a1->a2 产出 out-a2，goal 达成。
    expect(anchorLog).toEqual(['a1', 'a2']);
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
        makeTransition('a1', 'a2', async (ctx) => ctx, {
          description: 'always false',
          evaluate: () => false,
        }),
        makeTransition('a1', 'a3', defaultAction, {
          description: 'always true',
          evaluate: () => true,
        }),
      ],
      start: 'a1',
      goal: {
        description: 'a3 produced output',
        evaluate: (entities) => entities.some((e) => e.provenance?.anchorId === 'a3'),
      },
    };

    const repo = makeRepo();
    const anchorLog: string[] = [];
    const result = await driveEFSM({
      efsm,
      repository: repo,
      snapshots: [],
      createContext: (anchor) => createMockContext(anchor, repo),
      onAnchorExecuted: (anchorId) => {
        anchorLog.push(anchorId);
      },
    });

    // 主路径 guard 失败 → 走 bypass 到 a3
    expect(anchorLog).toEqual(['a1', 'a3']);
    expect(result.goalReached).toBe(true);
    expect(result.lastOutput?.id).toBe('out-a3');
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
    const anchorLog: string[] = [];
    const result = await driveEFSM({
      efsm,
      repository: repo,
      snapshots: [],
      createContext: (anchor) => createMockContext(anchor, repo),
      onAnchorExecuted: (anchorId) => {
        anchorLog.push(anchorId);
      },
    });

    // 起始锚点无出边：没有 action 运行；onAnchorExecuted 仍会被调用一次（无 incoming）
    expect(anchorLog).toEqual(['a1']);
    expect(result.goalReached).toBe(false);
    expect(result.lastOutput).toBeUndefined();
  });

  it('rolls back to previous snapshot when outgoing transition action throws', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2],
      transitions: [makeTransition('a1', 'a2', async () => {
        throw new Error('a2 failed');
      })],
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

    await expect(
      driveEFSM({
        efsm,
        repository: repo,
        snapshots: [snapshot],
        createContext: (anchor) => createMockContext(anchor, repo),
      }),
    ).rejects.toThrow('a2 failed');

    expect(restoreSpy).toHaveBeenCalledWith(snapshot.entities);
  });

  it('rolls back to previous snapshot when incoming transition action throws', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2],
      transitions: [
        // a1->a2 是占位（无副作用），但在 a2 入口作为 incoming 抛错
        makeTransition('a1', 'a2', async () => {
          throw new Error('incoming a1->a2 failed');
        }),
      ],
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

    await expect(
      driveEFSM({
        efsm,
        repository: repo,
        snapshots: [snapshot],
        createContext: (anchor) => createMockContext(anchor, repo),
      }),
    ).rejects.toThrow('incoming a1->a2 failed');

    expect(restoreSpy).toHaveBeenCalledWith(snapshot.entities);
  });

  it('throws when no transition has a passing guard and goal not met', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2],
      transitions: [
        makeTransition('a1', 'a2', async (ctx) => ctx, {
          description: 'false',
          evaluate: () => false,
        }),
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
        createContext: (anchor) => createMockContext(anchor, repo),
      }),
    ).rejects.toThrow('no transition from "a1" has a passing guard');
  });

  it('uses alternate sub-EFSM when an anchor fails (理念 6)', async () => {
    const a1 = makeAnchor('a1');
    const a2 = makeAnchor('a2'); // 将失败
    const a3 = makeAnchor('a3');
    const efsm: EFSMDefinition = {
      anchors: [a1, a2, a3],
      transitions: [
        makeTransition('a1', 'a2', defaultAction),
        makeTransition('a2', 'a3', async () => {
          throw new Error('a2 failed');
        }),
      ],
      start: 'a1',
      goal: {
        description: 'a2p produced output (备用路径生效)',
        evaluate: (entities) => entities.some((e) => e.provenance?.anchorId === 'a2p'),
      },
    };

    // 备用子 EFSM：a2p → a3p（绕过失败的 a2）
    const a2p = makeAnchor('a2p');
    const a3p = makeAnchor('a3p');
    const altSub: EFSMDefinition = {
      anchors: [a2p, a3p],
      transitions: [makeTransition('a2p', 'a3p', defaultAction)],
      start: 'a2p',
      goal: { description: 'alt', evaluate: () => false },
    };

    const repo = makeRepo();
    const anchorLog: string[] = [];

    const result = await driveEFSM({
      efsm,
      repository: repo,
      snapshots: [
        {
          id: 'snap-pre',
          anchorId: 'a1',
          sessionId: 's1',
          entities: [makeEntity('pre', 'a1')],
          result: 'success',
          createdAt: Date.now(),
        },
      ],
      createContext: (anchor) => createMockContext(anchor, repo),
      onAnchorExecuted: (anchorId) => {
        anchorLog.push(anchorId);
      },
      onFailureReplan: async () => altSub,
    });

    // 新模型执行顺序：
    // 1. enter a1（无 incoming）→ outgoing a1->a2 产出 out-a1
    // 2. enter a2（incoming a1->a2）→ 产出 out-a2
    // 3. outgoing a2->a3 抛错 → handleFailure → splice 备用子 EFSM
    // 4. enter a2p（备用子 EFSM 起点，incoming a2p->a3p）→ 产出 out-a2p
    // 5. goal "a2p produced output" 已满足 → driveEFSM 返回（不继续到 a3p）
    expect(anchorLog).toContain('a1');
    expect(anchorLog).toContain('a2');
    expect(anchorLog).toContain('a2p');
    // a3 的入边 action 抛错导致 onAnchorExecuted 不会被调用（splice 之前 a3 也没进入过）
    expect(anchorLog).not.toContain('a3');
    // goal 在 a2p 已满足（"a2p produced output"），所以不会继续进入 a3p
    expect(anchorLog).not.toContain('a3p');
    expect(result.usedAlternatePath).toBe(true);
    expect(result.goalReached).toBe(true);
    // 新模型：lastOutput 来自最近一次成功 action 的 ctx.getOutput()；
    // 此处 a2p 入口的 incoming a2p->a3p 刚执行完，ctx.output = out-a2p
    expect(result.lastOutput?.id).toBe('out-a2p');
  });
});
