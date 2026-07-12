/**
 * AnchorPlannerModule 路径规划场景测试（15 个场景）
 *
 * 覆盖递归二分规划的各类边界：直达、多段、深度/段数超限、
 * LLM 异常响应、重要性过滤、工具选择等。
 *
 * Mock 策略参考 anchor-planner-module.test.ts：
 * - LlmModule.chat 返回规划 JSON（中间实体候选 / 工具选择）
 * - 通过 tools 列表控制 RoutePlanner 的结构化/文本匹配行为
 * - 段数预算 (maxDepth=2, maxSegments=5) 由 AnchorPlannerModule 内部约束
 */

import { describe, it, expect, vi } from 'vitest';
import { AnchorPlannerModule } from './anchor-planner-module.js';
import type { LlmModule } from './llm-module.js';
import type { DataEntity } from '../anchor/types.js';
import type { ChatCompletionResponse } from '../../types/api.js';

// ─── 辅助函数 ────────────────────────────────────────────────────────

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

/** 最小 LlmModule mock：chat 始终返回同一响应（简单场景） */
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

/** 上下文感知 LlmModule mock：根据 prompt 内容返回不同响应 */
function createContextAwareLlm(
  responder: (prompt: string) => string,
): LlmModule & { chat: ReturnType<typeof vi.fn> } {
  return {
    name: 'llm',
    initialize: async () => {},
    getClient: () => ({}) as never,
    setDefaultModel: () => {},
    getDefaultModel: () => 'test',
    chat: vi.fn(async (req: { messages: Array<{ role: string; content: string }> }) => {
      const prompt = req.messages[0]?.content ?? '';
      const content = responder(prompt);
      return {
        id: 'r',
        object: 'chat.completion',
        created: 1,
        model: 'test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finishReason: 'stop',
          },
        ],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      } as ChatCompletionResponse;
    }),
    async *chatStream() {},
    extract: vi.fn(async () => undefined),
  } as unknown as LlmModule & { chat: ReturnType<typeof vi.fn> };
}

interface ToolDef {
  name: string;
  description: string;
  kind?: 'tool' | 'intrinsic';
  produces?: string[];
  consumes?: string[];
}

