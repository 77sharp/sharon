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
function createModule(llm: LlmModule, tools: { name: string; description: string; kind?: 'tool' | 'intrinsic'; produces?: string[]; consumes?: string[] }[]): AnchorPlannerModule {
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

  // ====================================================================
  // Part II Task 22 治本 A + B + C：planner 段数预算
  //   A: maxDepth 从 3 降到 2（理论最坏段数 1+2*2=5，与 maxSegments 对齐）
  //   B: suggestIntermediateEntities prompt 注入剩余段数（SEGMENT BUDGET）
  //   C: 段数预估 + 超限直接 fallback（不调 LLM）
  // ====================================================================

  it('治本 A：maxDepth 降到 2 时，最坏段数被约束到 5 (1+2*2)', async () => {
    // 模拟 LLM 持续建议拆段（每次都给一个 tool_result 中间锚点）
    // 在 maxDepth=3 时会撑到 7+ 段；maxDepth=2 时被约束到 5 段。
    const llm = createLlmMock(
      '[{"type":"tool_result","description":"intermediate step"}]',
    );
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      { name: 'web_fetch', description: 'Fetch a URL', kind: 'tool' },
      { name: 'generate_final_output', description: 'intrinsic', kind: 'intrinsic' },
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: 'task' });
    const goal = createEntity({ id: 'f1', type: 'final_output', summary: 'answer' });

    const efsm = await mod.plan(start, goal);

    // 起始锚点(1a) + 至多 4 段规划 = 至多 5 锚点
    expect(efsm.anchors.length).toBeLessThanOrEqual(5);
    // 验证 maxDepth 不会导致无限拆段
    expect(efsm.transitions.length).toBeLessThanOrEqual(4);
  });

  it('治本 B：suggestIntermediateEntities prompt 注入剩余段数（SEGMENT BUDGET）', async () => {
    // 累积所有 chat 调用，验证至少一次包含 SEGMENT BUDGET
    const allPrompts: string[] = [];
    const llm = {
      name: 'llm',
      initialize: async () => {},
      getClient: () => ({}) as never,
      setDefaultModel: () => {},
      getDefaultModel: () => 'test',
      chat: vi.fn(async (req: { messages: Array<{ role: string; content: string }> }) => {
        allPrompts.push(req.messages[0]?.content ?? '');
        return {
          id: 'r', object: 'chat.completion', created: 1, model: 'test',
          choices: [{ index: 0, message: { role: 'assistant', content: '[]' }, finishReason: 'stop' }],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      }),
      async *chatStream() {},
      extract: vi.fn(async () => undefined),
    } as unknown as LlmModule;

    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      { name: 'generate_final_output', description: 'intrinsic', kind: 'intrinsic' },
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input' });
    const goal = createEntity({ id: 'f1', type: 'final_output' });

    await mod.plan(start, goal);

    // 治本 B：验证 suggestIntermediateEntities 收到的 prompt 包含 SEGMENT BUDGET
    // （不是 selectTools 的 prompt —— selectTools 是工具选择提示，不含段数预算）
    const suggestPrompt = allPrompts.find((p) => p.includes('planning assistant') && p.includes('intermediate entity'));
    expect(suggestPrompt).toBeDefined();
    expect(suggestPrompt).toContain('SEGMENT BUDGET');
    expect(suggestPrompt).toMatch(/used 0 of 5 segments/);
  });

  it('治本 C：段数超限时 suggestIntermediateEntities 不调 LLM 直接返回空', async () => {
    // 模拟 LLM 持续建议拆段 + 验证：第二轮后 segmentCount 已用完，
    // 第三次调用 LLM 时，治本 C 应在调用前直接返回 []，避免继续拆段。
    let callCount = 0;
    const llm = {
      name: 'llm',
      initialize: async () => {},
      getClient: () => ({}) as never,
      setDefaultModel: () => {},
      getDefaultModel: () => 'test',
      chat: vi.fn(async () => {
        callCount++;
        // 每次都建议继续拆段
        return {
          id: 'r', object: 'chat.completion', created: 1, model: 'test',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '[{"type":"tool_result","description":"x"}]' },
            finishReason: 'stop',
          }],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      }),
      async *chatStream() {},
      extract: vi.fn(async () => undefined),
    } as unknown as LlmModule;

    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      { name: 'web_fetch', description: 'Fetch a URL', kind: 'tool' },
      { name: 'generate_final_output', description: 'intrinsic', kind: 'intrinsic' },
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input' });
    const goal = createEntity({ id: 'f1', type: 'final_output' });

    const efsm = await mod.plan(start, goal);

    // 治本 C：超限后直接 fallback，不再调 LLM
    // 由于 maxDepth=2 + 段数预估，实际调 LLM 次数应该被严格控制
    expect(efsm.anchors.length).toBeLessThanOrEqual(5);
    // LLM 调用次数 ≤ maxSegments（每个锚点最多调 1 次）
    expect(callCount).toBeLessThanOrEqual(5);
  });

  it('治本 C：段数预估在递归深处直接走 fallback（不调 LLM）', async () => {
    // 验证：即使 LLM 持续建议拆段，深层递归会被段数预估拦截
    // maxDepth=2 时，depth=2 处的 worstCaseAdditionalSegments = 1，
    // 配合已用段数会超过 maxSegments 时直接走 fallback
    let callCount = 0;
    const llm = {
      name: 'llm',
      initialize: async () => {},
      getClient: () => ({}) as never,
      setDefaultModel: () => {},
      getDefaultModel: () => 'test',
      chat: vi.fn(async () => {
        callCount++;
        return {
          id: 'r', object: 'chat.completion', created: 1, model: 'test',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '[{"type":"tool_result","description":"x"}]' },
            finishReason: 'stop',
          }],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      }),
      async *chatStream() {},
      extract: vi.fn(async () => undefined),
    } as unknown as LlmModule;

    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      { name: 'generate_final_output', description: 'intrinsic', kind: 'intrinsic' },
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input' });
    const goal = createEntity({ id: 'f1', type: 'final_output' });

    const efsm = await mod.plan(start, goal);

    // 验证最终 EFSM 段数被约束
    expect(efsm.anchors.length).toBeLessThanOrEqual(5);
    // LLM 调用次数应被严格控制（治本 C 拦截）
    expect(callCount).toBeLessThanOrEqual(6); // maxSegments + 1 容差
  });
});

