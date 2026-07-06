/**
 * 锚点有限状态机：数据实体类型定义
 */

/** 数据实体类型联合类型 */
export type DataEntityType =
  | 'user_input'
  | 'user_profile'
  | 'system_stance'
  | 'file'
  | 'folder'
  | 'document'
  | 'tool_result'
  | 'intermediate_data'
  | 'draft_output'
  | 'final_output'
  | 'verification_report'
  // v1.2 Phase 5 引入：工具自创相关
  | 'tool_registration_request'
  | 'tool_registered'
  | 'tool_registration_rejected';

/** 数据实体来源信息 */
export interface DataEntityProvenance {
  /** 产生该实体的锚点 ID */
  anchorId: string;
  /** 使用的工具名称（可选） */
  tool?: string;
  /** 是否由 LLM 生成 */
  llm?: boolean;
}

/** 数据实体 */
export interface DataEntity {
  /** 全局唯一 ID */
  id: string;
  /** 实体类型 */
  type: DataEntityType;
  /** 实体内容，根据 type 解释 */
  content: unknown;
  /** 来源信息 */
  provenance: DataEntityProvenance;
  /** 是否通过验证 */
  verified: boolean;
  /** 依赖的其他实体 ID */
  dependencies: string[];
  /** 创建时间戳 */
  createdAt: number;
  /** 最后更新时间戳（v1.2 新增） */
  updatedAt?: number;
  /** 人类可读摘要 */
  summary: string;
  /** 重要性评分 0-1（v1.2 新增） */
  importance?: number;
  /** 标签（用于索引/查询，v1.2 新增） */
  tags?: string[];
}

/** 实体仓库接口 */
export interface EntityRepository {
  /** 添加实体到仓库 */
  add(entity: DataEntity): void;
  /** 更新已有实体（接口补全，理念 2：实体生命周期完整） */
  update(entity: DataEntity): void;
  /** 删除实体（内存 + 磁盘，理念 2） */
  remove(id: string): Promise<void>;
  /** 按类型查找实体 */
  findByType(type: DataEntityType): DataEntity[];
  /** 按 ID 查找实体 */
  findById(id: string): DataEntity | undefined;
  /** 查找依赖指定实体的所有实体 */
  findByDependency(entityId: string): DataEntity[];
  /** 获取所有实体 */
  getAll(): DataEntity[];
  /** 用给定实体列表完全替换仓库内容（用于 rollback 恢复，同步落盘） */
  restore(entities: DataEntity[]): void;
}

/** 实体需求 */
export interface EntityRequirement {
  /** 实体类型 */
  type: DataEntityType;
  /** 可选：更具体的子类型或 MIME */
  subtype?: string;
  /** 是否必须真实存在 */
  mustExist: boolean;
  /** 描述：用于规划器生成路径 */
  description: string;
}

/** 守护条件 */
export interface GuardCondition {
  /** 自然语言描述 */
  description: string;
  /** 可执行函数 */
  evaluate: (ctx: AnchorContext) => boolean | Promise<boolean>;
}

/** 锚点 */
export interface Anchor {
  /** 锚点 ID */
  id: string;
  /** 人类可读的名称 */
  name: string;
  /** 进入该锚点时必须存在的数据实体 */
  inputEntities: EntityRequirement[];
  /** 该锚点要产出的数据实体 */
  outputEntity: EntityRequirement;
  /** 进入该锚点的守护条件 */
  guard?: GuardCondition;
  /** 该锚点的 prompt 模板 */
  promptTemplate: string;
  /** 该锚点可使用的工具 */
  availableTools: string[];
  /** 内部 tool-call loop 上限 */
  maxRounds: number;
  /** 输出验证器列表 */
  verifiers: string[];
}

/** 锚点上下文 */
export interface AnchorContext {
  /** 当前锚点 */
  anchor: Anchor;
  /** 当前任务会话 ID */
  sessionId: string;
  /** 当前已存在的所有实体 */
  entities: DataEntity[];
  /** 本锚点需要加载的输入实体 */
  inputs: DataEntity[];
  /** 本锚点已产生的中间实体 */
  intermediate: DataEntity[];
  /** 本锚点产出的最终实体 */
  output?: DataEntity;
  /** 已执行的轮次 */
  roundCount: number;
  /** 中断信号 */
  abortSignal?: AbortSignal;

  /** 添加中间实体 */
  addIntermediate(entity: DataEntity): void;

  /** 设置输出实体 */
  setOutput(entity: DataEntity): void;

  /** 获取输入实体列表 */
  getInputEntities(): DataEntity[];

  /** 获取中间实体列表 */
  getIntermediateEntities(): DataEntity[];

  /** 获取输出实体 */
  getOutput(): DataEntity | undefined;

  /** 增加轮次计数 */
  incrementRound(): void;

  /** 重置输出实体 */
  resetOutput(): void;

  /** 将实体加入实体仓库并跟踪到当前锚点 */
  addEntity(entity: DataEntity): void;
}

/** 状态转换 */
export interface Transition {
  /** 源锚点 */
  from: string;
  /** 目标锚点 */
  to: string;
  /** 转换名称 */
  name: string;
  /** 守护条件 */
  guard?: GuardCondition;
  /** 转换动作：如清理中间实体、记录日志 */
  action?: (ctx: AnchorContext) => void | Promise<void>;
}

/** 目标条件 */
export interface GoalCondition {
  /** 自然语言描述 */
  description: string;
  /** 可执行函数 */
  evaluate: (entities: DataEntity[]) => boolean | Promise<boolean>;
}

/** 扩展有限状态机定义 */
export interface EFSMDefinition {
  /** 所有锚点 */
  anchors: Anchor[];
  /** 状态转换 */
  transitions: Transition[];
  /** 起始锚点 ID */
  start: string;
  /** 终止条件：当满足时整个任务结束 */
  goal: GoalCondition;
}

/** 快照 */
export interface Snapshot {
  /** 快照 ID */
  id: string;
  /** 对应的锚点 ID */
  anchorId: string;
  /** 会话 ID */
  sessionId: string;
  /** 当前所有实体 */
  entities: DataEntity[];
  /** 锚点执行结果 */
  result: 'success' | 'failure' | 'abort';
  /** 失败原因 */
  error?: string;
  /** 创建时间 */
  createdAt: number;
}
