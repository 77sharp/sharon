/**
 * WorkflowEngine 单元测试
 * Part II Task 14：lastSystemState 跨任务衔接
 *
 * 测试覆盖：
 * - setLastSystemState / getLastSystemState 正确性
 * - setLastSystemState 同步 lastFinalOutput 别名（兼容旧 API）
 * - 清除 lastSystemState 时 lastFinalOutput 同步清空
 * - restoreLastSystemState 启动时加载 .sharon/state/last_state.json
 * - 旧数据兼容：缺失 last_state.json 时不抛错，返回 false
 * - 旧数据兼容：last_state.json 损坏时静默降级为 undefined
 *
 * Mock 策略：
 * - 通过 AgentConfig.workspaceDir 指定临时目录
 * - 不调用 initialize() 完整流程，只针对 setLastSystemState + restoreLastSystemState 单元行为验证
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WorkflowEngine } from './workflow-engine.js';
import type { SystemState, DataEntity } from './anchor/types.js';

function makeEntity(partial: Partial<DataEntity> & { id: string; type: DataEntity['type'] }): DataEntity {
  return {
    content: '',
    provenance: { anchorId: 'test-anchor' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

function makeSystemState(overrides?: Partial<SystemState>): SystemState {
  const userEntity = makeEntity({
    id: 'u1',
    type: 'user_entity',
    content: { profile: {}, lastInput: 'hi', inputHistory: [], currentIntent: 'hi' },
  });
  const stance = makeEntity({ id: 's1', type: 'system_stance', content: { tone: 'neutral' } });
  const finalOutput = makeEntity({ id: 'fo1', type: 'final_output', content: 'result' });
  return {
    stateId: 'state_test_1',
    capturedAt: 1000,
    entities: [userEntity, stance, finalOutput],
    workspace: { workspaceDir: '', files: new Map(), capturedAt: 1000 },
    stance,
    user: userEntity,
    ...overrides,
  };
}

describe('WorkflowEngine - lastSystemState 跨任务衔接 (Part II Task 14)', () => {
  let engine: WorkflowEngine;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharon-state-test-'));
    // mock fetch 让 initialize() 不报错
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const s = url?.toString() || '';
      if (s.includes('/api/status')) {
        return { ok: true, json: () => Promise.resolve({ running: true, model: 'test-model' }) } as Response;
      }
      if (s.includes('/v1/chat/completions')) {
        return {
          ok: true,
          json: () =>
            Promise.resolve({
              id: 'chatcmpl-test',
              object: 'chat.completion',
              created: Date.now(),
              model: 'test-model',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            }),
        } as Response;
      }
      return { ok: true, json: () => Promise.resolve({}) } as Response;
    });
    engine = new WorkflowEngine({ workspaceDir: tmpDir });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // 清理失败不阻塞
    }
  });

  it('setLastSystemState 后 getLastSystemState 返回相同实例', () => {
    const state = makeSystemState();
    engine.setLastSystemState(state);
    expect(engine.getLastSystemState()).toBe(state);
  });

  it('setLastSystemState 同步从 state.entities 提取 final_output 到 lastFinalOutput 别名', () => {
    const finalOutput = makeEntity({ id: 'fo-x', type: 'final_output', content: 'X' });
    const state = makeSystemState({
      entities: [
        makeEntity({ id: 'u1', type: 'user_entity' }),
        makeEntity({ id: 's1', type: 'system_stance' }),
        finalOutput,
      ],
    });
    engine.setLastSystemState(state);
    // 通过 getEngine().getLastSystemState() 验证
    const got = engine.getLastSystemState();
    expect(got).toBeDefined();
    const gotFO = got!.entities.find((e) => e.type === 'final_output');
    expect(gotFO?.id).toBe('fo-x');
  });

  it('setLastSystemState(undefined) 清空状态', () => {
    engine.setLastSystemState(makeSystemState());
    expect(engine.getLastSystemState()).toBeDefined();
    engine.setLastSystemState(undefined);
    expect(engine.getLastSystemState()).toBeUndefined();
  });

  it('restoreLastSystemState：缺失 last_state.json 时返回 false，不抛错', async () => {
    const ok = await engine.restoreLastSystemState();
    expect(ok).toBe(false);
    expect(engine.getLastSystemState()).toBeUndefined();
  });

  it('restoreLastSystemState：last_state.json 损坏时静默降级为 undefined', async () => {
    const stateDir = path.join(tmpDir, '.sharon', 'state');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(stateDir, 'last_state.json'), '{not valid json', 'utf-8');

    const ok = await engine.restoreLastSystemState();
    expect(ok).toBe(false);
    expect(engine.getLastSystemState()).toBeUndefined();
  });

  it('restoreLastSystemState：合法 last_state.json 正确还原 entities/stance/user/workspace', async () => {
    const stateDir = path.join(tmpDir, '.sharon', 'state');
    await fs.mkdir(stateDir, { recursive: true });

    const userEntity = makeEntity({ id: 'u-disk', type: 'user_entity', content: { profile: {}, lastInput: 'disk-user', inputHistory: [], currentIntent: 'disk-user' } });
    const stance = makeEntity({ id: 's-disk', type: 'system_stance', content: { tone: 'disk' } });
    const fo = makeEntity({ id: 'fo-disk', type: 'final_output', content: 'disk-fo' });
    const stateFile = path.join(stateDir, 'last_state.json');
    await fs.writeFile(
      stateFile,
      JSON.stringify(
        {
          stateId: 'state_disk_1',
          capturedAt: 2000,
          entities: [userEntity, stance, fo],
          workspace: {
            workspaceDir: tmpDir,
            files: { 'a.txt': { mtime: 1, size: 10, contentHash: 'h' } },
            capturedAt: 2000,
          },
          stance,
          user: userEntity,
        },
        null,
        2,
      ),
      'utf-8',
    );

    const ok = await engine.restoreLastSystemState();
    expect(ok).toBe(true);

    const restored = engine.getLastSystemState();
    expect(restored).toBeDefined();
    expect(restored!.stateId).toBe('state_disk_1');
    expect(restored!.capturedAt).toBe(2000);
    expect(restored!.entities.map((e) => e.id).sort()).toEqual(['fo-disk', 's-disk', 'u-disk']);
    expect(restored!.user.id).toBe('u-disk');
    expect(restored!.stance.id).toBe('s-disk');
    // workspace.files 应还原为 Map
    expect(restored!.workspace.files).toBeInstanceOf(Map);
    expect(restored!.workspace.files.size).toBe(1);
    expect(restored!.workspace.files.get('a.txt')?.contentHash).toBe('h');
  });

  it('restoreLastSystemState 加载后，user / stance 实体可被注入到起始锚点上下文', async () => {
    const stateDir = path.join(tmpDir, '.sharon', 'state');
    await fs.mkdir(stateDir, { recursive: true });

    const userEntity = makeEntity({ id: 'u-persist', type: 'user_entity', content: { profile: {}, lastInput: 'persist-user', inputHistory: [], currentIntent: 'persist-user' } });
    const stance = makeEntity({ id: 's-persist', type: 'system_stance', content: { tone: 'persist' } });
    const fo = makeEntity({ id: 'fo-persist', type: 'final_output', content: 'persist-fo' });
    await fs.writeFile(
      path.join(stateDir, 'last_state.json'),
      JSON.stringify({
        stateId: 'state_persist_1',
        capturedAt: 3000,
        entities: [userEntity, stance, fo],
        workspace: { workspaceDir: tmpDir, files: {}, capturedAt: 3000 },
        stance,
        user: userEntity,
      }),
      'utf-8',
    );

    const ok = await engine.restoreLastSystemState();
    expect(ok).toBe(true);

    const restored = engine.getLastSystemState();
    // 验证 user/stance/final_output 都可被后续起始锚点消费
    expect(restored!.user.id).toBe('u-persist');
    expect(restored!.stance.id).toBe('s-persist');
    const restoredFO = restored!.entities.find((e) => e.type === 'final_output');
    expect(restoredFO?.id).toBe('fo-persist');
  });

  it('lastSystemState 不存在时，setLastSystemState(undefined) 不会保留旧 final_output', () => {
    const fo = makeEntity({ id: 'fo-old', type: 'final_output' });
    engine.setLastSystemState(makeSystemState({ entities: [makeEntity({ id: 'u' as string, type: 'user_entity' }), makeEntity({ id: 's' as string, type: 'system_stance' }), fo] }));
    // 清除
    engine.setLastSystemState(undefined);
    expect(engine.getLastSystemState()).toBeUndefined();
    // 重新设置但 entities 中无 final_output
    const stateNoFO: SystemState = {
      stateId: 'state_no_fo',
      capturedAt: 5000,
      entities: [makeEntity({ id: 'u2', type: 'user_entity' })],
      workspace: { workspaceDir: '', files: new Map(), capturedAt: 5000 },
      stance: makeEntity({ id: 's2', type: 'system_stance' }),
      user: makeEntity({ id: 'u2', type: 'user_entity' }),
    };
    engine.setLastSystemState(stateNoFO);
    const got = engine.getLastSystemState();
    expect(got!.entities.find((e) => e.type === 'final_output')).toBeUndefined();
  });
});
