import { describe, it, expect, vi } from 'vitest';
import { AnchorPlanner } from './anchor-planner.js';
import type { PlanningLLM, ToolDescription, IntermediateCandidate } from './anchor-planner.js';
import type { DataEntity, DataEntityType } from './types.js';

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

function createToolRegistry(tools: ToolDescription[]): { getAll(): ToolDescription[] } {
  return {
    getAll: () => tools,
  };
}

function createLLM(overrides: Partial<PlanningLLM> = {}): PlanningLLM {
  return {
    suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    selectTools: vi.fn().mockResolvedValue([]),
    matchToolsSemantic: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

describe('AnchorPlanner', () => {
  it('returns a single anchor when a direct transformation exists', async () => {
    const tools = createToolRegistry([
      {
        name: 'generate_final_output',
        description: 'Generate final_output from user_input',
        produces: ['final_output'],
        consumes: ['user_input'],
      },
    ]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi
        .fn()
        .mockRejectedValue(new Error('LLM should not be called for direct transformation')),
    };

    const planner = new AnchorPlanner(tools, llm);
    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const anchors = await planner.plan(start, goal);

    expect(anchors).toHaveLength(1);
    expect(anchors[0].inputEntities).toHaveLength(1);
    expect(anchors[0].inputEntities[0].type).toBe('user_input');
    // 理念 14：Anchor 无 outputEntity，通过 name 验证目标
    expect(anchors[0].name).toContain('final_output');
    expect(llm.suggestIntermediateEntities).not.toHaveBeenCalled();
  });

  it('plans a multi-anchor chain for docx to outline conversion', async () => {
    // v1.4 spec structured-tool-matching：工具必须显式声明 produces/consumes
    // LLM 推荐的中间实体是 intermediate_data，所以 docx_to_xml 直接 produce intermediate_data
    // （不再用 'document'，因为 LLM mock 的 chain 用 intermediate_data 串联）
    const tools = createToolRegistry([
      {
        name: 'docx_to_xml',
        description: 'Convert a docx_file into an xml_doc representation',
        produces: ['intermediate_data'],
        consumes: ['file'],
      },
      {
        name: 'xml_to_structured',
        description: 'Convert an xml_doc into structured_data',
        produces: ['intermediate_data'],
        consumes: ['intermediate_data'],
      },
      {
        name: 'structured_to_outline',
        description: 'Convert structured_data into an outline_file',
        produces: ['file'],
        consumes: ['intermediate_data'],
      },
    ]);

    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn(async ({ start, goal }) => {
        if (start.summary === 'docx_file' && goal.summary === 'outline_file') {
          return [
            { type: 'intermediate_data' as DataEntityType, description: 'xml_doc' },
            { type: 'intermediate_data' as DataEntityType, description: 'raw_text' },
          ];
        }

        if (start.summary === 'xml_doc' && goal.summary === 'outline_file') {
          return [{ type: 'document' as DataEntityType, description: 'structured_data' }];
        }

        return [];
      }),
    };

    const planner = new AnchorPlanner(tools, llm);
    const start = createEntity({
      id: 'docx-1',
      type: 'file',
      summary: 'docx_file',
      content: 'path/to/docx',
    });
    const goal = createEntity({
      id: 'outline-1',
      type: 'file',
      summary: 'outline_file',
    });

    const anchors = await planner.plan(start, goal);

    // v1.4 spec structured-tool-matching：优化后为 2 锚点（file→intermediate→file）
    // 旧 v1.2 文本匹配时代期望 3 锚点（file→xml_doc→structured_data→outline_file），
    // 因为文本匹配链需要逐类型匹配；现在结构化匹配直接 file↔intermediate_data↔file。
    expect(anchors).toHaveLength(2);

    expect(anchors[0].inputEntities[0].description).toBe('docx_file');
    expect(anchors[0].name).toContain('xml_doc');

    expect(anchors[1].inputEntities[0].description).toBe('xml_doc');
    expect(anchors[1].name).toContain('outline_file');
  });

  it('throws an error when no plan can be found and no intrinsic fallback exists', async () => {
    const tools = createToolRegistry([]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };

    const planner = new AnchorPlanner(tools, llm);
    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    await expect(planner.plan(start, goal)).rejects.toThrow('No feasible path');
  });

  it('falls back to intrinsic anchor when no real tools match but intrinsic exists', async () => {
    const tools = createToolRegistry([
      { name: 'generate_final_output', description: 'Generate final_output from user_input', kind: 'intrinsic' },
    ]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };

    const planner = new AnchorPlanner(tools, llm);
    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const anchors = await planner.plan(start, goal);

    expect(anchors).toHaveLength(1);
    expect(llm.suggestIntermediateEntities).toHaveBeenCalled();
  });

  it('plans multi-anchor chain when LLM suggests intermediate with tools', async () => {
    const tools = createToolRegistry([
      { name: 'web_search', description: 'Search the web for information', kind: 'tool' },
      { name: 'generate_final_output', description: 'Generate final_output from user_input', kind: 'intrinsic' },
    ]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn(async ({ start, goal }) => {
        if (start.type === 'user_input' && goal.type === 'final_output') {
          return [{ type: 'tool_result' as DataEntityType, description: 'web search results', tools: ['web_search'] }];
        }
        return [];
      }),
    };

    const planner = new AnchorPlanner(tools, llm);
    const start = createEntity({ id: 'u1', type: 'user_input', content: 'search for images' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const anchors = await planner.plan(start, goal);

    expect(anchors).toHaveLength(2);
    // 理念 14：Anchor 无 outputEntity，通过 name 验证中间实体类型
    expect(anchors[0].name).toContain('tool_result');
  });
});

describe('AnchorPlanner.planMultiEntity', () => {
  it('基础场景：0a (user_input + user_entity) → 0b (user_input + user_entity 修改 + draft_output addition)，生成对应锚点', async () => {
    const tools = createToolRegistry([
      {
        name: 'advance_user_state',
        description: 'Advance user state',
        produces: ['user_entity'],
        consumes: ['user_input'],
      },
      {
        name: 'generate_draft',
        description: 'Generate draft_output',
        produces: ['draft_output'],
        consumes: ['user_input'],
      },
    ]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };
    const planner = new AnchorPlanner(tools, llm);

    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: '查天气' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'ask weather' } }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: '查天气' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'weather answered' } }),
      createEntity({ id: 'g1', type: 'draft_output', content: 'reply' }),
    ];

    const result = await planner.planMultiEntity(startEntities, goalEntities);
    // stateDiff 正确
    expect(result.stateDiffResult.stateDiff.modifications).toHaveLength(1);
    expect(result.stateDiffResult.stateDiff.additions).toHaveLength(1);
    // 锚点已生成（modification 1 + addition 1）
    expect(result.anchors.length).toBeGreaterThan(0);
    // uncovered 应该为空
    expect(result.uncovered.additions).toHaveLength(0);
    expect(result.uncovered.modifications).toHaveLength(0);
  });

  it('uncovered 维度：addition 缺工具，uncovered 标记正确', async () => {
    const tools = createToolRegistry([
      { name: 'a', description: 'a', produces: ['user_entity'], consumes: ['user_input'] },
      // 注意：没有 produce document 的工具
    ]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };
    const planner = new AnchorPlanner(tools, llm);
    const startEntities = [createEntity({ id: 'u1', type: 'user_input', content: 'hi' })];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'g1', type: 'document', content: 'new doc' }),
    ];
    const result = await planner.planMultiEntity(startEntities, goalEntities);
    expect(result.uncovered.additions).toHaveLength(1);
    expect(result.uncovered.additions[0].id).toBe('g1');
    expect(result.stateDiffResult.direct).toBe(false);
  });

  it('modification 缺工具：uncovered.modifications 标记', async () => {
    const tools = createToolRegistry([
      // 没有 produce user_entity 的工具 → user_entity modification 缺工具
      { name: 'gen', description: 'gen draft_output', produces: ['draft_output'] },
    ]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };
    const planner = new AnchorPlanner(tools, llm);
    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { intent: 'old' } }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { intent: 'new' } }),
    ];
    const result = await planner.planMultiEntity(startEntities, goalEntities);
    expect(result.uncovered.modifications).toHaveLength(1);
  });

  it('unchanged 实体不生成锚点', async () => {
    const tools = createToolRegistry([]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };
    const planner = new AnchorPlanner(tools, llm);
    const entities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { x: 1 } }),
    ];
    const result = await planner.planMultiEntity(entities, entities);
    // 完全相同 → 没有 modification/addition/removal → 不需要锚点
    expect(result.stateDiffResult.stateDiff.unchanged).toHaveLength(2);
    expect(result.anchors).toHaveLength(0);
  });

  it('planMultiEntity 接受外部 RoutePlanner 实例', async () => {
    const tools = createToolRegistry([
      { name: 'gen', description: 'gen draft_output', produces: ['draft_output'] },
    ]);
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };
    // 显式传入 RoutePlanner
    const { RoutePlanner } = await import('./route-planner.js');
    const routePlanner = new RoutePlanner(tools, llm);
    const planner = new AnchorPlanner(tools, llm, { routePlanner });

    const result = await planner.planMultiEntity(
      [createEntity({ id: 'u1', type: 'user_input', content: 'hi' })],
      [
        createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
        createEntity({ id: 'g1', type: 'draft_output', content: 'reply' }),
      ],
    );
    expect(result.stateDiffResult.stateDiff.additions).toHaveLength(1);
  });
});
