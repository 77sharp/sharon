/**
 * ════════════════════════════════════════════════════════════════
 * 【第一原则】（来自设计理念 18）
 * ════════════════════════════════════════════════════════════════
 *
 * 锚点 (Anchor) = 状态记录点
 *   - 职责：记录"系统此刻处于什么状态"（客观快照）
 *   - 行为：不执行任何任务，不调用任何工具
 *   - 数据：entryState (SystemState) — 系统在该状态点的完整快照
 *
 * 执行路径 (ExecutionPath / Transition) = 任务执行轨迹
 *   - 职责：记录"怎么从一头的状态执行到另一头的状态"
 *   - 行为：承载 LLM 调用、工具执行、context 设计
 *   - 数据：fromAnchor → toAnchor + action + inputEntity + outputEntity
 *   - 来源：任务路线规划器（理念 11）的分析结果
 *   - 约束：不生成新锚点（理念 18 末尾）
 *
 * EFSM = 状态点序列 + 执行路径段
 *   - 状态为骨架（什么时候停下来检查）
 *   - 执行为肌肉（怎么从 A 状态走到 B 状态）
 *   - 验证为关卡（理念 15：进入新状态时验证状态是否达到）
 *
 * 【执行路径内的检查点 ≠ 新锚点】
 *   anchorInnerLoop 内部有 capture-input→build-and-call→execute-tools→emit-and-stance 共 4 步
 *   这些是路径内的步骤（肌肉的收缩），不产生新状态点
 *   只有路线锚点规划器（理念 12）才能新增锚点
 *
 * 【状态 vs 需求 概念对照】
 *
 * 【状态 State】—— 客观快照，描述"系统此刻是什么"
 *   - 类型: SystemState
 *   - 数据: 实体 + workspace + stance + user
 *   - 用途: 锚点实际占据的快照、状态验证、状态回退
 *
 * 【需求 Requirement】—— 主观约束，描述"要达到这个状态需要什么"
 *   - 类型: EntityRequirement
 *   - 数据: type + mustExist + description
 *   - 用途: 锚点声明的进入条件、规划器生成路径
 *
 * 【关系】—— 需求是路径的"目的地描述"，状态是路径上每个节点的"快照"
 *   - 锚点.requiredState = 需求（"要进入此锚点需要什么"）
 *   - 锚点进入后 → captureState 获得客观状态
 *   - 状态验证 = 检查 captureState 与 requiredState 是否一致
 * ════════════════════════════════════════════════════════════════
 */

/**
 * 锚点有限状态机：数据实体类型定义
 */

/** 数据实体类型联合类型 */
export type DataEntityType =
  | 'user_input'
  | 'user_entity'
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
  | 'tool_registration_rejected'
  // 状态差异预测：0b 目标锚点持有的"预期下一步状态"实体
  // 理念 10：自然语言任务成功 = user_entity 前后状态差异推进
  // 0a 持有当前 user_entity + system_stance，0b 持有 expected_user_entity + expected_system_stance，
  // 两者差异由 LLM 推断后作为 0b 的预期目标状态
  | 'expected_user_entity'
  | 'expected_system_stance';

/**
 * 用户实体的标准 content schema（理念 10）
 * - profile：身份画像（name/email/preferences）
 * - lastInput：本轮注入的最新用户输入文本
 * - inputHistory：历史输入记录
 * - currentIntent：当前轮次的意图（用于自然语言任务的状态差异判定）
 * - pendingQuestion：尚未被回答的问题
 * - resolvedAt：上次意图被推进的时间
 */
export interface UserEntityContent {
  profile: {
    name?: string;
    email?: string;
    preferences?: Record<string, unknown>;
  };
  lastInput: string;
  inputHistory: Array<{ text: string; at: number; anchorId?: string }>;
  currentIntent: string;
  pendingQuestion?: string;
  resolvedAt?: number;
}

/**
 * 系统立场实体的标准 content schema（与 defaultStance 对齐）
 * - tone: 语气（friendly / formal / playful / concise ...）
 * - persona: 角色定位
 * - 其他基线字段（Open-ended Record 允许扩展）
 */
export interface SystemStanceContent extends Record<string, unknown> {
  tone: string;
  persona?: string;
}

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
  /**
   * 是否已过时（spec fix-user-input-cumulative）
   *
   * 标记实体已被取代（如新 user_input 写入时把旧 user_input 标 stale），
   * 下游 entityToMessage/filterInputs 跳过 stale 实体。
   */
  stale?: boolean;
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

  /**
   * 捕获系统完整状态（实体 + workspace + stance + user）
   * 【可选】默认实现可返回简化 SystemState（仅 entities 字段）
   * 完整实现需配合 WorkspaceSyncModule（Task 5）
   * @since Part I Task 4
   */
  captureState?(): SystemState;
  /**
   * 恢复系统完整状态
   * 【可选】默认实现可仅恢复 entities（与 restore 等价）
   * @since Part I Task 4
   */
  restoreState?(state: SystemState): void;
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

