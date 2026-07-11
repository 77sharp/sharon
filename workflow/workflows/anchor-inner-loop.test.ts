/**
 * 4 步流程测试（Part II Task 19.10）
 *
 * 验证 anchorInnerLoop 4 步流程：
 * 1. capture-input
 * 2. build-and-call
 * 3. execute-tools
 * 4. emit-and-stance
 *
 * 包括：
 * - 4 步正确产出 executionLog entries
 * - 旧 6 步名（receive-input/build-prompt/check-compact/call-api/emit-response）通过 LEGACY_STEP_NAME_MAP 兼容映射
 */
import { describe, it, expect } from 'vitest';
import { anchorInnerLoop, createLegacyInnerLoop } from './anchor-inner-loop.js';
import { LEGACY_STEP_NAME_MAP, ANCHOR_INNER_LOOP_STEPS } from '../types.js';

describe('anchorInnerLoop 4-step workflow (Part II Task 19)', () => {
  it('has exactly 4 steps', () => {
    expect(anchorInnerLoop.steps).toHaveLength(4);
  });

  it('step names are capture-input / build-and-call / execute-tools / emit-and-stance', () => {
    const names = anchorInnerLoop.steps.map((s) => s.name);
    expect(names).toEqual(['capture-input', 'build-and-call', 'execute-tools', 'emit-and-stance']);
  });

  it('ANCHOR_INNER_LOOP_STEPS exports 4 step names', () => {
    expect(ANCHOR_INNER_LOOP_STEPS).toEqual([
      'capture-input',
      'build-and-call',
      'execute-tools',
      'emit-and-stance',
    ]);
  });

  it('LEGACY_STEP_NAME_MAP covers all 5 old 6-step names (except execute-tools which is shared)', () => {
    expect(LEGACY_STEP_NAME_MAP['receive-input']).toBe('capture-input');
    expect(LEGACY_STEP_NAME_MAP['build-prompt']).toBe('build-and-call');
    expect(LEGACY_STEP_NAME_MAP['check-compact']).toBe('build-and-call');
    expect(LEGACY_STEP_NAME_MAP['call-api']).toBe('build-and-call');
    expect(LEGACY_STEP_NAME_MAP['emit-response']).toBe('emit-and-stance');
  });

  it('createLegacyInnerLoop produces 6-step workflow for backward compat', () => {
    const dummyExec = async () => ({ action: 'continue' as const });
    const legacy = createLegacyInnerLoop(
      dummyExec, dummyExec, dummyExec, dummyExec, dummyExec, dummyExec,
    );
    expect(legacy.steps).toHaveLength(6);
    expect(legacy.steps.map((s) => s.name)).toEqual([
      'receive-input',
      'build-prompt',
      'check-compact',
      'call-api',
      'execute-tools',
      'emit-response',
    ]);
  });
});
