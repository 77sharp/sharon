/**
 * 锚点有限状态机：锚点上下文实现
 */

import { randomUUID } from 'node:crypto';
import type { Anchor, AnchorContext, DataEntity, DataEntityProvenance, DataEntityType, EntityRepository } from './types.js';

/** 创建数据实体 */
export function createDataEntity(options: {
  id?: string;
  type: DataEntityType;
  content: unknown;
  provenance: DataEntityProvenance;
  verified?: boolean;
  dependencies?: string[];
  summary?: string;
}): DataEntity {
  return {
    id: options.id ?? `entity_${randomUUID().slice(0, 8)}`,
    type: options.type,
    content: options.content,
    provenance: options.provenance,
    verified: options.verified ?? false,
    dependencies: options.dependencies ?? [],
    createdAt: Date.now(),
    summary: options.summary ?? '',
  };
}

/** 锚点上下文实现 */
export class AnchorContextImpl implements AnchorContext {
  anchor: Anchor;
  sessionId: string;
  entities: DataEntity[];
  inputs: DataEntity[];
  intermediate: DataEntity[] = [];
  output?: DataEntity;
  roundCount: number = 0;
  abortSignal?: AbortSignal;

  private repository: EntityRepository;

  constructor(anchor: Anchor, repository: EntityRepository, sessionId: string, abortSignal?: AbortSignal) {
    this.anchor = anchor;
    this.repository = repository;
    this.sessionId = sessionId;
    this.abortSignal = abortSignal;
    this.entities = repository.getAll();
    this.inputs = this.filterInputs();
  }

  /** 按 anchor.inputEntities 从仓库筛选输入实体 */
  private filterInputs(): DataEntity[] {
    const requirements = this.anchor.inputEntities;
    if (requirements.length === 0) {
      return [];
    }

    const allEntities = this.repository.getAll();
    return allEntities.filter((entity) =>
      requirements.some((req) => req.type === entity.type)
    );
  }

  /** 添加中间实体 */
  addIntermediate(entity: DataEntity): void {
    this.intermediate.push(entity);
  }

  /** 设置输出实体 */
  setOutput(entity: DataEntity): void {
    this.output = entity;
  }

  /** 获取输入实体列表 */
  getInputEntities(): DataEntity[] {
    return this.inputs;
  }

  /** 获取中间实体列表 */
  getIntermediateEntities(): DataEntity[] {
    return this.intermediate;
  }

  /** 获取输出实体 */
  getOutput(): DataEntity | undefined {
    return this.output;
  }

  /** 增加轮次计数 */
  incrementRound(): void {
    this.roundCount += 1;
  }

  /** 重置输出实体 */
  resetOutput(): void {
    this.output = undefined;
  }

  /** 将实体加入实体仓库并跟踪到当前锚点 */
  addEntity(entity: DataEntity): void {
    this.repository.add(entity);
    this.entities.push(entity);
    this.intermediate.push(entity);
  }
}
