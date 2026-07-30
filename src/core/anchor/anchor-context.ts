/**
 * 锚点有限状态机：锚点上下文实现
 */

import { randomUUID } from 'node:crypto';
import type { Anchor, AnchorContext, DataEntity, DataEntityProvenance, DataEntityType, EntityRepository, Transition } from './types.js';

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

/** AnchorContextImpl 构造选项（理念 10：每个锚点的基本数据实体维护） */
export interface AnchorContextImplOptions {
  /** 该锚点对应的用户实体（可选，未提供则自动查找/创建） */
  userEntity?: DataEntity;
  /**
   * 锚点进入前的 user_entity 快照（理念 10：用于状态差异验证）
   * 调用方从 lastSystemState.user 注入
   */
  previousUserEntity?: DataEntity;
  /** 该锚点对应的系统立场实体（可选，未提供则自动查找/创建） */
  systemStanceEntity?: DataEntity;
}

/** 默认系统立场内容（与 EntityParser 一致） */
const DEFAULT_SYSTEM_STANCE_CONTENT = { tone: 'friendly' };

/** 锚点上下文实现 */
export class AnchorContextImpl implements AnchorContext {
  anchor: Anchor;
  sessionId: string;
  entities: DataEntity[];
  inputs: DataEntity[];
  intermediate: DataEntity[] = [];
  output?: DataEntity;
  /**
   * Stance 转换前的输出实体（Part II Task 21，方案 C）
   * 由 emit-and-stance 步骤在 setOutput(finalOutput) 覆盖前设置
   */
  preStanceOutput?: DataEntity;
  /** 该锚点对应的用户实体（理念 10） */
  userEntity: DataEntity;
  /**
   * 锚点进入前的 user_entity 快照（理念 10：用于状态差异验证）
   * 由调用方从 lastSystemState.user 注入
   */
  previousUserEntity?: DataEntity;
  /** 该锚点对应的系统立场实体（理念 10） */
  systemStanceEntity: DataEntity;
  roundCount: number = 0;
  abortSignal?: AbortSignal;
  /** 触发该锚点执行的转换（理念 14） */
  transition?: Transition;

  private repository: EntityRepository;

  constructor(
    anchor: Anchor,
    repository: EntityRepository,
    sessionId: string,
    abortSignal?: AbortSignal,
    options?: AnchorContextImplOptions,
    transition?: Transition,
  ) {
    this.anchor = anchor;
    this.repository = repository;
    this.sessionId = sessionId;
    this.abortSignal = abortSignal;
    this.transition = transition;

    // 理念 10：每个锚点维护各自的用户实体与系统立场实体
    // 先解析（可能向仓库补充默认实体），再快照 entities，保证 entities 一致
    this.userEntity = this.resolveUserEntity(repository, options?.userEntity);
    this.previousUserEntity = options?.previousUserEntity;
    this.systemStanceEntity = this.resolveSystemStanceEntity(
      repository,
      sessionId,
      options?.systemStanceEntity,
    );

    this.entities = repository.getAll();
    this.inputs = this.filterInputs();
  }

  /**
   * 解析该锚点的用户实体（理念 10：独立持久化的用户主体）：
   * 1. 调用方显式提供则直接使用
   * 2. 否则从仓库中查找已存在的 user_entity 实体
   * 3. 仓库中也没有时创建一个默认 user_entity 并加入仓库
   */
  private resolveUserEntity(repository: EntityRepository, provided?: DataEntity): DataEntity {
    if (provided) return provided;
    const existing = repository.findByType('user_entity');
    if (existing.length > 0) return existing[existing.length - 1];
    const created = createDataEntity({
      type: 'user_entity',
      content: {
        profile: {},
        lastInput: '',
        inputHistory: [],
        currentIntent: '',
      },
      provenance: { anchorId: this.anchor.id, llm: false },
      verified: true,
      summary: `Default user_entity for anchor ${this.anchor.id}`,
    });
    repository.add(created);
    return created;
  }

  /**
   * 解析该锚点的系统立场实体：
   * 1. 调用方显式提供则直接使用
   * 2. 否则从仓库中查找已存在的 system_stance 实体
   * 3. 仓库中也没有时创建一个默认系统立场实体并加入仓库
   */
  private resolveSystemStanceEntity(
    repository: EntityRepository,
    sessionId: string,
    provided?: DataEntity,
  ): DataEntity {
    if (provided) return provided;
    const existing = repository.findByType('system_stance');
    if (existing.length > 0) return existing[existing.length - 1];
    const created = createDataEntity({
      type: 'system_stance',
      content: DEFAULT_SYSTEM_STANCE_CONTENT,
      provenance: { anchorId: this.anchor.id, llm: false },
      verified: true,
      summary: `System stance for session ${sessionId}`,
    });
    repository.add(created);
    return created;
  }

  /**
   * 按 anchor.inputEntities 从仓库筛选输入实体
   *
   * spec fix-user-input-cumulative：每个 req.type 只取 createdAt 最大的实体（最新一条）。
   * 原因：旧实现返回所有匹配实体，导致历史 user_input 累积污染上下文。
   * 每个 type 分组排序后取第一条最新实体，避免把已过时的 user_input/file 等带入锚点。
   */
  private filterInputs(): DataEntity[] {
    const requirements = this.anchor.inputEntities;
    if (requirements.length === 0) {
      return [];
    }

    const allEntities = this.repository.getAll();
    return requirements
      .map((req) => {
        const matches = allEntities.filter((entity) => entity.type === req.type);
        if (matches.length === 0) return undefined;
        // spec fix-user-input-cumulative：同 type 按 createdAt 降序，取最新一条
        return matches.reduce((latest, current) =>
          current.createdAt > latest.createdAt ? current : latest,
        );
      })
      .filter((entity): entity is DataEntity => entity !== undefined);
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

  /**
   * 获取 stance 转换前的输出实体（Part II Task 21，方案 C）
   * 若不存在则回退到 getOutput()
   */
  getPreStanceOutput(): DataEntity | undefined {
    return this.preStanceOutput ?? this.output;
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
