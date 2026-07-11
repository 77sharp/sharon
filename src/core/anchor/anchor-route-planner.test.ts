import { describe, it, expect, vi } from 'vitest';
import { AnchorRoutePlanner } from './anchor-route-planner.js';
import type { PlanningLLM, ToolDescription } from './anchor-planner.js';
import { ImportanceScorer } from './importance-scorer.js';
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

describe('AnchorRoutePlanner', () => {
  it('returns null when LLM returns empty candidates', async () => {
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([]),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });
    const tools: ToolDescription[] = [];

    const result = await planner.findMiddleAnchor(start, goal, tools, scorer);

    expect(result).toBeNull();
    expect(llm.suggestIntermediateEntities).toHaveBeenCalledOnce();
  });

  it('returns null when LLM call throws', async () => {
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockRejectedValue(new Error('LLM unavailable')),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });
    const tools: ToolDescription[] = [];

    const result = await planner.findMiddleAnchor(start, goal, tools, scorer);

    expect(result).toBeNull();
  });

  it('returns MiddleAnchorResult when a candidate score exceeds threshold', async () => {
    // draft_output 类型基础分 0.7，超过默认阈值 0.4
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([
        { type: 'draft_output' as DataEntityType, description: 'draft plan' },
      ]),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });
    const tools: ToolDescription[] = [];

    const result = await planner.findMiddleAnchor(start, goal, tools, scorer);

    expect(result).not.toBeNull();
    expect(result!.middleEntity.type).toBe('draft_output');
    expect(result!.middleEntity.summary).toBe('draft plan');
    expect(result!.anchor.id).toMatch(/^middle_anchor_/);
    expect(result!.anchor.name).toBe('user_input -> draft_output');
    expect(result!.anchor.inputEntities).toHaveLength(1);
    expect(result!.anchor.inputEntities[0].type).toBe('user_input');
    // 理念 14：Anchor 无 outputEntity，输出实体由 Transition 承载
    // middleEntity 已验证类型为 draft_output
    expect(result!.middleEntity.type).toBe('draft_output');
  });

  it('returns null when all candidate scores are below threshold', async () => {
    // intermediate_data 基础分 0.3，低于默认阈值 0.4
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([
        { type: 'intermediate_data' as DataEntityType, description: 'low importance data' },
      ]),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });
    const tools: ToolDescription[] = [];

    const result = await planner.findMiddleAnchor(start, goal, tools, scorer);

    expect(result).toBeNull();
  });

  it('selects the highest-scoring candidate among multiple', async () => {
    // draft_output = 0.7, tool_result = 0.5, intermediate_data = 0.3
    // 注意：候选类型不能与 start(user_input) 或 goal(final_output) 相同
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([
        { type: 'intermediate_data' as DataEntityType, description: 'raw text' },
        { type: 'draft_output' as DataEntityType, description: 'draft plan' },
        { type: 'tool_result' as DataEntityType, description: 'tool output' },
      ]),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });
    const tools: ToolDescription[] = [];

    const result = await planner.findMiddleAnchor(start, goal, tools, scorer);

    expect(result).not.toBeNull();
    expect(result!.middleEntity.type).toBe('draft_output');
    expect(result!.middleEntity.summary).toBe('draft plan');
  });

  it('skips candidates identical to start or goal', async () => {
    // 候选中包含与 start/goal 相同的实体，应被跳过
    // 只剩 intermediate_data（0.3 < 0.4），返回 null
    const start = createEntity({ id: 'u1', type: 'user_input', summary: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output', summary: 'answer' });

    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([
        { type: 'user_input' as DataEntityType, description: 'hello' },
        { type: 'final_output' as DataEntityType, description: 'answer' },
        { type: 'intermediate_data' as DataEntityType, description: 'unused intermediate' },
      ]),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm);

    const tools: ToolDescription[] = [];
    const result = await planner.findMiddleAnchor(start, goal, tools, scorer);

    expect(result).toBeNull();
  });

  it('respects a custom importance threshold', async () => {
    // draft_output = 0.7，高阈值 0.8 时应返回 null
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([
        { type: 'draft_output' as DataEntityType, description: 'draft' },
      ]),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm, 0.8);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });
    const tools: ToolDescription[] = [];

    const result = await planner.findMiddleAnchor(start, goal, tools, scorer);

    expect(result).toBeNull();
  });

  it('passes repository to scorer when provided', async () => {
    const repositoryEntity = createEntity({
      id: 'dep-1',
      type: 'user_input',
      summary: 'original input',
    });
    const repository = {
      findById: vi.fn((id: string) =>
        id === repositoryEntity.id ? repositoryEntity : undefined,
      ),
    };

    // 候选实体依赖 user_input，深度加成后分数更高
    const llm: PlanningLLM = {
      suggestIntermediateEntities: vi.fn().mockResolvedValue([
        { type: 'tool_result' as DataEntityType, description: 'search results' },
      ]),
    };
    const scorer = new ImportanceScorer();
    const planner = new AnchorRoutePlanner(llm);

    const start = createEntity({ id: 'u1', type: 'user_input', content: 'hello' });
    const goal = createEntity({ id: 'g1', type: 'final_output' });
    const tools: ToolDescription[] = [];

    // tool_result 基础分 0.5，已超过阈值 0.4
    const result = await planner.findMiddleAnchor(start, goal, tools, scorer, repository);

    expect(result).not.toBeNull();
    expect(result!.middleEntity.type).toBe('tool_result');
  });
});