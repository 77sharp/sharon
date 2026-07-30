/**
 * 锚点有限状态机：内存实体仓库实现
 */

import { randomUUID } from 'node:crypto';
import type {
  DataEntity,
  DataEntityType,
  EntityRepository,
  SystemState,
  WorkspaceSnapshot,
} from './types.js';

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

  /**
   * 捕获系统状态（Part I Task 4）
   *
   * 内存实现：只捕获实体 + stance/user 实体，workspace 快照为空
   * （workspace 快照需要 FSEntityRepository + WorkspaceSyncModule 配合）
   *
   * 理念 10：user 字段指向 user_entity 实体（独立持久化用户主体），
   * 找不到时创建空 user_entity 占位，不再借用 user_input。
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
   * 内存实现：只恢复实体（与 restore 等价，stance/user 包含在 entities 中）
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
}