/** 锚点（理念 14：纯声明式数据结构，仅描述情景状态，不包含任务操作） */
export interface Anchor {
  /** 锚点 ID */
  id: string;
  /** 人类可读的名称 */
  name: string;
  /**
   * 进入该锚点时必须存在的数据实体（情景状态需求）
   *
   * 【概念区分】
   * - 这表达的是"需求"（主观约束），描述"要达到这个状态需要什么"
   * - 区别于"状态"（客观快照），后者是进入后 captureState 得到的 SystemState
   * - 关系：requiredState = 需求；entryState = 状态
   *
   * 【语义化别名】
   * - 推荐使用 `getRequiredState(anchor)` 工厂函数获取该字段
   * - 这是 inputEntities 的语义化命名，强调"要达到此状态的需求"
   */
  inputEntities: EntityRequirement[];
  /** 进入该锚点的守护条件 */
  guard?: GuardCondition;
}

/**
 * 获取锚点的"需求状态"（语义化访问）
 *
 * 这是 Anchor.inputEntities 的语义化命名，强调"要达到此锚点状态的需求"，
 * 区别于"已捕获的实际状态"（SystemState）。
 *
 * @param anchor 锚点实例
 * @returns 该锚点对实体类型的需求数组
 */
export function getRequiredState(anchor: Anchor): EntityRequirement[] {
  return anchor.inputEntities;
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
  /** 本锚点产出的最终实体（post-stance，已应用立场转换，类型通常为 final_output） */
  output?: DataEntity;
  /**
   * Stance 转换前的输出实体（Part II Task 21，方案 C 修复）
   *
   * emit-and-stance 步骤会把 draft_output → final_output 并 setOutput 覆盖原 output，
   * 导致 transition.outputEntity.type 验证失去真实产物信息（永远拿到 final_output）。
   * 此字段保留 stance 转换前的实体供验证器检查，确保验证看到的是 inner loop 真实产出的类型。
   */
  preStanceOutput?: DataEntity;
  /** 该锚点对应的用户实体（理念 10：每个锚点拥有各自的用户实体） */
  userEntity: DataEntity;
  /**
   * 锚点进入前的 user_entity 快照（理念 10：用于状态差异验证）
   * 在 workflow-engine createContext 工厂中从 lastSystemState.user 注入
   */
  previousUserEntity?: DataEntity;
  /** 该锚点对应的系统立场实体（理念 10：每个锚点拥有各自的系统实体） */
  systemStanceEntity: DataEntity;
  /** 已执行的轮次 */
  roundCount: number;
  /** 中断信号 */
  abortSignal?: AbortSignal;
  /**
   * 触发该锚点执行的转换（理念 14：Transition 承载任务操作字段）
   * 验证器和 prompt 构建器通过此字段访问 inputEntity/outputEntity。
   * 起始锚点（状态检查点）无 transition。
   */
  transition?: Transition;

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

  /**
   * 获取 stance 转换前的输出实体（Part II Task 21，方案 C）
   * 若不存在则回退到 getOutput()
   */
  getPreStanceOutput(): DataEntity | undefined;

  /** 增加轮次计数 */
  incrementRound(): void;

  /** 重置输出实体 */
  resetOutput(): void;

  /** 将实体加入实体仓库并跟踪到当前锚点 */
  addEntity(entity: DataEntity): void;
}

/**
 * 状态转换（理念 14：Transition 为执行体容器，承载所有任务操作；路径拥有输入和输出实体）
 *
 * 【执行记录扩展】（spec：execution-record-review）
 * - recording 字段为可选，控制 PathExecutionRecorder 的行为
 * - 不设置时 recorder 使用默认（retainFullContent=true, autoFlushThreshold=5, enableRefusalDetection=true）
 */
export interface Transition {
  /** 源锚点 */
  from: string;
  /** 目标锚点 */
  to: string;
  /** 转换名称 */
  name: string;
  /** 守护条件 */
  guard?: GuardCondition;
  /** 转换动作：执行后返回新的 AnchorContext（操作完成后实体状态可能变化） */
  action: (ctx: AnchorContext) => Promise<AnchorContext>;
  /** 该转换的输入实体需求（路径的输入：源锚点状态的实体） */
  inputEntity: EntityRequirement;
  /** 该转换的输出实体需求（路径的输出：目标锚点状态的实体） */
  outputEntity: EntityRequirement;
  /** 该转换的 prompt 模板 */
  promptTemplate: string;
  /** 该转换可使用的工具 */
  availableTools: string[];
  /** 内部 tool-call loop 上限 */
  maxRounds: number;
  /** 输出验证器列表（理念 15：按名称引用 VerifierModule 中注册的验证器） */
  verifiers: string[];
  /**
   * 执行录制配置（spec execution-record-review）
   * 由 PathExecutionRecorderModule 读取，控制本 transition 的录制行为
   */
  recording?: import('./execution-types.js').TransitionRecordingConfig;
}

