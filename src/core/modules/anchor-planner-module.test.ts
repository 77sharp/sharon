/**
 * AnchorPlannerModule 测试
 * 断言 plan 返回 EFSMDefinition 结构（anchors + transitions + start + goal）
 */

import { describe, it, expect, vi } from 'vitest';
import { AnchorPlannerModule } from './anchor-planner-module.js';
import type { LlmModule } from './llm-module.js';
import type { DataEntity } from '../anchor/types.js';
import type { ChatCompletionResponse } from '../../types/api.js';

function createEntity(
  partial: Partial<DataEntity> & { id: string; type: DataEntity['type'] },
): DataEntity {
  return {
    content: '',
    provenance: { anchorId: 'anchor-1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

/** 最小 LlmModule mock：chat 返回候选中间实体 JSON */
function createLlmMock(planningResponse: string): LlmModule {
  return {
    name: 'llm',
    initialize: async () => {},
    getClient: () => ({}) as never,
    setDefaultModel: () => {},
    getDefaultModel: () => 'test',
    chat: vi.fn(async () => {
      const resp: ChatCompletionResponse = {
        id: 'r',
        object: 'chat.completion',
        created: 1,
        model: 'test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: planningResponse },
            finishReason: 'stop',
          },
        ],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
      return resp;
    }),
    async *chatStream() {},
    extract: vi.fn(async () => undefined),
  } as unknown as LlmModule;
}

/** 构造一个未初始化的模块并手动注入 LlmModule（绕过 ModuleRegistry） */
function createModule(llm: LlmModule, tools: { name: string; description: string }[]): AnchorPlannerModule {
  const mod = new AnchorPlannerModule();
  // 模拟 initialize：注入 llm 与工具注册表
  // 直接调用内部 initialize 不便（需 ModuleContext），这里通过 plan 前置反射注入
  // 改为：构造一个最小 ModuleContext 并调用 initialize
  const ctx = {
    getModule: (name: string) => {
      if (name === 'llm') return llm;
      if (name === 'tools') {
        return {
          name: 'tools',
          getManager: () => ({
            getAll: () => tools,
          }),
        };
      }
      return undefined;
    },
    hasModule: () => true,
    config: {},
  };
  void mod.initialize?.(ctx as never);
  return mod;
}

describe('AnchorPlannerModule', () => {
  it('returns EFSMDefinition with two anchors for direct transformation (理念5: 状态流转)', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      { name: 'generate_final_output', description: 'Generate final_output from user_input' },
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const efsm = await mod.plan(start, goal);

    // 理念 5：单锚点拆分为起始锚点(1a) + 结果锚点(1b)，保证状态流转
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.start).toBe(efsm.anchors[0].id);
    expect(efsm.transitions).toHaveLength(1);
    expect(efsm.transitions[0].from).toBe(efsm.anchors[0].id);
    expect(efsm.transitions[0].to).toBe(efsm.anchors[1].id);
    expect(efsm.goal).toBeDefined();
    expect(typeof efsm.goal.evaluate).toBe('function');
    // goal 检查终端锚点(1b)的 output（transition action 用 1b 的 context 执行）
    const out: DataEntity = {
      id: 'o1',
      type: 'draft_output',
      content: 'hi',
      provenance: { anchorId: efsm.anchors[1].id, llm: true },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: '',
    };
    expect(efsm.goal.evaluate([out])).toBe(true);
  });

  it('returns multi-anchor EFSM with transitions linking anchors', async () => {
    // 适配双规划器流程：中间实体需通过 ImportanceScorer 阈值（0.4）。
    // tool_result（0.5）可过阈；intermediate_data（0.3）会被过滤后回退到内禀能力。
    const llm = createLlmMock(
      '[{"type":"tool_result","description":"xml_doc"}]',
    );
    const mod = createModule(llm, [
      { name: 'docx_to_xml', description: 'Convert a docx_file into an xml_doc representation' },
      { name: 'xml_to_outline', description: 'Convert an xml_doc into an outline_file' },
    ]);

    const start = createEntity({ id: 'docx', type: 'file', summary: 'docx_file' });
    const goal = createEntity({ id: 'outline', type: 'file', summary: 'outline_file' });

    const efsm = await mod.plan(start, goal);

    expect(efsm.anchors.length).toBeGreaterThanOrEqual(2);
    expect(efsm.transitions.length).toBe(efsm.anchors.length - 1);
    // 链式：每个 transition.to 是下一个 anchor
    for (let i = 0; i < efsm.transitions.length; i++) {
      expect(efsm.transitions[i].from).toBe(efsm.anchors[i].id);
      expect(efsm.transitions[i].to).toBe(efsm.anchors[i + 1].id);
      expect(efsm.transitions[i].guard).toBeDefined();
    }
    expect(efsm.start).toBe(efsm.anchors[0].id);
  });

  it('replan returns an alternate sub-EFSM from failed anchor requirements', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      { name: 'generate_final_output', description: 'Generate final_output from user_input' },
    ]);
    const failedAnchor = {
      id: 'a-failed',
      name: 'failed',
      inputEntities: [{ type: 'user_input', mustExist: true, description: 'user input' }],
    };
    const failedTransition = {
      from: 'prev',
      to: 'a-failed',
      name: 'prev->a-failed',
      action: async (ctx: unknown) => ctx,
      inputEntity: { type: 'user_input', mustExist: true, description: 'user input' },
      outputEntity: { type: 'final_output', mustExist: false, description: 'final output' },
      promptTemplate: '',
      availableTools: [],
      maxRounds: 5,
      verifiers: [],
    };
    const altSub = await mod.replan(failedAnchor as never, [failedAnchor.id], undefined, failedTransition as never);
    expect(altSub.anchors.length).toBeGreaterThanOrEqual(1);
    expect(altSub.start).toBe(altSub.anchors[0].id);
    expect(altSub.goal).toBeDefined();
  });
});
