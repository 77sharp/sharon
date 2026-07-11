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
 * 理念14：transition.action 用目标锚点的 context 执行，
 * 产出 output（provenance = 目标锚点 id）。
 * 幂等性保证重复调用不会重复产出。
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
    inputEntity: { type: 'intermediate_data', mustExist: true, description: 'transition input' },
    outputEntity: { type: 'draft_output', mustExist: false, description: 'transition output' },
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

    // 理念14：a1（状态检查点）→ outgoing a1->a2 用 a2 的 context 执行 action 产出 out-a2；
    //        入 a2 后 goal 已满足 → 返回。onAnchorExecuted 仅对 a2 调用。
    expect(anchorLog).toEqual(['a2']);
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

    // 理念14：起始锚点评估 guard → a1->a2 guard false, a1->a3 guard true → 走 bypass 到 a3
    // action 用 a3 的 context 执行 → out-a3 → onAnchorExecuted 仅对 a3 调用
    expect(anchorLog).toEqual(['a3']);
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

    // 理念14：起始锚点无出边 → 无 action 执行 → onAnchorExecuted 不被调用
    expect(anchorLog).toEqual([]);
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
        description: 'a3p produced output (备用路径生效)',
        evaluate: (entities) => entities.some((e) => e.provenance?.anchorId === 'a3p'),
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

    // 理念14 执行顺序：
    // 1. enter a1（状态检查点）→ outgoing a1->a2 用 a2 context 执行 action → out-a2 → onAnchorExecuted(a2) → a2
    // 2. enter a2（状态检查点）→ outgoing a2->a3 用 a3 context 执行 action → 抛错 → handleFailure → splice 备用子 EFSM
    // 3. enter a2p（状态检查点）→ outgoing a2p->a3p 用 a3p context 执行 action → out-a3p → onAnchorExecuted(a3p) → a3p
    // 4. enter a3p → goal "a3p produced output" 已满足 → 返回
    expect(anchorLog).toContain('a2');
    expect(anchorLog).toContain('a3p');
    // a3 的 action 抛错导致 onAnchorExecuted 不会被调用
    expect(anchorLog).not.toContain('a3');
    expect(result.usedAlternatePath).toBe(true);
    expect(result.goalReached).toBe(true);
    // lastOutput 来自 a3p 的 context（transition a2p->a3p 的 action 产出 out-a3p）
    expect(result.lastOutput?.id).toBe('out-a3p');
  });

  it('executes multi-anchor linear chain in order (理念 17: 从端点依次执行)', async () => {
    // 模拟 DFS in-order 规划树：1a → 5a → 4a → 5b → 1b
    // assembleEFSM 在 entries 前插入 1a，transitions 为线性链
    const a1 = makeAnchor('a1', '1a: start');
    const a5a = makeAnchor('a5a', '5a');
    const a4a = makeAnchor('a4a', '4a');
    const a5b = makeAnchor('a5b', '5b');
    const a1b = makeAnchor('a1b', '1b: goal');
    const efsm: EFSMDefinition = {
      anchors: [a1, a5a, a4a, a5b, a1b],
      transitions: [
        makeTransition('a1', 'a5a'),  // 起始锚点 guard always true
        makeTransition('a5a', 'a4a'),
        makeTransition('a4a', 'a5b'),
        makeTransition('a5b', 'a1b'),
      ],
      start: 'a1',
      goal: {
        description: 'a1b produced output',
        evaluate: (entities) => entities.some((e) => e.provenance?.anchorId === 'a1b'),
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

    // 理念 17：从端点(1a)依次执行所有已确认路径
    // onAnchorExecuted 按目标锚点完成顺序记录：
    // a1 是状态检查点（无 action）→ 不记录
    // a5a, a4a, a5b, a1b 依次完成 action → 按顺序记录
    expect(anchorLog).toEqual(['a5a', 'a4a', 'a5b', 'a1b']);
    expect(result.goalReached).toBe(true);
    expect(result.lastOutput?.id).toBe('out-a1b');
  });
});
