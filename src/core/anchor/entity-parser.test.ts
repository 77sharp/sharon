/**
 * EntityParser 单元测试
 * 覆盖规则实体提取、user_entity 持久化维护、目标推断与 LLM 补充提取
 */

import { describe, it, expect, vi } from 'vitest';
import { EntityParser, type EntityExtractionLLM } from './entity-parser.js';
import { EntityRepositoryImpl } from './entity-repository.js';
import type { DataEntity, DataEntityType, UserEntityContent } from './types.js';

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
    expect(result.userEntity.type).toBe('user_entity');
    expect(repository.getAll()).toHaveLength(3);
  });

  it('system_stance 包含 currentTime / currentTimeHuman / timezone / environment（spec 理念 10）', async () => {
    const { result } = await parse('你好');

    const content = result.systemStance.content as Record<string, unknown>;
    expect(content.currentTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(typeof content.currentTimeHuman).toBe('string');
    expect(content.currentTimeHuman).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /);
    // 包含星期几（中文）
    expect(content.currentTimeHuman).toMatch(/星期[一二三四五六日]/);
    expect(typeof content.timezone).toBe('string');
    expect(content.timezone.length).toBeGreaterThan(0);

    const env = content.environment as Record<string, unknown>;
    expect(typeof env.workspace).toBe('string');
    expect(env.workspace.length).toBeGreaterThan(0);
    expect(typeof env.os).toBe('string');
    expect(typeof env.nodeVersion).toBe('string');
  });

  it('多轮 parse 时复用 system_stance 但刷新 currentTime', async () => {
    const repository = new EntityRepositoryImpl();
    const parser = new EntityParser();

    const r1 = await parser.parseUserInput('你好', 's1', repository);
    const c1 = r1.systemStance.content as Record<string, unknown>;

    // 等待 ≥1ms 让 ISO 时间戳变化
    await new Promise((resolve) => setTimeout(resolve, 5));

    const r2 = await parser.parseUserInput('在吗', 's1', repository);
    const c2 = r2.systemStance.content as Record<string, unknown>;

    // 复用：id 应相同
    expect(r2.systemStance.id).toBe(r1.systemStance.id);
    // currentTime 已刷新
    expect(c2.currentTime).not.toBe(c1.currentTime);
    // 仓库里只有 1 个 system_stance（不重复 add）
    const stances = repository.getAll().filter((e) => e.type === 'system_stance');
    expect(stances).toHaveLength(1);
  });

  it('用户自定义 stance 基线字段（如 persona）与 currentTime/environment 共存', async () => {
    const repository = new EntityRepositoryImpl();
    const parser = new EntityParser({ systemStance: { tone: 'professional', persona: 'analyst' } });

    const result = await parser.parseUserInput('分析数据', 's1', repository);
    const content = result.systemStance.content as Record<string, unknown>;

    expect(content.tone).toBe('professional');
    expect(content.persona).toBe('analyst');
    expect(content.currentTime).toBeDefined();
    expect(content.environment).toBeDefined();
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

  it('extracts email into user_entity.content.profile.email (no top-level user_profile)', async () => {
    const { result, repository } = await parse('联系我 user@example.com');

    // 不再创建顶层 user_profile 实体
    const topProfiles = findEntitiesOfType(repository.getAll(), 'user_profile');
    expect(topProfiles).toHaveLength(0);

    // 邮箱写入 user_entity.content.profile.email
    const profile = (result.userEntity.content as UserEntityContent).profile;
    expect(profile.email).toBe('user@example.com');
  });

  it('extracts user name into user_entity.content.profile.name', async () => {
    const { result } = await parse('你好，我叫张三');

    const profile = (result.userEntity.content as UserEntityContent).profile;
    expect(profile.name).toBe('张三');
  });

  it('preserves existing user_entity.profile fields across rounds (email kept, name updated)', async () => {
    const repository = new EntityRepositoryImpl();
    const parser = new EntityParser();

    // Round 1: 设定 email
    await parser.parseUserInput('邮箱是 old@example.com', 'session-1', repository);

    // Round 2: 设定 name（应当保留 email）
    await parser.parseUserInput('我是李四', 'session-1', repository);

    const userEntities = findEntitiesOfType(repository.getAll(), 'user_entity');
    expect(userEntities).toHaveLength(1);
    const profile = (userEntities[0].content as UserEntityContent).profile;
    expect(profile.email).toBe('old@example.com');
    expect(profile.name).toBe('李四');
  });

  it('injects user_input into user_entity.content.lastInput and inputHistory on each round', async () => {
    const repository = new EntityRepositoryImpl();
    const parser = new EntityParser();

    const r1 = await parser.parseUserInput('你好', 's1', repository);
    const c1 = r1.userEntity.content as UserEntityContent;
    expect(c1.lastInput).toBe('你好');
    expect(c1.inputHistory).toHaveLength(1);
    expect(c1.inputHistory[0].text).toBe('你好');

    await new Promise((resolve) => setTimeout(resolve, 5));

    const r2 = await parser.parseUserInput('在吗', 's1', repository);
    const c2 = r2.userEntity.content as UserEntityContent;
    expect(c2.lastInput).toBe('在吗');
    expect(c2.inputHistory).toHaveLength(2);
    expect(c2.inputHistory[1].text).toBe('在吗');

    // 仓库中只有 1 个 user_entity（复用不累积）
    const userEntities = findEntitiesOfType(repository.getAll(), 'user_entity');
    expect(userEntities).toHaveLength(1);
  });

  it('reuses existing user_entity across rounds (id 保持一致)', async () => {
    const repository = new EntityRepositoryImpl();
    const parser = new EntityParser();

    const r1 = await parser.parseUserInput('你好', 's1', repository);
    const r2 = await parser.parseUserInput('在吗', 's1', repository);

    expect(r2.userEntity.id).toBe(r1.userEntity.id);
  });

  it('always creates user_entity even when input has no profile info', async () => {
    const { result, repository } = await parse('hello');

    const userEntities = findEntitiesOfType(repository.getAll(), 'user_entity');
    expect(userEntities).toHaveLength(1);
    const content = result.userEntity.content as UserEntityContent;
    expect(content.profile).toEqual({});
    expect(content.lastInput).toBe('hello');
    expect(content.currentIntent).toBe('hello');
    expect(content.inputHistory).toHaveLength(1);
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
    expect(repository.getAll().length).toBeGreaterThanOrEqual(3);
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

  // spec fix-user-input-cumulative Task 3：parseUserInput 标记历史 user_input 为 stale
  it('仓库有 1 条 user_input 时，再次 parseUserInput 应把历史标 stale，新增的不标 stale', async () => {
    const repository = new EntityRepositoryImpl();
    const parser = new EntityParser();

    // Round 1：写入第一条 user_input
    const r1 = await parser.parseUserInput('你好', 's1', repository);
    expect(r1.userInput.stale).toBeFalsy(); // 首条不应被标 stale

    // Round 2：触发历史 stale 标记
    const r2 = await parser.parseUserInput('在吗', 's1', repository);

    // 新 user_input 不应被标 stale
    expect(r2.userInput.stale).toBeFalsy();

    // 仓库里所有 user_input
    const allUserInputs = findEntitiesOfType(repository.getAll(), 'user_input');
    expect(allUserInputs).toHaveLength(2);

    // 找到历史那条和新的那条
    const oldOne = allUserInputs.find((e) => e.id === r1.userInput.id);
    const newOne = allUserInputs.find((e) => e.id === r2.userInput.id);
    expect(oldOne).toBeDefined();
    expect(newOne).toBeDefined();

    // 旧 user_input 应被标 stale
    expect(oldOne!.stale).toBe(true);
    // 新 user_input 不应被标 stale
    expect(newOne!.stale).toBeFalsy();
  });

  it('仓库无 user_input（首次对话）→ parseUserInput 不应报错、不标任何 stale', async () => {
    const repository = new EntityRepositoryImpl();
    const parser = new EntityParser();

    // 验证：仓库为空
    expect(findEntitiesOfType(repository.getAll(), 'user_input')).toHaveLength(0);

    // 首次 parse：不应抛错
    const result = await parser.parseUserInput('hello world', 's1', repository);

    // 仓库里恰好 1 条 user_input
    const allUserInputs = findEntitiesOfType(repository.getAll(), 'user_input');
    expect(allUserInputs).toHaveLength(1);
    // 新 user_input 不应被标 stale
    expect(allUserInputs[0].stale).toBeFalsy();
    expect(result.userInput.stale).toBeFalsy();
  });
});
