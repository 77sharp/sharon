/**
 * StanceModule 测试
 * 覆盖：默认指令式注入（llm=false 诚实标记）、可选 LLM 模式、stance 格式化
 */

import { describe, it, expect, vi } from 'vitest';
import { StanceModule } from './stance-module.js';
import type { DataEntity } from '../anchor/types.js';

function makeDraft(content: string): DataEntity {
  return {
    id: 'd1',
    type: 'draft_output',
    content,
    provenance: { anchorId: 'a1', llm: true },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
  };
}

function makeStance(content: unknown): DataEntity {
  return {
    id: 's1',
    type: 'system_stance',
    content,
    provenance: { anchorId: 'a1' },
    verified: true,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
  };
}

function makeModule(): StanceModule {
  const mod = new StanceModule();
  const ctx = {
    getModule: () => undefined, // 无 LlmModule → 指令式
    hasModule: () => false,
    config: {},
  };
  void mod.initialize?.(ctx as never);
  return mod;
}

describe('StanceModule', () => {
  it('injects stance directive and marks llm=false (no fake flag)', async () => {
    const mod = makeModule();
    const draft = makeDraft('Hello world');
    const stance = makeStance({ tone: 'friendly' });

    const result = await mod.apply(draft, stance);

    expect(result.type).toBe('final_output');
    expect(result.content).toContain('[tone: friendly]');
    expect(result.content).toContain('Hello world');
    expect(result.provenance.llm).toBe(false); // 诚实标记，非 true
  });

  it('returns draft unchanged when stance is empty', async () => {
    const mod = makeModule();
    const draft = makeDraft('plain');
    const stance = makeStance({});

    const result = await mod.apply(draft, stance);
    expect(result.content).toBe('plain');
    expect(result.provenance.llm).toBe(false);
  });

  it('uses LLM when useLlm=true and LlmModule available', async () => {
    const mod = new StanceModule();
    const llm = {
      name: 'llm',
      initialize: async () => {},
      chat: vi.fn(async () => ({
        choices: [{ index: 0, message: { role: 'assistant', content: 'Rewritten friendly text' }, finishReason: 'stop' }],
      })),
    };
    const ctx = {
      getModule: (name: string) => (name === 'llm' ? llm : undefined),
      hasModule: (name: string) => name === 'llm',
      config: {},
    };
    void mod.initialize?.(ctx as never);
    mod.setUseLlm(true);

    const result = await mod.apply(makeDraft('Hello'), makeStance({ tone: 'friendly' }));
    expect(result.content).toBe('Rewritten friendly text');
    expect(result.provenance.llm).toBe(true); // 真实 LLM 调用
    expect(llm.chat).toHaveBeenCalled();
  });

  it('rejects wrong entity types', async () => {
    const mod = makeModule();
    await expect(mod.apply(makeDraft('x'), makeDraft('y') as never)).rejects.toThrow('system_stance');
  });
});
