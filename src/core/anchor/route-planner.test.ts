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
  it('returns direct=true when a matching tool exists', () => {
    const tools: ToolDescription[] = [
      {
        name: 'generate_final_output',
        description: 'Generate final_output from user_input',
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

  it('matches using summary strong labels when available', () => {
    const tools: ToolDescription[] = [
      {
        name: 'docx_to_xml',
        description: 'Convert a docx_file into an xml_doc representation',
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'docx-1', type: 'file', summary: 'docx_file', content: 'path/to/docx' });
    const goal = createEntity({ id: 'xml-1', type: 'document', summary: 'xml_doc' });

    const result = planner.planRoute([start], [goal]);

    expect(result.direct).toBe(true);
    expect(result.needsIntermediate).toBe(false);
    expect(result.matchedTools[0].name).toBe('docx_to_xml');
  });

  it('uses explicitly passed tools instead of registry when provided', () => {
    const registry = createToolRegistry([
      { name: 'unrelated_tool', description: 'something entirely different' },
    ]);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });

    const overrideTools: ToolDescription[] = [
      { name: 'generate_final_output', description: 'Generate final_output from user_input' },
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
    // 阶段 1 失败后回退到文本匹配 — pdf_summarizer 描述不含 pdf keyword，
    // 文本匹配也失败 → needsIntermediate=true
    expect(result.direct).toBe(false);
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
    // 文本匹配会失败，但结构化匹配成功 → v1.2 改进点
    expect(result.direct).toBe(true);
    expect(result.matchedTools[0].name).toBe('mystery_converter');
  });

  it('falls back to text matching when no tool declares produces/consumes', () => {
    // v1.2 兼容旧行为：没有 produces/consumes 声明时回退文本匹配
    const tools: ToolDescription[] = [
      {
        name: 'docx_to_xml',
        description: 'Convert a docx_file into an xml_doc representation',
        // 没有 produces/consumes → 走阶段 2 文本匹配
      },
    ];
    const registry = createToolRegistry(tools);
    const planner = new RoutePlanner(registry);

    const start = createEntity({ id: 'd', type: 'file', summary: 'docx_file' });
    const goal = createEntity({ id: 'x', type: 'document', summary: 'xml_doc' });

    const result = planner.planRoute([start], [goal]);
    expect(result.direct).toBe(true);
    expect(result.matchedTools[0].name).toBe('docx_to_xml');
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