/**
 * 执行路径段（ExecutionPath）
 * 理念 18 强调：路径承载执行任务，不是锚点之间的连接线
 * 这是 Transition 的语义化别名，便于在代码中传达"这是执行轨迹"的含义
 */
export type ExecutionPath = Transition;

/** 路径段集合（EFSM 的"肌肉"部分） */
export type ExecutionPathSet = ExecutionPath[];

/**
 * 验证结果（理念 15：状态验证）
 */
export interface VerifierResult {
  /** 是否通过验证 */
  valid: boolean;
  /** 失败原因（valid=false 时有值） */
  reason?: string;
}

/**
 * 验证器函数类型（理念 15）
 * 在锚点进入并执行 action 后，对 AnchorContext 进行状态验证
 */
export type VerifierFn = (ctx: AnchorContext) => Promise<VerifierResult> | VerifierResult;

/**
 * 命名验证器（注册到 VerifierModule 中，由 transition.verifiers 按名称引用）
 */
export interface NamedVerifier {
  /** 验证器名称（唯一，对应 transition.verifiers 中的字符串） */
  name: string;
  /** 验证器描述 */
  description: string;
  /** 验证函数 */
  verify: VerifierFn;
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

/**
 * ════════════════════════════════════════════════════════════════
 * 【完整系统状态】（SystemState）
 * 区别于 Snapshot：Snapshot 是简化版（仅含 entities + 锚点结果）
 * SystemState 是完整版（实体 + workspace + stance + user）
 * 后续可统一为 SystemState，但需保持向后兼容
 * ════════════════════════════════════════════════════════════════
 */

/** 文件信息（用于 workspace 快照） */
export interface FileInfo {
  /** 修改时间（毫秒） */
  mtime: number;
  /** 文件大小（字节） */
  size: number;
  /** 内容哈希（SHA-256，截断） */
  contentHash: string;
}

/** 工作目录快照 */
export interface WorkspaceSnapshot {
  /** 工作目录路径 */
  workspaceDir: string;
  /** 文件清单：path → FileInfo */
  files: Map<string, FileInfo>;
  /** 快照时间 */
  capturedAt: number;
}

/** 完整系统状态（实体 + workspace + stance + user） */
export interface SystemState {
  /** 状态 ID（唯一） */
  stateId: string;
  /** 捕获时间（毫秒） */
  capturedAt: number;
  /** 实体快照（不包含 mustExist 约束，纯数据） */
  entities: DataEntity[];
  /** workspace 目录快照 */
  workspace: WorkspaceSnapshot;
  /** system_stance 实体（理念 10） */
  stance: DataEntity;
  /** user_entity（理念 10） */
  user: DataEntity;
}

/**
 * 执行轨迹条目（路径执行的结构化记录）
 * 来自设计 Part II（问题 2：执行路径的"记录"职责缺失）
 */
export interface ExecutionLogEntry {
  /** 步骤名（capture-input / build-and-call / execute-tools / emit-and-stance） */
  step: string;
  /** 工具调用名（仅 execute-tools 步骤有） */
  toolName?: string;
  /** 时间戳 */
  timestamp: number;
  /** 步骤输入摘要 */
  input?: unknown;
  /** 步骤输出摘要 */
  output?: unknown;
  /** 步骤执行耗时（ms） */
  durationMs?: number;
  /** 工具调用轮次（仅 execute-tools 步骤有） */
  roundIndex?: number;
}

/**
 * 路径内检查点（轻量级 ≠ 新锚点）
 * 来自设计 Part II（问题 10：执行路径检查点机制缺失）
 *
 * 【关键边界】
 * - ExecutionCheckpoint 是路径内的执行记录，**不是**新锚点
 * - 不进入 EFSM 状态流转
 * - 失败时辅助回退分析
 */
export interface ExecutionCheckpoint {
  /** 检查点 ID */
  id: string;
  /** 触发检查点的步骤名 */
  stepName: string;
  /** 工具调用轮次（仅 execute-tools 步骤有） */
  roundIndex?: number;
  /** 检查点时的 intermediate 实体 ID 列表 */
  intermediateIds: string[];
  /** 检查点时的 anchorContext 状态哈希 */
  contextHash: string;
  /** 时间戳 */
  timestamp: number;
}
