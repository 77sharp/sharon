/**
 * EntityParser 单元测试
 * 覆盖规则实体提取、user_profile 维护、目标推断与 LLM 补充提取
 */

import { describe, it, expect, vi } from 'vitest';
import { EntityParser, type EntityExtractionLLM } from './entity-parser.js';
import { EntityRepositoryImpl } from './entity-repository.js';
import type { DataEntity, DataEntityType } from './types.js';

async function parse(input: string, llm?: EntityExtractionLLM) {
  const repository = new EntityRepositoryImpl();
  const parser = new EntityParser({ llm });
  const result = await parser.parseUserInput(input, 'session-1', repository);
  return { result, repository };
}

function findEntitiesOfType(entities: DataEntity[], type: DataEntityType): DataEntity[] {
  return entities.filter((e) => e.type === type);
}

describe('EntityParser', () => {
  it('wraps user input and system stance as data entities', async () => {
    const { result, repository } = await parse('hello world');

    expect(result.userInput.type).toBe('user_input');
    expect(result.userInput.content).toBe('hello world');
    expect(result.systemStance.type).toBe('system_stance');
    expect(repository.getAll()).toHaveLength(2);
  });

  it('extracts file paths with known extensions', async () => {
    const { repository } = await parse('请查看 ./docs/readme.md 和 src/core/agent.ts');

    const files = findEntitiesOfType(repository.getAll(), 'file');
    expect(files).toHaveLength(2);
    expect(files.map((f) => f.content)).toContain('./docs/readme.md');
    expect(files.map((f) => f.content)).toContain('src/core/agent.ts');
  });

  it('extracts URLs as document entities', async () => {
    const { repository } = await parse('参考 https://example.com/page 和 http://localhost:7333/api');

    const docs = findEntitiesOfType(repository.getAll(), 'document');
    const urls = docs.filter((d) => typeof d.content === 'string' && d.content.startsWith('http'));
    expect(urls).toHaveLength(2);
    expect(urls.map((u) => u.content)).toContain('https://example.com/page');
  });

  it('extracts fenced code blocks as document entities', async () => {
    const { repository } = await parse('```typescript\nconst x = 1;\n```');

    const docs = findEntitiesOfType(repository.getAll(), 'document');
    expect(docs).toHaveLength(1);
    expect(docs[0].content).toEqual({ language: 'typescript', code: 'const x = 1;' });
  });

  it('extracts email addresses as user_profile entities', async () => {
    const { repository } = await parse('联系我 user@example.com');

    const profiles = findEntitiesOfType(repository.getAll(), 'user_profile');
    const withEmail = profiles.filter(
      (p) => typeof p.content === 'object' && p.content && 'email' in p.content,
    );
    expect(withEmail).toHaveLength(1);
    expect((withEmail[0].content as Record<string, unknown>).email).toBe('user@example.com');
  });

  it('maintains user name in user_profile entity', async () => {
    const { repository } = await parse('你好，我叫张三');

    const profiles = findEntitiesOfType(repository.getAll(), 'user_profile');
    const nameProfile = profiles.find(
      (p) => typeof p.content === 'object' && p.content && 'name' in p.content,
    );
    expect(nameProfile).toBeDefined();
    expect((nameProfile!.content as Record<string, unknown>).name).toBe('张三');
  });

  it('updates existing user_profile name while keeping other fields', async () => {
    const repository = new EntityRepositoryImpl();
    repository.add({
      id: 'profile-1',
      type: 'user_profile',
      content: { email: 'old@example.com', preference: 'dark' },
      provenance: { anchorId: 'entity-parser', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: 'Existing profile',
    });

    const parser = new EntityParser();
    await parser.parseUserInput('我是李四', 'session-1', repository);

    const profiles = findEntitiesOfType(repository.getAll(), 'user_profile');
    expect(profiles).toHaveLength(1);
    expect(profiles[0].content).toEqual({
      email: 'old@example.com',
      preference: 'dark',
      name: '李四',
    });
  });

  it('infers outline goal entity from keywords', async () => {
    const { result, repository } = await parse('请为这份文档生成大纲');

    expect(result.inferredGoal).toBeDefined();
    expect(result.inferredGoal!.type).toBe('document');
    expect(result.inferredGoal!.summary).toContain('outline');
    const goals = repository.getAll().filter((e) => e.type === 'document' && e.summary.includes('outline'));
    expect(goals).toHaveLength(1);
  });

  it('uses LLM to supplement entities when rule extraction is insufficient', async () => {
    const llm: EntityExtractionLLM = {
      extractEntities: vi.fn().mockResolvedValue([
        { type: 'file', content: '/opt/data.csv', summary: 'CSV data file' },
      ]),
    };

    const { repository } = await parse('请处理附件中的数据', llm);

    const files = findEntitiesOfType(repository.getAll(), 'file');
    expect(files).toHaveLength(1);
    expect(files[0].content).toBe('/opt/data.csv');
    expect(files[0].provenance.llm).toBe(true);
    expect(llm.extractEntities).toHaveBeenCalledTimes(1);
  });

  it('deduplicates LLM entities against rule-extracted entities', async () => {
    const llm: EntityExtractionLLM = {
      extractEntities: vi.fn().mockResolvedValue([
        { type: 'file', content: './docs/readme.md', summary: 'Duplicate readme' },
        { type: 'document', content: 'https://extra.com', summary: 'Extra URL' },
      ]),
    };

    const { repository } = await parse('打开 ./docs/readme.md', llm);

    const files = findEntitiesOfType(repository.getAll(), 'file');
    expect(files).toHaveLength(1);
    expect(files[0].content).toBe('./docs/readme.md');

    const docs = findEntitiesOfType(repository.getAll(), 'document');
    expect(docs).toHaveLength(1);
    expect(docs[0].content).toBe('https://extra.com');
  });

  it('does not break when LLM extraction fails', async () => {
    const llm: EntityExtractionLLM = {
      extractEntities: vi.fn().mockRejectedValue(new Error('LLM unavailable')),
    };

    const { result, repository } = await parse('你好', llm);

    expect(result.userInput.content).toBe('你好');
    expect(repository.getAll().length).toBeGreaterThanOrEqual(2);
  });

  it('ignores invalid LLM candidate entries', async () => {
    const llm: EntityExtractionLLM = {
      extractEntities: vi.fn().mockResolvedValue([
        { type: 'file', content: '/valid.txt', summary: 'Valid' },
        { type: 'invalid_type' as DataEntityType, content: 'bad' },
        { type: 'file' as DataEntityType, content: undefined },
      ]),
    };

    const { repository } = await parse('测试', llm);

    const files = findEntitiesOfType(repository.getAll(), 'file');
    expect(files).toHaveLength(1);
    expect(files[0].content).toBe('/valid.txt');
  });

  it('predicts goal entities for simple conversation input', async () => {
    const { result } = await parse('你好');

    expect(result.predictedGoalEntities).toBeDefined();
    expect(Array.isArray(result.predictedGoalEntities)).toBe(true);
    // 简单对话应至少预测 draft_output 回复文本实体
    const draftOutputs = result.predictedGoalEntities.filter((e) => e.type === 'draft_output');
    expect(draftOutputs.length).toBeGreaterThanOrEqual(1);
    expect(draftOutputs[0].summary).toContain('draft_output');
  });

  it('predicts goal entities for document task input with outline keyword', async () => {
    const { result } = await parse('请为这个文件生成大纲');

    expect(result.predictedGoalEntities).toBeDefined();
    expect(Array.isArray(result.predictedGoalEntities)).toBe(true);
    // 文档任务应预测 draft_output 和 document 实体
    const draftOutputs = result.predictedGoalEntities.filter((e) => e.type === 'draft_output');
    expect(draftOutputs.length).toBeGreaterThanOrEqual(1);
    const documents = result.predictedGoalEntities.filter((e) => e.type === 'document');
    expect(documents.length).toBeGreaterThanOrEqual(1);
    // 大纲关键词应映射为 outline 子类型
    expect(documents.some((d) => d.summary.toLowerCase().includes('outline'))).toBe(true);
  });
});
