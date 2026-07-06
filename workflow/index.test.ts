/**
 * 步骤执行器测试
 * 验证 StepExecutor 的步骤编排、循环、中断和错误传播
 */

import { describe, it, expect } from 'vitest';
import { StepExecutor } from './index.js';
import type { WorkflowContext, WorkflowStep } from './types.js';
import type { DataEntity, EntityRepository, Snapshot } from '../src/core/anchor/types.js';

function createContext(overrides?: Partial<WorkflowContext>): WorkflowContext {
  return {
    userInput: 'test',
    messages: [],
    sessionMessages: [],
    finalResponse: null,
    roundCount: 0,
    maxRounds: 10,
    hasToolCalls: false,
    isStreaming: false,
    abortSignal: undefined,
    getModule: () => undefined,
    metadata: {},
    snapshots: [],
    ...overrides
  };
}

function createMockRepository(initial: DataEntity[] = []): EntityRepository {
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

describe('StepExecutor', () => {
  it('should execute steps in order', async () => {
    const order: string[] = [];
    const steps: WorkflowStep[] = [
      {
        name: 'step-a',
        execute: async () => {
          order.push('a');
          return { action: 'continue' };
        }
      },
      {
        name: 'step-b',
        execute: async () => {
          order.push('b');
          return { action: 'continue' };
        }
      }
    ];

    const engine = new StepExecutor();
    await engine.execute({ name: 'test', steps }, createContext());

    expect(order).toEqual(['a', 'b']);
  });

  it('should stop on break action', async () => {
    const order: string[] = [];
    const steps: WorkflowStep[] = [
      {
        name: 'step-a',
        execute: async () => {
          order.push('a');
          return { action: 'break' };
        }
      },
      {
        name: 'step-b',
        execute: async () => {
          order.push('b');
          return { action: 'continue' };
        }
      }
    ];

    const engine = new StepExecutor();
    await engine.execute({ name: 'test', steps }, createContext());

    expect(order).toEqual(['a']);
  });

  it('should loop to target step', async () => {
    const order: string[] = [];
    const steps: WorkflowStep[] = [
      {
        name: 'build',
        execute: async (ctx) => {
          order.push('build');
          ctx.roundCount++;
          return { action: 'continue' };
        }
      },
      {
        name: 'execute',
        execute: async (ctx) => {
          order.push('execute');
          if (ctx.roundCount < 2) {
            return { action: 'loop', targetStep: 'build' };
          }
          return { action: 'continue' };
        }
      }
    ];

    const engine = new StepExecutor();
    const ctx = createContext();
    await engine.execute({ name: 'test', steps }, ctx);

    expect(order).toEqual(['build', 'execute', 'build', 'execute']);
    expect(ctx.roundCount).toBe(2);
  });

  it('should throw when step execution fails', async () => {
    const steps: WorkflowStep[] = [
      {
        name: 'fail',
        execute: async () => {
          throw new Error('step failed');
        }
      }
    ];

    const engine = new StepExecutor();
    await expect(
      engine.execute({ name: 'test', steps }, createContext())
    ).rejects.toThrow('step failed');
  });

  it('should respect abort signal', async () => {
    const order: string[] = [];
    const controller = new AbortController();
    const steps: WorkflowStep[] = [
      {
        name: 'step-a',
        execute: async () => {
          order.push('a');
          controller.abort();
          return { action: 'continue' };
        }
      },
      {
        name: 'step-b',
        execute: async () => {
          order.push('b');
          return { action: 'continue' };
        }
      }
    ];

    const engine = new StepExecutor();
    await engine.execute(
      { name: 'test', steps },
      createContext({ abortSignal: controller.signal })
    );

    expect(order).toEqual(['a']);
  });

  it('should stop at maxSteps to prevent infinite loops', async () => {
    let count = 0;
    const steps: WorkflowStep[] = [
      {
        name: 'loop',
        execute: async () => {
          count++;
          return { action: 'loop', targetStep: 'loop' };
        }
      }
    ];

    const engine = new StepExecutor({ maxSteps: 3 });
    await engine.execute({ name: 'test', steps }, createContext());

    expect(count).toBe(3);
  });

  it('should skip steps when condition is false', async () => {
    const order: string[] = [];
    const steps: WorkflowStep[] = [
      {
        name: 'skip',
        condition: () => false,
        execute: async () => {
          order.push('skip');
          return { action: 'continue' };
        }
      },
      {
        name: 'run',
        execute: async () => {
          order.push('run');
          return { action: 'continue' };
        }
      }
    ];

    const engine = new StepExecutor();
    await engine.execute({ name: 'test', steps }, createContext());

    expect(order).toEqual(['run']);
  });

  it('should rollback to previous snapshot and restore entities', async () => {
    const entity1: DataEntity = {
      id: 'e1', type: 'user_input', content: 'hello',
      provenance: { anchorId: 'a1' }, verified: true,
      dependencies: [], createdAt: Date.now(), summary: '',
    };
    const entity2: DataEntity = {
      id: 'e2', type: 'draft_output', content: 'draft',
      provenance: { anchorId: 'a1' }, verified: true,
      dependencies: [], createdAt: Date.now(), summary: '',
    };

    const repo = createMockRepository([entity1]);
    const snapshot: Snapshot = {
      id: 'snap-1', anchorId: 'a1', sessionId: 's1',
      entities: [entity1], result: 'success', createdAt: Date.now(),
    };

    let rolledBack = false;
    const steps: WorkflowStep[] = [
      {
        name: 'mutate',
        execute: async (ctx) => {
          if (!rolledBack) {
            ctx.entityRepository?.add(entity2);
            rolledBack = true;
            return { action: 'rollback', target: 'previous' };
          }
          return { action: 'continue' };
        }
      },
      {
        name: 'verify',
        execute: async (ctx) => {
          expect(ctx.entityRepository?.getAll()).toHaveLength(1);
          expect(ctx.entityRepository?.getAll()[0].id).toBe('e1');
          return { action: 'break' };
        }
      }
    ];

    const engine = new StepExecutor();
    const ctx = createContext({ entityRepository: repo, snapshots: [snapshot] });
    await engine.execute({ name: 'test', steps }, ctx);

    expect(ctx.snapshots).toHaveLength(0);
  });

  it('should throw when rollback has no snapshot', async () => {
    const steps: WorkflowStep[] = [
      {
        name: 'rollback',
        execute: async () => ({ action: 'rollback', target: 'previous' })
      }
    ];

    const engine = new StepExecutor();
    await expect(
      engine.execute({ name: 'test', steps }, createContext())
    ).rejects.toThrow('Rollback requested but no snapshot found');
  });
});
