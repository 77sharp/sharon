/**
 * EntityManagerModule 单元测试
 *
 * 覆盖：
 * 1. 实体生命周期管理（shouldEvict / evictIrrelevant / getActiveEntities）
 * 2. RAG-lite 语义检索（search / enrichStartEntities / findByRelevance）
 * 3. 关键词召回（keywordRecall）
 * 4. 受保护实体不被清理
 * 5. 依赖活跃性保护
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EntityManagerModule } from './entity-manager-module.js';
import type { EntityManagerTaskContext } from './entity-manager-module.js';
import { EntityRepositoryImpl } from '../anchor/entity-repository.js';
import type { DataEntity, EntityRepository } from '../anchor/types.js';
import * as fs from 'node:fs';

// Mock fs.promises to avoid actual disk I/O during tests
vi.mock('node:fs', { spy: true });
vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

/** 创建测试用实体 */
function makeEntity(overrides: Partial<DataEntity> & { id: string; type: DataEntity['type'] }): DataEntity {
  return {
    content: '',
    provenance: { anchorId: 'test' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
    ...overrides,
  };
}

/** 创建任务上下文 */
function makeTaskContext(startTypes: string[], goalTypes: string[]): EntityManagerTaskContext {
  return {
    startTypes: new Set(startTypes as any),
    goalTypes: new Set(goalTypes as any),
  };
}

describe('EntityManagerModule', () => {
  let module: EntityManagerModule;
  let repo: EntityRepository;

  beforeEach(() => {
    // 使用低阈值便于测试
    module = new EntityManagerModule({ evictThreshold: 0.5 });
    repo = new EntityRepositoryImpl();
  });

  // ==================================================================
  // 实体生命周期管理
  // ==================================================================

  describe('shouldEvict', () => {
    it('受保护类型不清理（user_input）', () => {
      const entity = makeEntity({ id: 'u1', type: 'user_input', content: 'hello' });
      const ctx = makeTaskContext([], []);
      expect(module.shouldEvict(entity, ctx, repo)).toBe(false);
    });

    it('受保护类型不清理（system_stance）', () => {
      const entity = makeEntity({ id: 's1', type: 'system_stance', content: 'friendly' });
      const ctx = makeTaskContext([], []);
      expect(module.shouldEvict(entity, ctx, repo)).toBe(false);
    });

    it('受保护类型不清理（user_profile）', () => {
      const entity = makeEntity({ id: 'up1', type: 'user_profile', content: 'user' });
      const ctx = makeTaskContext([], []);
      expect(module.shouldEvict(entity, ctx, repo)).toBe(false);
    });

    it('被其他实体依赖时不清理', () => {
      const target = makeEntity({ id: 't1', type: 'tool_result', summary: 'some result' });
      const dependent = makeEntity({
        id: 'd1',
        type: 'intermediate_data',
        dependencies: ['t1'],
      });
      repo.add(target);
      repo.add(dependent);
      const ctx = makeTaskContext(['intermediate_data'], ['final_output']);
      // t1 被依赖，不应被清理
      expect(module.shouldEvict(target, ctx, repo)).toBe(false);
    });

    it('低价值无依赖实体可被清理', () => {
      // intermediate_data 基础分 0.3，不命中 task 类型 → 0.3 * 0.5 = 0.15 < 0.5
      const entity = makeEntity({
        id: 'i1',
        type: 'intermediate_data',
        summary: 'some old data',
      });
      repo.add(entity);
      const ctx = makeTaskContext(['user_input'], ['final_output']);
      expect(module.shouldEvict(entity, ctx, repo)).toBe(true);
    });

    it('高价值实体不清理', () => {
      // final_output 基础分 0.9，命中 goalType → 0.9 * 1.5 = 1.35 钳位到 1.0 > 0.5
      const entity = makeEntity({
        id: 'f1',
        type: 'final_output',
        summary: 'task result',
      });
      repo.add(entity);
      const ctx = makeTaskContext(['user_input'], ['final_output']);
      expect(module.shouldEvict(entity, ctx, repo)).toBe(false);
    });

    it('protectedEntityIds 中的实体不清理', () => {
      const entity = makeEntity({
        id: 'protected1',
        type: 'tool_result',
        summary: 'old but protected',
      });
      repo.add(entity);
      const ctx = makeTaskContext(['user_input'], ['final_output']);
      const protectedIds = new Set(['protected1']);
      expect(module.shouldEvict(entity, ctx, repo, protectedIds)).toBe(false);
    });
  });

  describe('evictIrrelevant', () => {
    it('清理低价值实体并保留高价值实体', async () => {
      const keepEntity = makeEntity({
        id: 'keep1',
        type: 'document',
        summary: 'important document',
        content: 'x'.repeat(200000), // 大文件加分
      });
      const evictEntity = makeEntity({
        id: 'evict1',
        type: 'intermediate_data',
        summary: 'old intermediate data',
      });
      const protectedEntity = makeEntity({
        id: 'u1',
        type: 'user_input',
        content: 'task',
      });
      repo.add(keepEntity);
      repo.add(evictEntity);
      repo.add(protectedEntity);

      const ctx = makeTaskContext(['user_input'], ['document']);
      const count = await module.evictIrrelevant(ctx, repo);

      expect(count).toBe(1);
      expect(repo.findById('evict1')).toBeUndefined();
      expect(repo.findById('keep1')).toBeDefined();
      expect(repo.findById('u1')).toBeDefined();
    });

    it('无实体时返回 0', async () => {
      const ctx = makeTaskContext([], []);
      const count = await module.evictIrrelevant(ctx, repo);
      expect(count).toBe(0);
    });

    it('全部受保护时返回 0', async () => {
      repo.add(makeEntity({ id: 'u1', type: 'user_input', content: 'task' }));
      repo.add(makeEntity({ id: 's1', type: 'system_stance', content: 'friendly' }));
      const ctx = makeTaskContext(['user_input'], ['final_output']);
      const count = await module.evictIrrelevant(ctx, repo);
      expect(count).toBe(0);
    });
  });

  describe('getActiveEntities', () => {
    it('排除应清理的实体', () => {
      repo.add(makeEntity({ id: 'u1', type: 'user_input', content: 'task' }));
      repo.add(makeEntity({
        id: 'i1',
        type: 'intermediate_data',
        summary: 'old data',
      }));
      repo.add(makeEntity({
        id: 'd1',
        type: 'document',
        summary: 'important doc',
        content: 'x'.repeat(200000),
      }));

      const ctx = makeTaskContext(['user_input'], ['document']);
      const active = module.getActiveEntities(ctx, repo);

      expect(active.length).toBe(2);
      expect(active.find((e) => e.id === 'u1')).toBeDefined();
      expect(active.find((e) => e.id === 'd1')).toBeDefined();
      expect(active.find((e) => e.id === 'i1')).toBeUndefined();
    });
  });

  // ==================================================================
  // RAG-lite 语义检索
  // ==================================================================

  describe('search (关键词召回)', () => {
    it('关键词匹配 entity.summary', async () => {
      repo.add(makeEntity({
        id: 'e1',
        type: 'document',
        summary: '佛得角的地理和人口数据',
        content: 'Cape Verde is an island country',
      }));
      repo.add(makeEntity({
        id: 'e2',
        type: 'document',
        summary: 'Python 编程语言教程',
        content: 'Python is a programming language',
      }));

      const results = await module.search('佛得角 地理', repo, 5);

      expect(results.length).toBeGreaterThan(0);
      expect(results[0].entity.id).toBe('e1');
    });

    it('关键词匹配 entity.tags', async () => {
      repo.add(makeEntity({
        id: 'e3',
        type: 'tool_result',
        summary: 'search results',
        tags: ['weather', 'forecast'],
      }));

      const results = await module.search('weather forecast', repo, 5);
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].entity.id).toBe('e3');
    });

    it('无匹配时返回空数组', async () => {
      repo.add(makeEntity({
        id: 'e4',
        type: 'document',
        summary: 'unrelated content',
      }));
      const results = await module.search('quantum physics', repo, 5);
      expect(results.length).toBe(0);
    });

    it('受保护类型不参与搜索结果', async () => {
      repo.add(makeEntity({
        id: 'u1',
        type: 'user_input',
        summary: '佛得角的地理',
        content: '佛得角',
      }));
      repo.add(makeEntity({
        id: 'e5',
        type: 'document',
        summary: '佛得角的地理和人口数据',
      }));

      const results = await module.search('佛得角', repo, 5);
      // user_input 是受保护类型，不应出现在搜索结果中
      expect(results.find((r) => r.entity.id === 'u1')).toBeUndefined();
      expect(results.find((r) => r.entity.id === 'e5')).toBeDefined();
    });

    it('maxResults 限制返回数量', async () => {
      for (let i = 0; i < 10; i++) {
        repo.add(makeEntity({
          id: `doc${i}`,
          type: 'document',
          summary: `佛得角 data ${i}`,
        }));
      }
      const results = await module.search('佛得角', repo, 3);
      expect(results.length).toBe(3);
    });
  });

  describe('enrichStartEntities', () => {
    it('合并语义相关实体（去重）', async () => {
      const existing = makeEntity({
        id: 'u1',
        type: 'user_input',
        content: '搜索佛得角的资料',
      });
      repo.add(makeEntity({
        id: 'doc1',
        type: 'document',
        summary: '佛得角地理概况',
      }));

      const enriched = await module.enrichStartEntities(
        '搜索佛得角的资料',
        [existing],
        repo,
      );

      // 原有实体保留
      expect(enriched.find((e) => e.id === 'u1')).toBeDefined();
      // 检索到的实体被补充
      expect(enriched.find((e) => e.id === 'doc1')).toBeDefined();
    });

    it('无相关实体时返回原始列表', async () => {
      const existing = makeEntity({
        id: 'u1',
        type: 'user_input',
        content: 'hello',
      });
      repo.add(makeEntity({
        id: 'doc2',
        type: 'document',
        summary: 'quantum mechanics',
      }));

      const enriched = await module.enrichStartEntities(
        'hello world',
        [existing],
        repo,
      );

      expect(enriched.length).toBe(1);
      expect(enriched[0].id).toBe('u1');
    });

    it('已存在的实体不重复添加', async () => {
      const doc = makeEntity({
        id: 'doc3',
        type: 'document',
        summary: '佛得角旅游指南',
      });
      repo.add(doc);

      const enriched = await module.enrichStartEntities(
        '佛得角旅游',
        [doc],
        repo,
      );

      expect(enriched.length).toBe(1);
    });
  });

  describe('findByRelevance', () => {
    it('根据目标实体描述检索相关实体', async () => {
      repo.add(makeEntity({
        id: 'doc4',
        type: 'document',
        summary: 'Cape Verde travel guide',
      }));
      repo.add(makeEntity({
        id: 'doc5',
        type: 'document',
        summary: 'Python programming tutorial',
      }));

      const goalEntities = [
        makeEntity({
          id: 'goal1',
          type: 'document',
          summary: 'Cape Verde travel guide',
        }),
      ];

      const results = await module.findByRelevance([], goalEntities, repo);
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].entity.id).toBe('doc4');
    });

    it('目标实体无描述时返回空', async () => {
      const goalEntities = [
        makeEntity({ id: 'goal2', type: 'final_output', summary: '', content: '' }),
      ];
      const results = await module.findByRelevance([], goalEntities, repo);
      expect(results.length).toBe(0);
    });
  });

  // ==================================================================
  // 工具方法
  // ==================================================================

  describe('getEvictThreshold', () => {
    it('返回配置的阈值', () => {
      expect(module.getEvictThreshold()).toBe(0.5);
    });

    it('默认阈值为 0.15', () => {
      const defaultModule = new EntityManagerModule();
      expect(defaultModule.getEvictThreshold()).toBe(0.15);
    });
  });
});
