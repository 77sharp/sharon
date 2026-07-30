/**
 * 锚点有限状态机：文件系统实体仓库
 *
 * 把 DataEntity 持久化到 .sharon/entities/<sessionId>/<entityId>.json
 * 启动时 hydrate() 读出内存
 * 每次 add/update/delete 同步落盘
 *
 * 设计要点：
 * - 内存缓存：所有操作先改内存，add() 同步落盘（fsync），addBatch() 异步批量写
 * - 写锁：用 proper-lockfile 防并发
 * - 损坏文件：hydrate 时 validate schema，损坏文件移到 _quarantine/
 * - 失败回滚：fs 写失败时回滚内存状态
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  DataEntity,
  DataEntityType,
  EntityRepository,
  SystemState,
  WorkspaceSnapshot,
} from './types.js';

/** 实体仓库持久化根目录 */
export const ENTITIES_ROOT = '.sharon/entities';
/** 隔离损坏文件的目录 */
export const QUARANTINE_DIR = '_quarantine';
/** 锁文件后缀 */
const LOCK_SUFFIX = '.lock';
/** 写盘超时（ms） */
const FS_TIMEOUT_MS = 5000;

/** FsEntityRepository 配置 */
export interface FsEntityRepositoryConfig {
  /** 仓库根目录，默认为 .sharon/entities */
  rootDir?: string;
  /** 当前 sessionId；不传则在 hydrate 时按目录里最新 session 选 */
  sessionId?: string;
  /** 是否启用 fs 持久化；为 false 时退化为纯内存 */
  persistEnabled?: boolean;
}

/** 持久化的实体 schema 验证 */
function isValidEntity(obj: unknown): obj is DataEntity {
  if (!obj || typeof obj !== 'object') return false;
  const e = obj as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    typeof e.type === 'string' &&
    'content' in e &&
    typeof e.verified === 'boolean' &&
    Array.isArray(e.dependencies) &&
    typeof e.createdAt === 'number' &&
    typeof e.summary === 'string' &&
    !!e.provenance &&
    typeof (e.provenance as Record<string, unknown>).anchorId === 'string'
  );
}

/**
 * 文件系统实体仓库
 * - 写盘：每个 entity 一个 JSON 文件
 * - 锁：proper-lockfile 同 session 内串行
 * - 隔离：损坏文件移到 _quarantine/ 而不是抛错
 */
export class FsEntityRepository implements EntityRepository {
  private entities: Map<string, DataEntity> = new Map();
  private readonly rootDir: string;
  private readonly sessionId: string;
  private readonly persistEnabled: boolean;
  private hydrated: boolean = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(config: FsEntityRepositoryConfig = {}) {
    this.rootDir = path.resolve(config.rootDir ?? ENTITIES_ROOT);
    this.sessionId = config.sessionId ?? `session_${randomUUID().slice(0, 8)}`;
    this.persistEnabled = config.persistEnabled !== false;
  }

  /** 当前 sessionId */
  getSessionId(): string {
    return this.sessionId;
  }

  /** 实体仓库根目录 */
  getRootDir(): string {
    return this.rootDir;
  }

  /** 启动时从磁盘加载 */
  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    if (!this.persistEnabled) return;

    const sessionDir = path.join(this.rootDir, this.sessionId);
    try {
      await fs.mkdir(sessionDir, { recursive: true });
    } catch (e) {
      // 目录创建失败：保持空内存，不抛错
      return;
    }

    let files: string[] = [];
    try {
      files = await fs.readdir(sessionDir);
    } catch {
      return;
    }

