/**
 * FsEntityRepository 单元测试
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FsEntityRepository, ENTITIES_ROOT, QUARANTINE_DIR } from './fs-entity-repository.js';
import type { DataEntity } from './types.js';

function makeEntity(overrides: Partial<DataEntity> = {}): DataEntity {
  return {
    id: `e_${randomUUID().slice(0, 8)}`,
    type: 'user_input',
    content: 'hello',
    provenance: { anchorId: 'test', llm: false },
    verified: true,
    dependencies: [],
    createdAt: Date.now(),
    summary: 'test entity',
    ...overrides,
  };
}

describe('FsEntityRepository', () => {
  let tmpDir: string;
  let repo: FsEntityRepository;

  beforeEach(async () => {
    tmpDir = path.join('/tmp', `sharon-fs-repo-test-${Date.now()}-${randomUUID().slice(0, 6)}`);
    await fs.mkdir(tmpDir, { recursive: true });
    repo = new FsEntityRepository({
      rootDir: tmpDir,
      sessionId: 'test_session',
    });
  });

  afterEach(async () => {
    await repo.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  describe('基础 CRUD（内存层）', () => {
    it('add / findById / getAll', () => {
      const e = makeEntity({ id: 'a1' });
      repo.add(e);
      expect(repo.findById('a1')).toBe(e);
      expect(repo.getAll()).toHaveLength(1);
    });

    it('findByType 按类型筛选', () => {
      repo.add(makeEntity({ id: 'u1', type: 'user_input' }));
      repo.add(makeEntity({ id: 'd1', type: 'document' }));
      expect(repo.findByType('user_input')).toHaveLength(1);
      expect(repo.findByType('document')).toHaveLength(1);
      expect(repo.findByType('tool_result')).toHaveLength(0);
    });

    it('findByDependency 查找依赖某实体的实体', () => {
      repo.add(makeEntity({ id: 'parent', type: 'user_input' }));
      repo.add(makeEntity({ id: 'child', type: 'document', dependencies: ['parent'] }));
      repo.add(makeEntity({ id: 'unrelated', type: 'document', dependencies: [] }));
      expect(repo.findByDependency('parent')).toHaveLength(1);
      expect(repo.findByDependency('parent')[0].id).toBe('child');
    });

    it('update 改 entity', () => {
      const e = makeEntity({ id: 'x1', content: 'old' });
      repo.add(e);
      repo.update({ ...e, content: 'new', updatedAt: Date.now() });
      expect(repo.findById('x1')?.content).toBe('new');
    });

    it('update 不存在的实体抛错', () => {
      expect(() => repo.update(makeEntity({ id: 'missing' }))).toThrow();
    });

    it('restore 完整替换', () => {
      repo.add(makeEntity({ id: 'a' }));
      repo.restore([makeEntity({ id: 'b' })]);
      expect(repo.findById('a')).toBeUndefined();
      expect(repo.findById('b')).toBeDefined();
    });
  });

  describe('fs 持久化', () => {
    it('add 后文件落盘', async () => {
      const e = makeEntity({ id: 'persist1' });
      repo.add(e);
      await repo.flush();
      const filePath = path.join(tmpDir, 'test_session', 'persist1.json');
      const stat = await fs.stat(filePath);
      expect(stat.isFile()).toBe(true);
    });

    it('remove 后文件删除', async () => {
      const e = makeEntity({ id: 'remove1' });
      repo.add(e);
      await repo.flush();
      await repo.remove('remove1');
      await repo.flush();
      const filePath = path.join(tmpDir, 'test_session', 'remove1.json');
      await expect(fs.access(filePath)).rejects.toThrow();
    });

    it('hydrate 恢复所有实体', async () => {
      const e1 = makeEntity({ id: 'h1', content: 'first' });
      const e2 = makeEntity({ id: 'h2', content: 'second', type: 'document' });
      repo.add(e1);
      repo.add(e2);
      await repo.flush();

      // 模拟重启
      const repo2 = new FsEntityRepository({
        rootDir: tmpDir,
        sessionId: 'test_session',
      });
      await repo2.hydrate();
      expect(repo2.getAll()).toHaveLength(2);
      expect(repo2.findById('h1')?.content).toBe('first');
      expect(repo2.findByType('document')).toHaveLength(1);
      await repo2.close();
    });

    it('损坏文件被隔离到 _quarantine', async () => {
      // 写入一个损坏文件
      const sessionDir = path.join(tmpDir, 'test_session');
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(path.join(sessionDir, 'broken.json'), '{ not valid json', 'utf-8');

      const repo2 = new FsEntityRepository({
        rootDir: tmpDir,
        sessionId: 'test_session',
      });
      await repo2.hydrate();
      expect(repo2.getAll()).toHaveLength(0);

      // 校验隔离目录存在
      const qDir = path.join(sessionDir, QUARANTINE_DIR);
      const files = await fs.readdir(qDir);
      expect(files.some((f) => f.includes('broken.json'))).toBe(true);
      await repo2.close();
    });

    it('schema 非法文件被隔离', async () => {
      const sessionDir = path.join(tmpDir, 'test_session');
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(
        path.join(sessionDir, 'invalid.json'),
        JSON.stringify({ id: 'bad', no_other_fields: true }),
        'utf-8',
      );

      const repo2 = new FsEntityRepository({
        rootDir: tmpDir,
        sessionId: 'test_session',
      });
      await repo2.hydrate();
      expect(repo2.getAll()).toHaveLength(0);
      await repo2.close();
    });
  });

  describe('错误恢复', () => {
    it('hydrate 不抛错（即使 rootDir 不可访问）', async () => {
      const badDir = '/this/path/should/not/exist/and/cannot/be/created';
      const repo3 = new FsEntityRepository({ rootDir: badDir, sessionId: 'x' });
      // 不抛错
      await expect(repo3.hydrate()).resolves.not.toThrow();
      await repo3.close();
    });
  });

  describe('stats', () => {
    it('统计总数和按类型', () => {
      repo.add(makeEntity({ id: '1', type: 'user_input' }));
      repo.add(makeEntity({ id: '2', type: 'document' }));
      repo.add(makeEntity({ id: '3', type: 'document' }));
      const s = repo.stats();
      expect(s.total).toBe(3);
      expect(s.byType['document']).toBe(2);
      expect(s.byType['user_input']).toBe(1);
    });
  });
});
