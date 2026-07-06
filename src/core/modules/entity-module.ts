/**
 * 实体管理模块（理念 2：工作目录数据作为实体 + 磁盘持久化作为锚点验证依据）
 *
 * 包装 FsEntityRepository，作为工作流统一的数据实体入口。
 * P3 阶段将补全 update/remove/flush 落盘语义（restore 同步写盘、快照持久化）。
 *
 * @module core/modules/entity-module
 */

import path from 'node:path';
import type { IModule, ModuleContext } from '../module-registry.js';
import { FsEntityRepository, ENTITIES_ROOT } from '../anchor/fs-entity-repository.js';
import type { DataEntity, DataEntityType, EntityRepository } from '../anchor/types.js';

/**
 * 实体管理模块
 * 提供实体的增删改查、hydrate、flush、restore 能力
 */
export class EntityModule implements IModule {
  readonly name = 'entity';

  private repo: FsEntityRepository | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    const workspaceDir = (ctx.config.workspaceDir as string) || '.';
    this.repo = new FsEntityRepository({
      rootDir: path.join(workspaceDir, ENTITIES_ROOT),
    });
  }

  /** 获取底层仓库（供需要快照/统计等高级场景使用） */
  getRepository(): FsEntityRepository {
    if (!this.repo) throw new Error('EntityModule not initialized');
    return this.repo;
  }

  // === EntityRepository 门面 ===

  add(entity: DataEntity): void {
    this.getRepository().add(entity);
  }

  update(entity: DataEntity): void {
    this.getRepository().update(entity);
  }

  async remove(id: string): Promise<void> {
    await this.getRepository().remove(id);
  }

  findByType(type: DataEntityType): DataEntity[] {
    return this.getRepository().findByType(type);
  }

  findByDependency(entityId: string): DataEntity[] {
    return this.getRepository().findByDependency(entityId);
  }

  getById(id: string): DataEntity | undefined {
    return this.getRepository().findById(id);
  }

  getAll(): DataEntity[] {
    return this.getRepository().getAll();
  }

  /** 启动时从磁盘加载实体（跨任务状态恢复） */
  hydrate(): Promise<void> {
    return this.getRepository().hydrate();
  }

  /** 强制落盘所有待写操作 */
  flush(): Promise<void> {
    return this.getRepository().flush();
  }

  /** 用给定实体列表替换仓库内容（rollback 恢复） */
  restore(entities: DataEntity[]): void {
    this.getRepository().restore(entities);
  }
}

export default EntityModule;