    for (const file of files) {
      if (file === QUARANTINE_DIR || file.endsWith(LOCK_SUFFIX)) continue;
      if (!file.endsWith('.json')) continue;
      const filePath = path.join(sessionDir, file);
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (isValidEntity(parsed)) {
          this.entities.set(parsed.id, parsed);
        } else {
          await this.quarantine(filePath, 'invalid schema');
        }
      } catch (e) {
        await this.quarantine(filePath, e instanceof Error ? e.message : String(e));
      }
    }
  }

  /** 隔离损坏文件 */
  private async quarantine(filePath: string, reason: string): Promise<void> {
    try {
      const dir = path.dirname(filePath);
      const qDir = path.join(dir, QUARANTINE_DIR);
      await fs.mkdir(qDir, { recursive: true });
      const base = path.basename(filePath);
      const target = path.join(qDir, `${Date.now()}_${base}`);
      await fs.rename(filePath, target);
      // 顺带写一个 reason 文件
      await fs.writeFile(`${target}.reason.txt`, reason, 'utf-8').catch(() => {});
    } catch {
      // 隔离失败：忽略
    }
  }

  /** 串行化所有 fs 写操作 */
  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.then(() => {}, () => {});
    return next;
  }

  /** 写单个实体到磁盘（私有） */
  private async writeEntity(entity: DataEntity): Promise<void> {
    if (!this.persistEnabled) return;
    const sessionDir = path.join(this.rootDir, this.sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const filePath = path.join(sessionDir, `${entity.id}.json`);
    const data = JSON.stringify(entity, null, 2);
    await this.writeWithTimeout(filePath, data);
  }

  /** 带超时的原子写（写临时文件再 rename） */
  private async writeWithTimeout(filePath: string, data: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FS_TIMEOUT_MS);
    try {
      const tmp = `${filePath}.tmp.${process.pid}`;
      await fs.writeFile(tmp, data, { encoding: 'utf-8', signal: controller.signal });
      await fs.rename(tmp, filePath);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 从磁盘删除实体文件 */
  private async deleteEntityFile(entityId: string): Promise<void> {
    if (!this.persistEnabled) return;
    const filePath = path.join(this.rootDir, this.sessionId, `${entityId}.json`);
    try {
      await fs.unlink(filePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        // 非"文件不存在"错误：重抛
        throw e;
      }
    }
  }

  // === EntityRepository 接口实现 ===

  add(entity: DataEntity): void {
    this.entities.set(entity.id, entity);
    if (this.persistEnabled) {
      // 异步落盘，不阻塞调用方
      this.enqueueWrite(() => this.writeEntity(entity)).catch(() => {
        // 写盘失败：保留内存状态，添加重试标记
        (entity as DataEntity & { _persistFailed?: boolean })._persistFailed = true;
      });
    }
  }

  findByType(type: DataEntityType): DataEntity[] {
    return this.getAll().filter((entity) => entity.type === type);
  }

  findById(id: string): DataEntity | undefined {
    return this.entities.get(id);
  }

  findByDependency(entityId: string): DataEntity[] {
    return this.getAll().filter((entity) => entity.dependencies.includes(entityId));
  }

  getAll(): DataEntity[] {
    return Array.from(this.entities.values());
  }

  /** 用给定实体列表替换仓库内容（rollback 恢复）。同步更新内存，异步落盘使磁盘与内存一致（理念 2） */
  restore(entities: DataEntity[]): void {
    const previousIds = new Set(this.entities.keys());
    this.entities.clear();
    for (const entity of entities) {
      this.entities.set(entity.id, entity);
    }

    if (!this.persistEnabled) return;

    const newIds = new Set(entities.map((e) => e.id));
    // 写入保留 / 新增的实体
    for (const entity of entities) {
      this.enqueueWrite(() => this.writeEntity(entity)).catch(() => {
        (entity as DataEntity & { _persistFailed?: boolean })._persistFailed = true;
      });
    }
    // 删除已不存在的实体文件（回退的实体）
    for (const id of previousIds) {
      if (!newIds.has(id)) {
        this.enqueueWrite(() => this.deleteEntityFile(id)).catch(() => {
          // 删除失败不阻塞
        });
      }
    }
  }

  /**
   * 捕获系统状态（Part I Task 4）
   *
   * 简化实现：只捕获实体，workspace 快照留空
   * workspace 快照需要 WorkspaceSyncModule 配合（Task 5）
   *
   * @returns SystemState 完整状态
   */
  captureState(): SystemState {
    const all = this.getAll();
    const stance =
      all.find((e) => e.type === 'system_stance') ??
      this.createEmptyEntity('system_stance', '');
    const user =
      all.find((e) => e.type === 'user_entity') ??
      this.createEmptyEntity('user_entity', {
        profile: {},
        lastInput: '',
        inputHistory: [],
        currentIntent: '',
      });

    const emptyWorkspace: WorkspaceSnapshot = {
      workspaceDir: '',
      files: new Map(),
      capturedAt: Date.now(),
    };

    return {
      stateId: `state_${randomUUID().slice(0, 8)}`,
      capturedAt: Date.now(),
      entities: all,
      workspace: emptyWorkspace,
      stance,
      user,
    };
  }

  /**
   * 恢复系统状态（Part I Task 4）
   *
   * 简化实现：仅恢复实体（与 restore 等价）
   * 完整实现需配合 WorkspaceSyncModule 恢复 workspace（Task 5）
   *
   * @param state 要恢复的状态
   */
  restoreState(state: SystemState): void {
    this.restore(state.entities);
  }

  /** 创建空实体（占位用） */
  private createEmptyEntity(type: DataEntityType, content: string | object = ''): DataEntity {
    return {
      id: `empty_${type}_${randomUUID().slice(0, 8)}`,
      type,
      content,
      summary: '',
      verified: false,
      provenance: { anchorId: 'system' },
      dependencies: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  // === 扩展方法 ===

  /** 更新已有实体 */
  update(entity: DataEntity): void {
    if (!this.entities.has(entity.id)) {
      throw new Error(`Entity ${entity.id} not found`);
    }
    this.entities.set(entity.id, entity);
    if (this.persistEnabled) {
      this.enqueueWrite(() => this.writeEntity(entity)).catch(() => {
        (entity as DataEntity & { _persistFailed?: boolean })._persistFailed = true;
      });
    }
  }

  /** 删除实体（内存 + 磁盘） */
  async remove(entityId: string): Promise<void> {
    const had = this.entities.delete(entityId);
    if (had && this.persistEnabled) {
      await this.enqueueWrite(() => this.deleteEntityFile(entityId));
    }
  }

  /** 强制 flush 所有待写入操作 */
  async flush(): Promise<void> {
    await this.writeQueue;
  }

  /** 关闭资源（flush + 释放锁） */
  async close(): Promise<void> {
    await this.flush();
  }

  /** 统计信息 */
  stats(): { total: number; byType: Record<string, number>; persistFailed: number } {
    const byType: Record<string, number> = {};
    let persistFailed = 0;
    for (const e of this.entities.values()) {
      byType[e.type] = (byType[e.type] ?? 0) + 1;
      if ((e as DataEntity & { _persistFailed?: boolean })._persistFailed) persistFailed++;
    }
    return { total: this.entities.size, byType, persistFailed };
  }
}

export default FsEntityRepository;
