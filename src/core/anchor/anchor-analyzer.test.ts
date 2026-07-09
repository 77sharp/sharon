/**
 * AnchorAnalyzer 单元测试
 * 覆盖 analyzeAnchor / analyzeStartAnchor / predictGoalAnchor 三种分析方法
 */

import { describe, it, expect } from 'vitest';
import { AnchorAnalyzer } from './anchor-analyzer.js';
import { EntityRepositoryImpl } from './entity-repository.js';
import type { Anchor, DataEntity, EntityRequirement } from './types.js';

function makeRequirement(partial: Partial<EntityRequirement> & { type: EntityRequirement['type'] }): EntityRequirement {
  return {
    mustExist: true,
    description: `requirement for ${partial.type}`,
    ...partial,
  };
}

function makeAnchor(partial: Partial<Anchor> & { id: string }): Anchor {
  return {
    name: partial.id,
    inputEntities: [makeRequirement({ type: 'user_input', description: 'user input text' })],
    outputEntity: makeRequirement({ type: 'final_output', description: 'final reply' }),
    ...partial,
  };
}

function makeEntity(partial: Partial<DataEntity> & { id: string; type: DataEntity['type'] }): DataEntity {
  return {
    content: '',
    provenance: { anchorId: 'test' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...partial,
  };
}

describe('AnchorAnalyzer', () => {
  const analyzer = new AnchorAnalyzer();

  // ===== analyzeAnchor =====

  describe('analyzeAnchor', () => {
    it('returns correct input/output entities for a given Anchor', () => {
      const anchor = makeAnchor({
        id: 'a1',
        inputEntities: [
          makeRequirement({ type: 'user_input', description: 'user query' }),
          makeRequirement({ type: 'file', description: 'source file' }),
        ],
        outputEntity: makeRequirement({ type: 'document', subtype: 'outline', description: 'outline doc' }),
      });

      const { inputEntities, outputEntities } = analyzer.analyzeAnchor(anchor);

      // 输入实体：数量与类型正确
      expect(inputEntities).toHaveLength(2);
      expect(inputEntities[0].type).toBe('user_input');
      expect(inputEntities[1].type).toBe('file');

      // 输出实体：单个，类型正确
      expect(outputEntities).toHaveLength(1);
      expect(outputEntities[0].type).toBe('document');
    });

    it('sets summary to description and empty content for stubs', () => {
      const anchor = makeAnchor({
        id: 'a2',
        inputEntities: [
          makeRequirement({ type: 'user_input', description: 'the user query text' }),
        ],
        outputEntity: makeRequirement({ type: 'final_output', description: 'the final reply' }),
      });

      const { inputEntities, outputEntities } = analyzer.analyzeAnchor(anchor);

      // 输入实体：summary = description，content 为空
      expect(inputEntities[0].summary).toBe('the user query text');
      expect(inputEntities[0].content).toBe('');

      // 输出实体：summary = description，content 为空
      expect(outputEntities[0].summary).toBe('the final reply');
      expect(outputEntities[0].content).toBe('');
    });

    it('sets provenance anchorId and verified=false on all entities', () => {
      const anchor = makeAnchor({ id: 'a3' });
      const { inputEntities, outputEntities } = analyzer.analyzeAnchor(anchor);

      for (const e of [...inputEntities, ...outputEntities]) {
        expect(e.provenance.anchorId).toBe('a3');
        expect(e.verified).toBe(false);
      }
    });
  });

  // ===== analyzeStartAnchor =====

  describe('analyzeStartAnchor', () => {
    it('returns relevant entities from repository', () => {
      const repo = new EntityRepositoryImpl();
      const userInput = makeEntity({ id: 'u1', type: 'user_input', content: 'hello' });
      const stance = makeEntity({ id: 's1', type: 'system_stance' });
      const file = makeEntity({ id: 'f1', type: 'file', content: './readme.md' });
      repo.add(userInput);
      repo.add(stance);
      repo.add(file);

      const entities = analyzer.analyzeStartAnchor('hello', repo);

      // 返回仓库中所有相关实体
      expect(entities).toHaveLength(3);
      expect(entities.map((e) => e.type)).toContain('user_input');
      expect(entities.map((e) => e.type)).toContain('system_stance');
      expect(entities.map((e) => e.type)).toContain('file');
    });

    it('creates user_input entity when none exists in repository', () => {
      const repo = new EntityRepositoryImpl();
      const stance = makeEntity({ id: 's1', type: 'system_stance' });
      repo.add(stance);

      const entities = analyzer.analyzeStartAnchor('你好世界', repo);

      // 应包含已有的 system_stance + 新建的 user_input
      expect(entities).toHaveLength(2);
      const userInput = entities.find((e) => e.type === 'user_input');
      expect(userInput).toBeDefined();
      expect(userInput!.content).toBe('你好世界');
      expect(userInput!.summary).toContain('你好世界');

      // 不应写入仓库
      expect(repo.findByType('user_input')).toHaveLength(0);
    });

    it('returns only repository entities when user_input already exists', () => {
      const repo = new EntityRepositoryImpl();
      const existingInput = makeEntity({ id: 'u1', type: 'user_input', content: 'existing' });
      repo.add(existingInput);

      const entities = analyzer.analyzeStartAnchor('new input', repo);

      // 已有 user_input 时不再创建新的
      expect(entities).toHaveLength(1);
      expect(entities[0].id).toBe('u1');
    });

    it('returns user_input and system_stance when repository is empty', () => {
      const repo = new EntityRepositoryImpl();

      const entities = analyzer.analyzeStartAnchor('你好', repo);

      // 空仓库时应至少返回 user_input 和 system_stance
      expect(entities).toHaveLength(2);
      expect(entities.map((e) => e.type)).toContain('user_input');
      expect(entities.map((e) => e.type)).toContain('system_stance');

      // user_input 内容应为传入的输入
      const userInput = entities.find((e) => e.type === 'user_input');
      expect(userInput).toBeDefined();
      expect(userInput!.content).toBe('你好');

      // 不应写入仓库
      expect(repo.getAll()).toHaveLength(0);
    });
  });

  // ===== predictGoalAnchor =====

  describe('predictGoalAnchor', () => {
    it('predicts draft_output entity for simple dialogue (你好)', async () => {
      const startEntities: DataEntity[] = [
        makeEntity({ id: 'u1', type: 'user_input', content: '你好' }),
        makeEntity({ id: 's1', type: 'system_stance' }),
      ];

      const goals = await analyzer.predictGoalAnchor('你好', startEntities);

      // 简单对话 → 预测 draft_output 回复文本实体
      const draftOutputs = goals.filter((e) => e.type === 'draft_output');
      expect(draftOutputs).toHaveLength(1);
      expect(draftOutputs[0].summary).toContain('draft_output');
    });

    it('predicts document with outline for 大纲 keyword (帮我写一个大纲)', async () => {
      const startEntities: DataEntity[] = [
        makeEntity({ id: 'u1', type: 'user_input', content: '帮我写一个大纲' }),
      ];

      const goals = await analyzer.predictGoalAnchor('帮我写一个大纲', startEntities);

      // 应预测 document 实体，且 summary 包含 outline
      const docs = goals.filter((e) => e.type === 'document');
      expect(docs).toHaveLength(1);
      expect(docs[0].summary).toContain('outline');
    });

    it('predicts document with summary for 总结 keyword (总结这篇文章)', async () => {
      const startEntities: DataEntity[] = [
        makeEntity({ id: 'u1', type: 'user_input' }),
      ];

      const goals = await analyzer.predictGoalAnchor('总结这篇文章', startEntities);

      // 应预测 document 实体，且 summary 包含 summary
      const docs = goals.filter((e) => e.type === 'document');
      expect(docs).toHaveLength(1);
      expect(docs[0].summary).toContain('summary');
    });

    it('predicts document with translation for 翻译 keyword', async () => {
      const goals = await analyzer.predictGoalAnchor('请翻译这段文字', []);

      const docs = goals.filter((e) => e.type === 'document');
      expect(docs).toHaveLength(1);
      expect(docs[0].summary).toContain('translation');
    });

    it('always predicts draft_output entity even when keyword matches', async () => {
      const goals = await analyzer.predictGoalAnchor('帮我写一个大纲', []);

      // 即使匹配到关键词，也应始终包含 draft_output
      const draftOutputs = goals.filter((e) => e.type === 'draft_output');
      expect(draftOutputs).toHaveLength(1);
    });

    it('predicts document for file path input without task keywords', async () => {
      const goals = await analyzer.predictGoalAnchor('请处理 ./data/report.md', []);

      const docs = goals.filter((e) => e.type === 'document');
      expect(docs).toHaveLength(1);
    });

    it('sets provenance to anchorId=anchor-analyzer and llm=true on all predicted entities', async () => {
      const goals = await analyzer.predictGoalAnchor('帮我写一个大纲', []);

      for (const e of goals) {
        expect(e.provenance.anchorId).toBe('anchor-analyzer');
        expect(e.provenance.llm).toBe(true);
        expect(e.verified).toBe(false);
        expect(e.dependencies).toEqual([]);
      }
    });
  });
});
