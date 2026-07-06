/**
 * SnapshotModule 测试
 * 覆盖：capture 持久化、restore 同步落盘、restorePrevious、loadLast 崩溃恢复
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SnapshotModule } from './snapshot-module.js';
import { EntityModule } from './entity-module.js';
import { ModuleRegistry, ApiModule, ToolModule } from '../module-registry.js';
import type { DataEntity } from '../anchor/types.js';

function makeEntity(id: string, type: DataEntity['type'] = 'draft_output'): DataEntity {
  return {
    id,
    type,
    content: id,
    provenance: { anchorId: 'a1' },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
  };
}

async function makeSetup(workspaceDir: string) {
  const registry = new ModuleRegistry({ workspaceDir });
  registry.register(new ApiModule());
  registry.register(new EntityModule());
  registry.register(new SnapshotModule());
  await registry.initializeAll();
  const entity = registry.get<EntityModule>('entity')!;
  const snapshot = registry.get<SnapshotModule>('snapshot')!;
  snapshot.setSessionId(entity.getRepository().getSessionId());
  return { registry, entity, snapshot };
}

describe('SnapshotModule', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sharon-snap-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it('capture persists snapshot to disk and pushes to stack', async () => {
    const { snapshot } = await makeSetup(dir);
    const e1 = makeEntity('e1');
    const snap = await snapshot.capture('a1', [e1]);

    expect(snapshot.depth()).toBe(1);
    expect(snapshot.peek()?.id).toBe(snap.id);

    // 磁盘文件存在
    const files = await fs.readdir(path.join(dir, '.sharon/snapshots', snapshot.getSessionId()));
    expect(files.some((f) => f.startsWith(snap.id))).toBe(true);
  });

  it('restore keeps the snapshot and discards those after it', async () => {
    const { entity, snapshot } = await makeSetup(dir);
    await snapshot.capture('a1', [makeEntity('e1')]);
    const snap2 = await snapshot.capture('a2', [makeEntity('e1'), makeEntity('e2')]);
    await snapshot.capture('a3', [makeEntity('e1'), makeEntity('e2'), makeEntity('e3')]);

    expect(snapshot.depth()).toBe(3);

    await snapshot.restore(snap2.id);
    // 保留 snap2 及之前，丢弃 snap3
    expect(snapshot.depth()).toBe(2);
    expect(snapshot.peek()?.id).toBe(snap2.id);
    // 实体恢复为 snap2 的状态
    expect(entity.getAll().map((e) => e.id).sort()).toEqual(['e1', 'e2']);
  });

  it('restorePrevious pops the top and restores the new top', async () => {
    const { snapshot } = await makeSetup(dir);
    await snapshot.capture('a1', [makeEntity('e1')]);
    await snapshot.capture('a2', [makeEntity('e1'), makeEntity('e2')]);

    const ok = await snapshot.restorePrevious();
    expect(ok).toBe(true);
    expect(snapshot.depth()).toBe(1);

    const ok2 = await snapshot.restorePrevious();
    expect(ok2).toBe(true);
    expect(snapshot.depth()).toBe(0);

    const ok3 = await snapshot.restorePrevious();
    expect(ok3).toBe(false);
  });

  it('loadLast recovers the most recent snapshot after restart (crash recovery)', async () => {
    const sessionId: string = (await makeSetup(dir)).snapshot.getSessionId();
    {
      const { entity, snapshot } = await makeSetup(dir);
      snapshot.setSessionId(sessionId);
      await snapshot.capture('a1', [makeEntity('e1')]);
      await snapshot.capture('a2', [makeEntity('e1'), makeEntity('e2')]);
      // 模拟崩溃：直接丢弃内存实例
    }

    // 新实例（重启），同 workspace + 同 sessionId
    const registry = new ModuleRegistry({ workspaceDir: dir });
    registry.register(new ApiModule());
    registry.register(new EntityModule());
    registry.register(new SnapshotModule());
    await registry.initializeAll();
    const entity = registry.get<EntityModule>('entity')!;
    const snapshot = registry.get<SnapshotModule>('snapshot')!;
    snapshot.setSessionId(sessionId);

    const last = await snapshot.loadLast();
    expect(last).not.toBeNull();
    expect(last?.anchorId).toBe('a2');
    // 实体恢复到最近快照内容
    expect(entity.getAll().map((e) => e.id).sort()).toEqual(['e1', 'e2']);
    expect(snapshot.depth()).toBe(2);
  });

  it('FsEntityRepository.restore syncs to disk (memory == disk)', async () => {
    const { entity } = await makeSetup(dir);
    const repo = entity.getRepository();
    repo.add(makeEntity('keep'));
    repo.add(makeEntity('drop'));
    await repo.flush();

    // 回退：只保留 keep
    repo.restore([makeEntity('keep')]);
    await repo.flush();

    const sessionDir = path.join(dir, '.sharon/entities', repo.getSessionId());
    const files = await fs.readdir(sessionDir);
    const ids = files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort();
    expect(ids).toEqual(['keep']);
  });
});
