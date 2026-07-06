import { describe, it, expect } from 'vitest';
import { StanceTransformer } from './stance-transformer.js';
import type { DataEntity } from './types.js';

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

describe('StanceTransformer', () => {
  const transformer = new StanceTransformer();

  it('should transform draft_output into final_output with string stance', () => {
    const draft = createEntity({
      id: 'draft-1',
      type: 'draft_output',
      content: 'Hello world',
    });
    const stance = createEntity({
      id: 'stance-1',
      type: 'system_stance',
      content: 'professional',
    });

    const result = transformer.transform(draft, stance);

    expect(result.type).toBe('final_output');
    expect(result.content).toContain('Hello world');
    expect(result.content).toContain('professional');
    expect(result.dependencies).toContain(stance.id);
  });

  it('should record the system_stance id as a dependency', () => {
    const draft = createEntity({
      id: 'draft-2',
      type: 'draft_output',
      content: 'Draft text',
      dependencies: ['some-input'],
    });
    const stance = createEntity({
      id: 'stance-2',
      type: 'system_stance',
      content: 'friendly',
    });

    const result = transformer.transform(draft, stance);

    expect(result.dependencies).toEqual(['some-input', stance.id]);
  });

  it('should throw when draftOutput type is not draft_output', () => {
    const draft = createEntity({
      id: 'draft-3',
      type: 'user_input',
      content: 'Invalid',
    });
    const stance = createEntity({
      id: 'stance-3',
      type: 'system_stance',
      content: 'strict',
    });

    expect(() => transformer.transform(draft, stance)).toThrow(
      'Expected draftOutput type to be "draft_output"',
    );
  });

  it('should throw when systemStance type is not system_stance', () => {
    const draft = createEntity({
      id: 'draft-4',
      type: 'draft_output',
      content: 'Draft',
    });
    const stance = createEntity({
      id: 'intermediate-1',
      type: 'intermediate_data',
      content: 'strict',
    });

    expect(() => transformer.transform(draft, stance)).toThrow(
      'Expected systemStance type to be "system_stance"',
    );
  });

  it('should apply object stance with tone and style', () => {
    const draft = createEntity({
      id: 'draft-5',
      type: 'draft_output',
      content: 'Hi there',
    });
    const stance = createEntity({
      id: 'stance-5',
      type: 'system_stance',
      content: { tone: 'warm', style: 'casual' },
    });

    const result = transformer.transform(draft, stance);

    expect(result.type).toBe('final_output');
    expect(result.content).toContain('Hi there');
    expect(result.content).toContain('tone: warm');
    expect(result.content).toContain('style: casual');
    expect(result.dependencies).toContain(stance.id);
  });
});
