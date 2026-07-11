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

describe('AnchorPlanner', () => {
  it('returns a single anchor when a direct transformation exists', async () => {
    const tools = createToolRegistry([
      {
        name: 'generate_final_output',
        description: 'Generate final_output from user_input',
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
    const tools = createToolRegistry([
      {
        name: 'docx_to_xml',
        description: 'Convert a docx_file into an xml_doc representation',
      },
      {
        name: 'xml_to_structured',
        description: 'Convert an xml_doc into structured_data',
      },
      {
        name: 'structured_to_outline',
        description: 'Convert structured_data into an outline_file',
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

    expect(anchors).toHaveLength(3);

    expect(anchors[0].inputEntities[0].description).toBe('docx_file');
    expect(anchors[0].name).toContain('xml_doc');

    expect(anchors[1].inputEntities[0].description).toBe('xml_doc');
    expect(anchors[1].name).toContain('structured_data');

    expect(anchors[2].inputEntities[0].description).toBe('structured_data');
    expect(anchors[2].name).toContain('outline_file');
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
