/**
 * 锚点有限状态机：内存实体仓库实现
 */

import type { DataEntity, DataEntityType, EntityRepository } from './types.js';

/** 基于内存 Map 的实体仓库 */
export class EntityRepositoryImpl implements EntityRepository {
  private entities: Map<string, DataEntity> = new Map();

  add(entity: DataEntity): void {
    this.entities.set(entity.id, entity);
  }

  update(entity: DataEntity): void {
    this.entities.set(entity.id, entity);
  }

  async remove(id: string): Promise<void> {
    this.entities.delete(id);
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

  restore(entities: DataEntity[]): void {
    this.entities.clear();
    for (const entity of entities) {
      this.entities.set(entity.id, entity);
    }
  }
}