/**
 * planMultiEntity 集成测试（理念 9 治本：StateDiff 拆 3 维）
 */
describe('AnchorPlannerModule.planMultiEntity', () => {
  it('基础场景：0a 多实体 → 0b 多实体，生成 EFSM 含 modification + addition 锚点', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      // modification: user_entity → expected_user_entity
      { name: 'advance_user_state', description: 'Advance user state', produces: ['user_entity'], consumes: ['user_input'] },
      // addition: → draft_output
      { name: 'generate_draft', description: 'Generate draft_output from user_input', produces: ['draft_output'], consumes: ['user_input'] },
    ]);

    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: '查天气', summary: 'user input' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'ask weather' }, summary: 'user state' }),
      createEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' }, summary: 'system tone' }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: '查天气', summary: 'user input' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'weather answered' }, summary: 'user state' }),
      createEntity({ id: 's1', type: 'system_stance', content: { tone: 'friendly' }, summary: 'system tone' }),
      createEntity({ id: 'g1', type: 'draft_output', content: 'reply text', summary: 'reply text' }),
    ];

    const { efsm, planResult } = await mod.planMultiEntity(startEntities, goalEntities);

    // EFSM 结构正确
    expect(efsm.anchors.length).toBeGreaterThan(0);
    expect(efsm.transitions.length).toBe(efsm.anchors.length - 1);
    expect(efsm.start).toBe(efsm.anchors[0].id);

    // StateDiff 分类正确
    expect(planResult.stateDiffResult.stateDiff.modifications.length).toBeGreaterThanOrEqual(1);
    expect(planResult.stateDiffResult.stateDiff.additions.length).toBe(1);
    expect(planResult.stateDiffResult.stateDiff.additions[0].type).toBe('draft_output');

    // 全部有工具覆盖
    expect(planResult.uncovered.additions).toHaveLength(0);
  });

  it('unchanged 全部：回退到 plan() 单对', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      { name: 'generate_final_output', description: 'Generate final_output from user_input' },
    ]);

    const entities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { x: 1 } }),
    ];
    // 0a == 0b：完全相同 → unchanged
    const { efsm, planResult } = await mod.planMultiEntity(entities, entities);

    // StateDiff: 全部 unchanged
    expect(planResult.stateDiffResult.stateDiff.unchanged).toHaveLength(2);
    expect(planResult.stateDiffResult.stateDiff.modifications).toHaveLength(0);
    expect(planResult.stateDiffResult.stateDiff.additions).toHaveLength(0);
    // 回退到 plan()，EFSM 仍然有效
    expect(efsm.anchors.length).toBeGreaterThan(0);
  });

  it('addition 缺工具：uncovered 标记 + EFSM 仍然生成（用 planAddition fallback）', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      // 只有 user_input → user_entity 工具，没有 produce document 的工具
      { name: 'a', description: 'a', produces: ['user_entity'], consumes: ['user_input'] },
    ]);

    const startEntities = [createEntity({ id: 'u1', type: 'user_input', content: 'hi' })];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'g1', type: 'document', content: 'new doc', summary: 'new doc' }),
    ];

    const { planResult } = await mod.planMultiEntity(startEntities, goalEntities);
    // addition 缺工具
    expect(planResult.uncovered.additions).toHaveLength(1);
    expect(planResult.uncovered.additions[0].type).toBe('document');
    // direct=false
    expect(planResult.stateDiffResult.direct).toBe(false);
  });

  it('集成 StateDiff：modification 内容变化可识别', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      { name: 'advance_state', description: 'Advance state', produces: ['user_entity'], consumes: ['user_input'] },
      { name: 'gen_draft', description: 'Gen draft', produces: ['draft_output'], consumes: ['user_input'] },
    ]);

    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi', summary: 'user input' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'old intent' }, summary: 'user state' }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi', summary: 'user input' }),
      // user_entity 同 id + content 变化 → modification
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'new intent' }, summary: 'user state' }),
      // draft_output addition
      createEntity({ id: 'g1', type: 'draft_output', content: 'reply', summary: 'reply' }),
    ];

    const { planResult } = await mod.planMultiEntity(startEntities, goalEntities);
    // 1 modification（user_entity content 变化）
    expect(planResult.stateDiffResult.stateDiff.modifications).toHaveLength(1);
    expect(planResult.stateDiffResult.stateDiff.modifications[0].before.content).toEqual({ currentIntent: 'old intent' });
    expect(planResult.stateDiffResult.stateDiff.modifications[0].after.content).toEqual({ currentIntent: 'new intent' });
    // 1 addition（draft_output）
    expect(planResult.stateDiffResult.stateDiff.additions).toHaveLength(1);
    // 1 unchanged（user_input）
    expect(planResult.stateDiffResult.stateDiff.unchanged).toHaveLength(1);
  });
});
