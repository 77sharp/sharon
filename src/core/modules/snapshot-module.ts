/**
 * 快照模块（理念 2、6：快照持久化 + 回退 + 崩溃恢复）
 *
 * 持久化到 .sharon/snapshots/<sessionId>/<snapshotId>.json
 * - capture：捕获当前实体集合为快照，写入磁盘
 * - restore：恢复指定快照，同步落盘 EntityModule（内存+磁盘一致）
 * - restorePrevious：恢复栈顶快照
 * - loadLast：启动时恢复最近快照，支持崩溃续跑
 *
 * @module core/modules/snapshot-module
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IModule, ModuleContext } from '../module-registry.js';
import type { EntityModule } from './entity-module.js';
import type { DataEntity, Snapshot } from '../anchor/types.js';

/** 快照持久化根目录 */
export const SNAPSHOTS_ROOT = '.sharon/snapshots';

export class SnapshotModule implements IModule {
  readonly name = 'snapshot';

  private ctx: ModuleContext | null = null;
  private rootDir = '';
  private sessionId = '';
  /** 内存中的快照栈（与磁盘文件对应） */
  private stack: Snapshot[] = [];
  /** 单调序列号，用于跨重启的快照顺序（不依赖 fs mtime 精度） */
  private seqCounter = 0;

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    const workspaceDir = (ctx.config.workspaceDir as string) || '.';
    this.rootDir = path.join(workspaceDir, SNAPSHOTS_ROOT);
    // sessionId 由 WorkflowEngine 在 initialize 后设置（用 EntityModule 的 sessionId）
    const entity = ctx.getModule<EntityModule>('entity');
    this.sessionId = entity?.getRepository().getSessionId() ?? `session_${randomUUID().slice(0, 8)}`;
    await fs.mkdir(this.sessionDir(), { recursive: true }).catch(() => {});
  }

  /** 设置 sessionId（引擎在 EntityModule hydrate 后调用） */
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
    this.stack = [];
    this.seqCounter = 0;
    fs.mkdir(this.sessionDir(), { recursive: true }).catch(() => {});
  }

  /** 获取当前 sessionId */
  getSessionId(): string {
    return this.sessionId;
  }

  private sessionDir(): string {
    return path.join(this.rootDir, this.sessionId);
  }

  private snapshotFile(id: string): string {
    return path.join(this.sessionDir(), `${id}.json`);
  }

  /** 捕获快照：内存压栈 + 落盘 */
  async capture(anchorId: string, entities: DataEntity[]): Promise<Snapshot> {
    const snapshot: Snapshot = {
      id: `snapshot_${randomUUID().slice(0, 8)}`,
      anchorId,
      sessionId: this.sessionId,
      entities,
      result: 'success',
      createdAt: Date.now(),
    };
    this.stack.push(snapshot);
    this.seqCounter++;
    await this.persistSnapshot(snapshot, this.seqCounter);
    return snapshot;
  }

  /** 持久化单个快照到磁盘（附带单调 _seq 用于跨重启排序） */
  private async persistSnapshot(snapshot: Snapshot, seq: number): Promise<void> {
    try {
      await fs.mkdir(this.sessionDir(), { recursive: true });
      const payload = JSON.stringify({ ...snapshot, _seq: seq }, null, 2);
      const tmp = `${this.snapshotFile(snapshot.id)}.tmp.${process.pid}`;
      await fs.writeFile(tmp, payload, 'utf-8');
      await fs.rename(tmp, this.snapshotFile(snapshot.id));
    } catch {
      // 写盘失败不阻塞主流程
    }
  }

  /** 恢复指定快照：实体回到该快照状态，丢弃其后的快照（保留 id 及之前） */
  async restore(snapshotId: string): Promise<void> {
    const idx = this.stack.findIndex((s) => s.id === snapshotId);
    if (idx < 0) throw new Error(`Snapshot "${snapshotId}" not found`);
    const snapshot = this.stack[idx];
    this.stack = this.stack.slice(0, idx + 1);
    const entity = this.ctx?.getModule<EntityModule>('entity');
    if (entity) {
      entity.getRepository().restore(snapshot.entities);
      await entity.flush();
    }
    await this.deleteSnapshotFilesAfter(idx);
  }

  /** 恢复栈顶的上一帧：弹出栈顶，恢复新栈顶的实体状态 */
  async restorePrevious(): Promise<boolean> {
    if (this.stack.length === 0) return false;
    this.stack.pop();
    const newTop = this.stack[this.stack.length - 1];
    const entity = this.ctx?.getModule<EntityModule>('entity');
    if (entity) {
      entity.getRepository().restore(newTop ? newTop.entities : []);
      await entity.flush();
    }
    await this.deleteSnapshotFilesAfter(this.stack.length);
    return true;
  }

  /**
   * 启动时加载最近一次快照（崩溃恢复）
   * 读磁盘上 sessionId 目录下最新 .json，恢复实体到 EntityModule
   */
  async loadLast(): Promise<Snapshot | null> {
    let files: string[] = [];
    try {
      files = await fs.readdir(this.sessionDir());
    } catch {
      return null;
    }

    const snapshots: Array<{ snapshot: Snapshot; seq: number }> = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = path.join(this.sessionDir(), file);
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw) as Snapshot & { _seq?: number };
        if (!parsed || !parsed.id || !Array.isArray(parsed.entities)) continue;
        const seq = typeof parsed._seq === 'number' ? parsed._seq : 0;
        const { _seq, ...snapshot } = parsed;
        snapshots.push({ snapshot, seq });
      } catch {
        // 损坏文件跳过
      }
    }

    if (snapshots.length === 0) return null;
    // 按单调 _seq 升序（最后写入的为最近）
    snapshots.sort((a, b) => a.seq - b.seq);
    this.stack = snapshots.map((s) => s.snapshot);
    // 续号：后续 capture 从最大 seq 之后继续
    this.seqCounter = snapshots[snapshots.length - 1].seq;
    const last = snapshots[snapshots.length - 1].snapshot;
    const entity = this.ctx?.getModule<EntityModule>('entity');
    if (entity) {
      entity.getRepository().restore(last.entities);
    }
    return last;
  }

  /** 删除 idx 之后（不含 idx）的快照磁盘文件 */
  private async deleteSnapshotFilesAfter(idx: number): Promise<void> {
    // 已从 stack 移除的快照文件清理（idx 之后的原本已不在 stack）
    // 此处仅清理当前 sessionDir 中不在 stack 里的文件
    const keep = new Set(this.stack.map((s) => s.id));
    let files: string[] = [];
    try {
      files = await fs.readdir(this.sessionDir());
    } catch {
      return;
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const id = file.replace(/\.json$/, '');
      if (!keep.has(id)) {
        await fs.unlink(path.join(this.sessionDir(), file)).catch(() => {});
      }
    }
  }

  /** 当前栈深度 */
  depth(): number {
    return this.stack.length;
  }

  /** 获取栈顶快照（不弹出） */
  peek(): Snapshot | undefined {
    return this.stack[this.stack.length - 1];
  }
}

export default SnapshotModule;
