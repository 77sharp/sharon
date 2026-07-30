import { describe, it, expect } from 'vitest';
import { RoutePlanner } from './route-planner.js';
import type { ToolDescription } from './anchor-planner.js';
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

describe('RoutePlanner', () => {
  it('returns direct=true when a tool declares matching produces/consumes', () => {
    // v1.4 spec structured-tool-matching：纯结构化匹配，工具必须显式声明 produces/consumes
    const tools: ToolDescription[] = [
      {
        name: 'generate_final_output',
        description: 'Generate final_output from user_input',
        produces: ['final_output'],
        consumes: ['user_input'],
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const result = planner.planRoute([start], [goal]);

    expect(result.direct).toBe(true);
    expect(result.needsIntermediate).toBe(false);
    expect(result.matchedTools).toHaveLength(1);
    expect(result.matchedTools[0].name).toBe('generate_final_output');
  });

  it('returns direct=false when a tool has matching name/description but no produces/consumes (text fallback removed)', () => {
    // 反向验证：仅 name/description 匹配但没有 produces/consumes 声明时，结构化匹配失败
    const tools: ToolDescription[] = [
      {
        name: 'generate_final_output',
        description: 'Generate final_output from user_input',
        // 故意省略 produces/consumes → 文本 fallback 已移除
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const result = planner.planRoute([start], [goal]);

    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  it('returns needsIntermediate=true when no matching tool exists', () => {
    const tools: ToolDescription[] = [
      {
        name: 'docx_to_xml',
        description: 'Convert a docx_file into an xml_doc representation',
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const result = planner.planRoute([start], [goal]);

    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  it('returns needsIntermediate=true when the tool list is empty', () => {
    const registry = createToolRegistry([]);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const result = planner.planRoute([start], [goal]);

    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  it('excludes intrinsic tools from direct matching', () => {
    const tools: ToolDescription[] = [
      {
        name: 'generate_final_output',
        description: 'Generate final_output from user_input',
        kind: 'intrinsic',
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const result = planner.planRoute([start], [goal]);

    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  it('does NOT match via summary text when tool lacks produces/consumes (text fallback removed)', () => {
    // v1.4 spec structured-tool-matching：summary 文本不再触发匹配，必须有 produces/consumes 声明
    const tools: ToolDescription[] = [
      {
        name: 'docx_to_xml',
        description: 'Convert a docx_file into an xml_doc representation',
        // 故意省略 produces/consumes → 即使 summary 含 docx_file/xml_doc 也不匹配
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'docx-1', type: 'file', summary: 'docx_file', content: 'path/to/docx' });
    const goal = createEntity({ id: 'xml-1', type: 'document', summary: 'xml_doc' });

    const result = planner.planRoute([start], [goal]);

    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  it('matches structurally when summary text is misleading but produces/consumes are correct', () => {
    // v1.4 反向验证：即使 summary/description 误导，只要 produces/consumes 正确就匹配
    const tools: ToolDescription[] = [
      {
        name: 'docx_to_xml',
        description: 'A general purpose transformation routine', // 故意不包含 file/document 关键词
        produces: ['document'],
        consumes: ['file'],
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'f', type: 'file', summary: 'random_data_file' });
    const goal = createEntity({ id: 'd', type: 'document' });

    const result = planner.planRoute([start], [goal]);
    expect(result.direct).toBe(true);
    expect(result.matchedTools[0].name).toBe('docx_to_xml');
  });

  it('uses explicitly passed tools instead of registry when provided', () => {
    // 注册表里的工具不匹配（无 produces/consumes 声明）
    const registry = createToolRegistry([
      { name: 'unrelated_tool', description: 'something entirely different' },
    ]);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    // 显式传入的工具带正确的 produces/consumes
    const overrideTools: ToolDescription[] = [
      {
        name: 'generate_final_output',
        description: 'Generate final_output from user_input',
        produces: ['final_output'],
        consumes: ['user_input'],
      },
    ];

    const result = planner.planRoute([start], [goal], overrideTools);

    expect(result.direct).toBe(true);
    expect(result.matchedTools).toHaveLength(1);
    expect(result.matchedTools[0].name).toBe('generate_final_output');
  });

  it('entityLabel returns readable string with summary', () => {
    const registry = createToolRegistry([]);
    const planner = new RoutePlanner(registry);

    const withSummary = createEntity({ id: 'e1', type: 'file', summary: 'docx_file' });
    expect(planner.entityLabel(withSummary)).toBe('file(docx_file)');

    const withoutSummary = createEntity({ id: 'e2', type: 'user_input', summary: '' });
    expect(planner.entityLabel(withoutSummary)).toBe('user_input');
  });

  // === v1.2 扩展 — 语义级工具能力建模：精确结构化匹配 ===

  it('matches via explicit produces/consumes when declared (v1.2 structural matching)', () => {
    const tools: ToolDescription[] = [
      {
        name: 'pdf_summarizer',
        description: 'Summarize PDF',
        produces: ['document'],
        consumes: ['file'],
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'pdf', type: 'file', summary: 'pdf_file', content: 'a.pdf' });
    const goal = createEntity({ id: 'sum', type: 'document', summary: 'summary_doc' });

    const result = planner.planRoute([start], [goal]);
    expect(result.direct).toBe(true);
    expect(result.matchedTools[0].name).toBe('pdf_summarizer');
  });

  it('does NOT match structurally when consumes does not cover start types', () => {
    const tools: ToolDescription[] = [
      {
        name: 'pdf_summarizer',
        description: 'Summarize PDF',
        produces: ['document'],
        consumes: ['user_input'], // 错误：需要 file
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'pdf', type: 'file', summary: 'pdf_file' });
    const goal = createEntity({ id: 'sum', type: 'document' });

    const result = planner.planRoute([start], [goal]);
    // v1.4 spec：consumes 未覆盖 startTypes → 必失败（无文本回退）
    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  it('does NOT match structurally when produces does not cover goal types', () => {
    const tools: ToolDescription[] = [
      {
        name: 'wrong_producer',
        description: 'Produce something else',
        produces: ['folder'], // 错误：需要 document
        consumes: ['file'],
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'pdf', type: 'file', summary: 'pdf_file' });
    const goal = createEntity({ id: 'doc', type: 'document' });

    const result = planner.planRoute([start], [goal]);
    expect(result.direct).toBe(false);
  });

  it('matches structurally even when name/description would not text-match (v1.2 power)', () => {
    // 工具名描述里没有任何 file/document 关键词，但 produces/consumes 精确声明
    // v1.4 spec：纯结构化匹配，name/description 文本不参与匹配
    const tools: ToolDescription[] = [
      {
        name: 'mystery_converter',
        description: 'A general purpose transformation routine', // 没有任何实体类型关键词
        produces: ['document'],
        consumes: ['file'],
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'f', type: 'file', summary: 'random_data_file' });
    const goal = createEntity({ id: 'd', type: 'document' });

    const result = planner.planRoute([start], [goal]);
    // 结构化匹配成功（consumes ⊇ startTypes && produces ⊇ goalTypes）
    expect(result.direct).toBe(true);
    expect(result.matchedTools[0].name).toBe('mystery_converter');
  });

  it('does NOT match when no tool declares produces/consumes (text fallback removed)', () => {
    // v1.4 spec structured-tool-matching：纯结构化匹配，无 produces/consumes 必失败
    // 旧版本 v1.2 会回退到文本匹配 → 已被 spec 明确移除
    const tools: ToolDescription[] = [
      {
        name: 'docx_to_xml',
        description: 'Convert a docx_file into an xml_doc representation',
        // 故意不声明 produces/consumes
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'd', type: 'file', summary: 'docx_file' });
    const goal = createEntity({ id: 'x', type: 'document', summary: 'xml_doc' });

    const result = planner.planRoute([start], [goal]);
    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  // === Part II Task 16: shouldStopRecursion 5 种终止条件 ===

  it('shouldStopRecursion: route_direct stops when matching tool exists', () => {
    const tools: ToolDescription[] = [
      { name: 'direct_tool', description: 'Direct transformation', produces: ['document'], consumes: ['file'] },
    ];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const start = [createEntity({ id: 's', type: 'file' })];
    const goal = [createEntity({ id: 'g', type: 'document' })];
    const r = planner.shouldStopRecursion(
      start, goal, [{ id: 'm', type: 'intermediate_data' } as DataEntity],
      { empty: false, entities: [] }, 0,
    );
    expect(r.stop).toBe(true);
    expect(r.reason).toBe('route_direct');
  });

  it('shouldStopRecursion: llm_empty stops when LLM returns no candidates', () => {
    const tools: ToolDescription[] = [];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const start = [createEntity({ id: 's', type: 'user_input' })];
    const goal = [createEntity({ id: 'g', type: 'file' })];
    const r = planner.shouldStopRecursion(
      start, goal, [], { empty: true, entities: [] }, 0,
    );
    expect(r.stop).toBe(true);
    expect(r.reason).toBe('llm_empty');
  });

  it('shouldStopRecursion: low_importance stops when all candidates share types with start/goal', () => {
    const tools: ToolDescription[] = [];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const start = [createEntity({ id: 's', type: 'user_input' })];
    const goal = [createEntity({ id: 'g', type: 'final_output' })];
    // 所有候选类型都与 start/goal 重复（无新信息）
    const candidates = [
      createEntity({ id: 'm1', type: 'user_input' }),
      createEntity({ id: 'm2', type: 'final_output' }),
    ];
    const r = planner.shouldStopRecursion(
      start, goal, candidates, { empty: false, entities: candidates }, 0,
    );
    expect(r.stop).toBe(true);
    expect(r.reason).toBe('low_importance');
  });

  it('shouldStopRecursion: duplicate_types stops when any candidate shares type with start/goal', () => {
    const tools: ToolDescription[] = [];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const start = [createEntity({ id: 's', type: 'user_input' })];
    const goal = [createEntity({ id: 'g', type: 'final_output' })];
    // 候选中有一个重复类型、一个新类型
    const candidates = [
      createEntity({ id: 'm1', type: 'user_input' }),
      createEntity({ id: 'm2', type: 'tool_result' }),
    ];
    const r = planner.shouldStopRecursion(
      start, goal, candidates, { empty: false, entities: candidates }, 0,
    );
    expect(r.stop).toBe(true);
    expect(r.reason).toBe('duplicate_types');
  });

  it('shouldStopRecursion: max_depth_reached stops at maxDepth', () => {
    const tools: ToolDescription[] = [];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const start = [createEntity({ id: 's', type: 'user_input' })];
    const goal = [createEntity({ id: 'g', type: 'final_output' })];
    const candidates = [createEntity({ id: 'm', type: 'tool_result' })];
    const r = planner.shouldStopRecursion(
      start, goal, candidates, { empty: false, entities: candidates }, 3, 3,
    );
    expect(r.stop).toBe(true);
    expect(r.reason).toBe('max_depth_reached');
  });

  it('shouldStopRecursion: returns stop=false when all conditions allow continuation', () => {
    const tools: ToolDescription[] = [];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const start = [createEntity({ id: 's', type: 'user_input' })];
    const goal = [createEntity({ id: 'g', type: 'final_output' })];
    const candidates = [createEntity({ id: 'm', type: 'tool_result' })];
    const r = planner.shouldStopRecursion(
      start, goal, candidates, { empty: false, entities: candidates }, 0, 3,
    );
    expect(r.stop).toBe(false);
  });
});

describe('RoutePlanner.planRouteWithStateDiff', () => {
  it('基础场景：user_input→user_entity modification + draft_output addition，所有维度有工具覆盖', () => {
    const tools: ToolDescription[] = [
      {
        name: 'advance_user_state',
        description: 'Advance user state from pending to resolved',
        consumes: ['user_input'],
        produces: ['user_entity'],
      },
      {
        name: 'generate_draft',
        description: 'Generate draft_output',
        produces: ['draft_output'],
      },
    ];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: '查天气' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'ask weather' } }),
    ];
    const goalEntities = [
      // u1 unchanged
      createEntity({ id: 'u1', type: 'user_input', content: '查天气' }),
      // u2 modification (content 变化)
      createEntity({ id: 'u2', type: 'user_entity', content: { currentIntent: 'weather answered' } }),
      // new draft_output addition
      createEntity({ id: 'g1', type: 'draft_output', content: 'weather reply' }),
    ];
    const result = planner.planRouteWithStateDiff(startEntities, goalEntities);
    // 状态差异正确
    expect(result.stateDiff.unchanged).toHaveLength(1);
    expect(result.stateDiff.modifications).toHaveLength(1);
    expect(result.stateDiff.additions).toHaveLength(1);
    // 各维度工具匹配
    expect(result.modificationTools['u2->u2']).toHaveLength(1);
    expect(result.modificationTools['u2->u2'][0].name).toBe('advance_user_state');
    expect(result.additionTools['g1']).toHaveLength(1);
    expect(result.additionTools['g1'][0].name).toBe('generate_draft');
    // 所有维度都覆盖 → direct=true
    expect(result.direct).toBe(true);
    expect(result.needsIntermediate).toBe(false);
    expect(result.uncovered.additions).toHaveLength(0);
    expect(result.uncovered.modifications).toHaveLength(0);
  });

  it('addition 缺工具：uncovered.additions 标记，direct=false', () => {
    const tools: ToolDescription[] = [
      // 缺少能 produce document 的工具
      { name: 'a', description: 'a', produces: ['user_entity'], consumes: ['user_input'] },
    ];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'g1', type: 'document', content: 'new doc' }),
    ];
    const result = planner.planRouteWithStateDiff(startEntities, goalEntities);
    expect(result.uncovered.additions).toHaveLength(1);
    expect(result.uncovered.additions[0].id).toBe('g1');
    expect(result.direct).toBe(false);
    expect(result.needsIntermediate).toBe(true);
  });

  it('modification 缺工具：uncovered.modifications 标记，direct=false', () => {
    const tools: ToolDescription[] = [
      // 没有工具能 consume user_entity + produce user_entity (modification)
      { name: 'a', description: 'a', produces: ['draft_output'] },
    ];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { intent: 'old' } }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { intent: 'new' } }),
    ];
    const result = planner.planRouteWithStateDiff(startEntities, goalEntities);
    expect(result.uncovered.modifications).toHaveLength(1);
    expect(result.direct).toBe(false);
  });

  it('unchanged 实体不影响规划（直接忽略）', () => {
    const tools: ToolDescription[] = [];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
    ];
    const result = planner.planRouteWithStateDiff(startEntities, goalEntities);
    expect(result.stateDiff.unchanged).toHaveLength(1);
    expect(result.direct).toBe(true);
    expect(result.matchedTools).toHaveLength(0);
  });

  it('多 modification 各自匹配不同工具：合并去重', () => {
    const tools: ToolDescription[] = [
      { name: 'tool_a', description: 'a', produces: ['user_entity'], consumes: ['user_input'] },
      { name: 'tool_b', description: 'b', produces: ['system_stance'] },
    ];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const startEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { intent: 'old' } }),
      createEntity({ id: 's1', type: 'system_stance', content: { tone: 'old' } }),
    ];
    const goalEntities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { intent: 'new' } }),
      createEntity({ id: 's1', type: 'system_stance', content: { tone: 'new' } }),
    ];
    const result = planner.planRouteWithStateDiff(startEntities, goalEntities);
    expect(result.modificationTools['u2->u2']).toHaveLength(1);
    expect(result.modificationTools['u2->u2'][0].name).toBe('tool_a');
    expect(result.modificationTools['s1->s1']).toHaveLength(1);
    expect(result.modificationTools['s1->s1'][0].name).toBe('tool_b');
    // 合并去重
    expect(result.matchedTools).toHaveLength(2);
    expect(result.matchedTools.map((t) => t.name).sort()).toEqual(['tool_a', 'tool_b']);
  });

  it('完全相同 0a / 0b：所有实体都 unchanged → direct=true', () => {
    const tools: ToolDescription[] = [];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const entities = [
      createEntity({ id: 'u1', type: 'user_input', content: 'hi' }),
      createEntity({ id: 'u2', type: 'user_entity', content: { x: 1 } }),
    ];
    const result = planner.planRouteWithStateDiff(entities, entities);
    expect(result.stateDiff.unchanged).toHaveLength(2);
    expect(result.stateDiff.additions).toHaveLength(0);
    expect(result.stateDiff.modifications).toHaveLength(0);
    expect(result.direct).toBe(true);
  });

  it('空 0a + 非空 0b：所有 addition，需工具覆盖', () => {
    const tools: ToolDescription[] = [
      { name: 'gen', description: 'gen draft_output', produces: ['draft_output'] },
    ];
    const planner = new RoutePlanner(createToolRegistry(tools));
    const goalEntities = [
      createEntity({ id: 'g1', type: 'draft_output', content: 'reply' }),
    ];
    const result = planner.planRouteWithStateDiff([], goalEntities);
    expect(result.stateDiff.additions).toHaveLength(1);
    expect(result.additionTools['g1']).toHaveLength(1);
    expect(result.direct).toBe(true);
  });
});