/**
 * 工作流引擎测试
 * 验证 WorkflowEngine 的步骤编排、循环、中断和错误传播
 */

import { describe, it, expect } from 'vitest';
import { WorkflowEngine } from './index.js';
import type { WorkflowContext, WorkflowStep } from './types.js';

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
    ...overrides
  };
}

describe('WorkflowEngine', () => {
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

    const engine = new WorkflowEngine();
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

    const engine = new WorkflowEngine();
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

    const engine = new WorkflowEngine();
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

    const engine = new WorkflowEngine();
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

    const engine = new WorkflowEngine();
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

    const engine = new WorkflowEngine({ maxSteps: 3 });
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

    const engine = new WorkflowEngine();
    await engine.execute({ name: 'test', steps }, createContext());

    expect(order).toEqual(['run']);
  });
});