/** 构造已初始化的 AnchorPlannerModule（绕过 ModuleRegistry） */
function createModule(llm: LlmModule, tools: ToolDef[]): AnchorPlannerModule {
  const mod = new AnchorPlannerModule();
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

const INTRINSIC_TOOL: ToolDef = {
  name: 'generate_final_output',
  description: 'Generate final_output from user_input',
  kind: 'intrinsic',
};

// ─── 15 个场景测试 ────────────────────────────────────────────────────

describe('AnchorPlannerModule 路径规划场景', () => {
  // S1: 简单直达路径
  it('S1: 简单直达路径 — user_input → final_output 单段 EFSM', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      {
        name: 'generate_output',
        description: 'Generate final_output from user_input',
        kind: 'tool',
        produces: ['final_output'],
        consumes: ['user_input'],
      },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '用户提问' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '最终回答' });

    const efsm = await mod.plan(start, goal);

    // 起始锚点(1a) + 1 个规划锚点 = 2 锚点, 1 transition
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
    expect(efsm.start).toBe(efsm.anchors[0].id);
    expect(efsm.transitions[0].from).toBe(efsm.anchors[0].id);
    expect(efsm.transitions[0].to).toBe(efsm.anchors[1].id);
  });

  // S2: 两段路径
  it('S2: 两段路径 — LLM 返回一个中间锚点，EFSM 有 2 个 transition', async () => {
    const llm = createLlmMock(
      '[{"type":"tool_result","description":"search results"}]',
    );
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '搜索任务' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '搜索结果总结' });

    const efsm = await mod.plan(start, goal);

    // 起始锚点(1a) + 2 个规划锚点 = 3 锚点, 2 transitions
    expect(efsm.anchors).toHaveLength(3);
    expect(efsm.transitions).toHaveLength(2);
    // 链式结构验证
    expect(efsm.transitions[0].from).toBe(efsm.anchors[0].id);
    expect(efsm.transitions[0].to).toBe(efsm.anchors[1].id);
    expect(efsm.transitions[1].from).toBe(efsm.anchors[1].id);
    expect(efsm.transitions[1].to).toBe(efsm.anchors[2].id);
  });

  // S3: 三段路径
  it('S3: 三段路径 — 递归二分两次，EFSM 有 3 个 transition', async () => {
    const llm = createContextAwareLlm((prompt) => {
      if (prompt.includes('planning assistant')) {
        const goalMatch = prompt.match(/Goal entity: (\w+)/);
        const goalType = goalMatch?.[1];
        // 第一层：user_input → final_output 建议tool_result
        if (goalType === 'final_output')
          return '[{"type":"tool_result","description":"mid1"}]';
        // 第二层：user_input → tool_result 建议document
        if (goalType === 'tool_result')
          return '[{"type":"document","description":"mid2"}]';
        return '[]';
      }
      return '[]';
    });
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '复杂任务' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '最终输出' });

    const efsm = await mod.plan(start, goal);

    // 3 个规划锚点 + 起始锚点 = 4 锚点, 3 transitions
    expect(efsm.anchors).toHaveLength(4);
    expect(efsm.transitions).toHaveLength(3);
    // 验证链式连接
    for (let i = 0; i < efsm.transitions.length; i++) {
      expect(efsm.transitions[i].from).toBe(efsm.anchors[i].id);
      expect(efsm.transitions[i].to).toBe(efsm.anchors[i + 1].id);
    }
  });

  // S4: maxDepth 超限
  it('S4: maxDepth 超限 — 深度 > 2 时 fallback 到内禀能力', async () => {
    const llm = createContextAwareLlm((prompt) => {
      if (prompt.includes('planning assistant')) {
        const goalMatch = prompt.match(/Goal entity: (\w+)/);
        const goalType = goalMatch?.[1];
        // 持续建议不同类型的中间锚点，迫使递归到 depth > maxDepth
        if (goalType === 'final_output')
          return '[{"type":"tool_result","description":"m1"}]';
        if (goalType === 'tool_result')
          return '[{"type":"document","description":"m2"}]';
        if (goalType === 'document')
          return '[{"type":"verification_report","description":"m3"}]';
        return '[]';
      }
      // selectTools 返回空 → 强制走内禀能力 fallback
      return '[]';
    });
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '深度任务' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '深度输出' });

    const efsm = await mod.plan(start, goal);

    // maxDepth=2 约束：最坏 5 段，EFSM 锚点 ≤ 6
    expect(efsm.anchors.length).toBeLessThanOrEqual(6);
    expect(efsm.transitions.length).toBeLessThanOrEqual(5);
    // 至少有一个 transition 使用内禀工具（depth > maxDepth 时 fallback）
    const hasIntrinsic = efsm.transitions.some(
      (t) =>
        t.availableTools.includes('generate_final_output') ||
        t.availableTools.length === 0,
    );
    expect(hasIntrinsic).toBe(true);
  });

  // S5: maxSegments 超限
  it('S5: maxSegments 超限 — projectedTotal > 5 时不调 LLM 直接 fallback', async () => {
    let chatCallCount = 0;
    const llm = createContextAwareLlm((prompt) => {
      chatCallCount++;
      if (prompt.includes('planning assistant')) {
        const startMatch = prompt.match(/Start entity: (\w+)/);
        const goalMatch = prompt.match(/Goal entity: (\w+)/);
        const startType = startMatch?.[1];
        const goalType = goalMatch?.[1];
        // 构造持续拆段场景：每次建议不同类型，递归到深层
        if (goalType === 'final_output')
          return '[{"type":"tool_result","description":"m1"}]';
        if (startType === 'user_input' && goalType === 'tool_result')
          return '[{"type":"document","description":"m2"}]';
        if (startType === 'user_input' && goalType === 'document')
          return '[{"type":"verification_report","description":"m3"}]';
        if (startType === 'document' && goalType === 'tool_result')
          return '[{"type":"verification_report","description":"m4"}]';
        return '[]';
      }
      return '[]';
    });
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '段数预算测试' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '输出' });

    const efsm = await mod.plan(start, goal);

    // 段数不超过 maxSegments=5
    expect(efsm.transitions.length).toBeLessThanOrEqual(5);
    // LLM 调用次数被段数预估限制（不会无限调用）
    // maxSegments=5, 每段最多调 2 次 LLM (suggest + select)，
    // 加上 maxSegments 拦截后不调 LLM，总调用次数应受限
    expect(chatCallCount).toBeLessThanOrEqual(10);
  });

  // S6: LLM 返回空响应
  it('S6: LLM 返回空响应 — {"middle_anchor": null} 判定为直达路径', async () => {
    const llm = createLlmMock('{"middle_anchor": null}');
    const mod = createModule(llm, [INTRINSIC_TOOL]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '简单对话' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '回答' });

    const efsm = await mod.plan(start, goal);

    // 无中间锚点 → 单段路径
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
  });

  // S7: LLM 返回无效 JSON
  it('S7: LLM 返回无效 JSON — 解析失败后 fallback 不崩溃', async () => {
    const llm = createLlmMock('not a json');
    const mod = createModule(llm, [INTRINSIC_TOOL]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '容错测试' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '容错输出' });

    // 不应抛出异常，应 fallback 到单段路径
    const efsm = await mod.plan(start, goal);

    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
  });

  // S8: fallback 到内禀能力
  it('S8: fallback 到内禀能力 — 无匹配工具时走 generate_final_output', async () => {
    const llm = createLlmMock('[]');
    const mod = createModule(llm, [
      // 只有不相关的工具 + 内禀能力
      { name: 'calibrate_sensor', description: 'Calibrate hardware sensor', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '闲聊' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '闲聊回复' });

    const efsm = await mod.plan(start, goal);

    // 单段路径，使用内禀工具
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
    // transition 的工具应包含 generate_final_output（目标锚点的工具）
    expect(efsm.transitions[0].availableTools).toContain('generate_final_output');
  });

  // S9: 重复类型检测
  it('S9: 重复类型检测 — 中间锚点类型与 start 相同时被跳过', async () => {
    // LLM 建议的中间锚点类型 = user_input = start 类型 → 应被跳过
    const llm = createLlmMock(
      '[{"type":"user_input","description":"duplicate type"}]',
    );
    const mod = createModule(llm, [INTRINSIC_TOOL]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '原始输入' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '输出' });

    const efsm = await mod.plan(start, goal);

    // 候选被跳过 → 无中间锚点 → 单段路径
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
  });

  // S10: 低重要性过滤
  it('S10: 低重要性过滤 — intermediate_data (score < 0.4) 被跳过', async () => {
    // intermediate_data 基础分 0.3，taskContext 调整后 0.35 < 0.4 → 被过滤
    const llm = createLlmMock(
      '[{"type":"intermediate_data","description":"low importance data"}]',
    );
    const mod = createModule(llm, [INTRINSIC_TOOL]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '任务' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '结果' });

    const efsm = await mod.plan(start, goal);

    // 重要性不足 → 候选被跳过 → 单段路径
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
  });

  // S11: 段数预算注入
  it('S11: 段数预算注入 — LLM prompt 包含 SEGMENT BUDGET', async () => {
    const allPrompts: string[] = [];
    const llm = createContextAwareLlm((prompt) => {
      allPrompts.push(prompt);
      return '[]';
    });
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '预算注入测试' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '输出' });

    await mod.plan(start, goal);

    // suggestIntermediateEntities 的 prompt 包含 SEGMENT BUDGET
    const suggestPrompt = allPrompts.find(
      (p) => p.includes('planning assistant') && p.includes('intermediate entity'),
    );
    expect(suggestPrompt).toBeDefined();
    expect(suggestPrompt!).toContain('SEGMENT BUDGET');
    // 初始调用时应显示 "used 0 of 5 segments"
    expect(suggestPrompt!).toMatch(/used 0 of 5 segments/);
  });

  // S12: 多工具路径
  it('S12: 多工具路径 — 3+ 工具可用时选择正确工具', async () => {
    const llm = createContextAwareLlm((prompt) => {
      if (prompt.includes('planning assistant')) {
        return '[]'; // 不需要中间锚点
      }
      // selectTools 返回 web_search
      if (prompt.includes('tool selection assistant')) {
        return '["web_search"]';
      }
      return '[]';
    });
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web for information', kind: 'tool' },
      { name: 'execute_shell_command', description: 'Execute shell command', kind: 'tool' },
      { name: 'file_read', description: 'Read file contents', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '搜索信息' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '搜索结果' });

    const efsm = await mod.plan(start, goal);

    // 单段路径
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
    // LLM 选择了 web_search
    expect(efsm.transitions[0].availableTools).toContain('web_search');
  });

  // S13: 无工具可用
  it('S13: 无工具可用 — tools 仅含内禀能力时走 fallback', async () => {
    const llm = createLlmMock('[]');
    // 只有内禀能力，无真实工具
    const mod = createModule(llm, [INTRINSIC_TOOL]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '无工具任务' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '输出' });

    const efsm = await mod.plan(start, goal);

    // 走内禀能力 fallback
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
    expect(efsm.transitions[0].availableTools).toContain('generate_final_output');
  });

  // S14: start 等于 goal
  it('S14: start 等于 goal — 类型相同时单段路径', async () => {
    // LLM 建议的中间锚点类型与 start 相同 → 被跳过
    const llm = createLlmMock(
      '[{"type":"user_input","description":"same type mid"}]',
    );
    const mod = createModule(llm, [INTRINSIC_TOOL]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '输入A' });
    const goal = createEntity({ id: 'g1', type: 'user_input', summary: '输入B' });

    const efsm = await mod.plan(start, goal);

    // 候选类型 = user_input = start 类型 → 被跳过 → 单段路径
    expect(efsm.anchors).toHaveLength(2);
    expect(efsm.transitions).toHaveLength(1);
  });

  // S15: 复杂分支
  it('S15: 复杂分支 — 二叉递归两侧都生成中间锚点（4 段）', async () => {
    const llm = createContextAwareLlm((prompt) => {
      if (prompt.includes('planning assistant')) {
        const startMatch = prompt.match(/Start entity: (\w+)/);
        const goalMatch = prompt.match(/Goal entity: (\w+)/);
        const startType = startMatch?.[1];
        const goalType = goalMatch?.[1];
        // 根节点：user_input → final_output → 建议 tool_result
        if (startType === 'user_input' && goalType === 'final_output')
          return '[{"type":"tool_result","description":"branch_mid"}]';
        // 左子树：user_input → tool_result → 建议 document
        if (startType === 'user_input' && goalType === 'tool_result')
          return '[{"type":"document","description":"left_mid"}]';
        // 右子树：tool_result → final_output → 建议 document
        if (startType === 'tool_result' && goalType === 'final_output')
          return '[{"type":"document","description":"right_mid"}]';
        // 其他情况不建议中间锚点
        return '[]';
      }
      return '[]';
    });
    const mod = createModule(llm, [
      { name: 'web_search', description: 'Search the web', kind: 'tool' },
      INTRINSIC_TOOL,
    ]);

    const start = createEntity({ id: 'u1', type: 'user_input', summary: '复杂分支任务' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: '复杂分支输出' });

    const efsm = await mod.plan(start, goal);

    // 4 个规划锚点 + 起始锚点 = 5 锚点, 4 transitions
    expect(efsm.anchors).toHaveLength(5);
    expect(efsm.transitions).toHaveLength(4);
    // 验证完整链式结构
    for (let i = 0; i < efsm.transitions.length; i++) {
      expect(efsm.transitions[i].from).toBe(efsm.anchors[i].id);
      expect(efsm.transitions[i].to).toBe(efsm.anchors[i + 1].id);
    }
    // 验证 start 和 goal
    expect(efsm.start).toBe(efsm.anchors[0].id);
    expect(efsm.goal).toBeDefined();
    expect(typeof efsm.goal.evaluate).toBe('function');
  });
});
