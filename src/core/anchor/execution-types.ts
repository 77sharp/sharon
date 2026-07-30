/**
 * 执行路径记录 + 结构化审查（Execution Record + Structured Review）数据类型
 *
 * 设计动机（来自 spec.md）：
 * - VerifierModule 只看最终 output，对执行过程一无所知
 * - 反问式回答全通过 / 空响应无限重试 / LLM 进出自由文本无结构化
 * - 解决方式：执行路径段产出 PathExecutionRecord（结构化执行信息），
 *   审查器结合 record + 目标锚点需求进行结构化多维审查
 *
 * 涉及 4 个核心数据结构：
 * 1. StructuredLLMExchange  —  LLM 输入输出的结构化包装
 * 2. PathExecutionRecord    —  执行路径段产出的完整执行记录
 * 3. AnchorStateRequirement —  目标锚点声明的状态需求（结构化）
 * 4. VerifierReport         —  审查器多维结构化输出
 *
 * @module core/anchor/execution-types
 */

import type { Anchor, DataEntity, DataEntityType, EntityRequirement } from './types.js';

// ============================================================================
// 1. StructuredLLMExchange — LLM 输入输出的结构化包装
// ============================================================================

/**
 * LLM 上下文消息（结构化版本）
 * - 比裸 {role, content} 多 entityRef 字段，便于审查时回溯消息来源
 */
export interface StructuredContextMessage {
  role: string;
  content: string;
  /** 引用的实体 ID（用于审查时回溯） */
  entityRef?: string;
}

/** LLM 工具描述（结构化） */
export interface StructuredToolOffered {
  name: string;
  description: string;
  schema: unknown;
}

/** LLM 输入 */
export interface StructuredLLMInput {
  systemPrompt: string;
  contextMessages: StructuredContextMessage[];
  toolsOffered: StructuredToolOffered[];
  /** 期望输出类型（来自 transition.outputEntity.type） */
  expectedOutputType: string;
}

/** LLM 工具调用（结构化） */
export interface StructuredToolCall {
  name: string;
  arguments: unknown;
  callId: string;
}

/** LLM 输出 */
export interface StructuredLLMOutput {
  rawContent: string;
  toolCallsRequested: StructuredToolCall[];
  /** 若 LLM 返回 JSON，解析后存放 */
  parsedStructuredOutput?: unknown;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter';
}

/** LLM 交换元信息 */
export interface StructuredLLMExchangeMeta {
  /** 是否检测到反问模式（"I'd love to help" / "我可以帮你..."） */
  refusalDetected: boolean;
  /** 是否空响应 */
  emptyResponse: boolean;
  tokenUsage: { prompt: number; completion: number };
  /** 是否因 token 限制被截断 */
  truncated: boolean;
}

/**
 * LLM 交互的结构化记录
 *
 * 用途：解决概念 19 "模块间通信结构化" 问题，让审查器看到 LLM 的输入/输出
 * 完整内容 + 元信息（反问检测、空响应、token 使用、截断）
 */
export interface StructuredLLMExchange {
  exchangeId: string;
  round: number;
  timestamp: number;
  latencyMs: number;

  input: StructuredLLMInput;
  output: StructuredLLMOutput;
  meta: StructuredLLMExchangeMeta;
}

// ============================================================================
// 2. PathExecutionRecord — 执行路径段产出的结构化执行记录
// ============================================================================

/** 工具执行记录 */
export interface ToolExecutionRecord {
  toolName: string;
  arguments: unknown;
  /** 是否成功 */
  success: boolean;
  /** 结果（成功时为 data，失败时为 error） */
  result?: unknown;
  error?: string;
  /** 耗时（ms） */
  durationMs: number;
  /** 工具调用轮次（1-based） */
  roundIndex: number;
  /** 是否因重复调用被去重 */
  deduplicated?: boolean;
  /** 是否因达到调用次数上限被阻止 */
  blockedByLimit?: boolean;
  timestamp: number;
}

/** 实体变更记录 */
export interface EntityChangeRecord {
  entityId: string;
  entityType: DataEntityType;
  /** 变更类型：created / updated / removed */
  changeType: 'created' | 'updated' | 'removed';
  /** 关联的锚点/工具 */
  source: { anchorId: string; tool?: string; llm?: boolean };
  summary: string;
  timestamp: number;
}

/** 路径执行指标（快速过滤用） */
export interface PathExecutionMetrics {
  totalRounds: number;
  totalTokens: { prompt: number; completion: number };
  totalLatencyMs: number;
  /** LLM 拒绝回答次数（反问模式） */
  llmRefusalCount: number;
  /** LLM 返回空响应次数 */
  llmEmptyResponseCount: number;
  toolFailureCount: number;
  /** 0-1 */
  toolFailureRate: number;
  /** 路径执行置信度 0-1 */
  confidence: number;
}

/**
 * 路径执行记录（每次 transition 一份）
 *
 * 由 PathExecutionRecorderModule 在 anchorInnerLoop 中透明记录。
 * 包含 LLM 交互全记录 + 工具执行 + 实体变更 + 路径指标。
 *
 * 落盘策略：
 * - 超过 autoFlushThreshold（默认 5）轮时，最老 exchanges 自动落盘
 * - 内存只保留最近 5 轮完整内容 + 引用文件路径
 * - 审查时按需从磁盘加载
 */
export interface PathExecutionRecord {
  /** UUID，唯一标识 */
  recordId: string;
  /** 路径起止锚点 */
  transition: { from: string; to: string };
  startTimestamp: number;
  endTimestamp: number;

  /** 每次 LLM 调用一条记录 */
  llmExchanges: StructuredLLMExchange[];
  /** 工具执行记录 */
  toolExecutions: ToolExecutionRecord[];
  /** 实体变更追踪 */
  entityChanges: EntityChangeRecord[];

  /** 路径执行指标 */
  metrics: PathExecutionMetrics;

  /** 关联的会话 ID（可选） */
  sessionId?: string;
  /** 已落盘的轮次索引范围（[{start, end}, ...]） */
  flushedRanges?: Array<{ part: number; start: number; end: number; file: string }>;
}

// ============================================================================
// 3. AnchorStateRequirement — 目标锚点声明的状态需求（结构化）
// ============================================================================

/** 实体内容约束 */
export interface ContentConstraint {
  /** 至少出现一个关键词（语义验证用） */
  keywordInContent?: string[];
  /** 最小内容长度 */
  minContentLength?: number;
  /** 禁止出现的模式（反问模板） */
  forbiddenPatterns?: string[];
}

/** 必填实体条目 */
export interface RequiredEntityEntry {
  type: string;
  mustExist: boolean;
  description: string;
  /** 可选的内容约束（语义验证） */
  contentConstraint?: ContentConstraint;
}

/** 质量约束（路径执行质量） */
export interface QualityConstraints {
  /** 默认 0 */
  maxLLMRefusalCount?: number;
  /** 默认 0 */
  maxLLMEmptyCount?: number;
  /** 默认 0.3 */
  maxToolFailureRate?: number;
  /** 默认 0.5 */
  minConfidence?: number;
  /** 默认 true，禁止反问式回答 */
  requireActualAnswer?: boolean;
}

/**
 * 锚点状态需求（结构化版本，替代松散 EntityRequirement）
 *
 * 用途：让审查器明确知道"目标锚点要求什么"，
 * 结合 PathExecutionRecord 进行语义级匹配（关键词、长度、反问检测）。
 */
export interface AnchorStateRequirement {
  anchorId: string;
  anchorName: string;

  /** 必填实体 */
  requiredEntities: RequiredEntityEntry[];
  /** 质量约束（路径执行质量） */
  qualityConstraints?: QualityConstraints;
}

/**
 * 从 Anchor + 简单描述生成 AnchorStateRequirement
 * - requiredEntities 从 anchor.inputEntities 推导
 * - qualityConstraints 走默认值
 */
export function deriveAnchorRequirement(
  anchor: Anchor,
  options?: {
    qualityConstraints?: QualityConstraints;
  },
): AnchorStateRequirement {
  return {
    anchorId: anchor.id,
    anchorName: anchor.name,
    requiredEntities: anchor.inputEntities.map((req) => ({
      type: req.type,
      mustExist: req.mustExist,
      description: req.description,
    })),
    // spec eliminate-string-hardcoding Task 6：内嵌默认值已移除
    // qualityConstraints 现在仅作为可选 hint 传入 LLM prompt
    qualityConstraints: options?.qualityConstraints ?? {},
  };
}

// ============================================================================
// 4. VerifierReport — 审查器多维结构化输出
// ============================================================================

/** 审查维度 */
export type ReviewDimension =
  | 'entity_completeness'
  | 'execution_quality'
  | 'llm_reliability'
  | 'tool_success'
  | 'semantic_match';

/** 维度状态 */
export type DimensionStatus = 'pass' | 'fail' | 'warn' | 'skip';

/** 单维度审查结果 */
export interface DimensionalCheck {
  dimension: ReviewDimension;
  status: DimensionStatus;
  /** 0-1 */
  score: number;
  /** 引用 ExecutionRecord 具体条目（可读的证据） */
  evidence: string;
  /** 建议的修复方向 */
  remedy?: string;
}

/** 建议动作 */
export type SuggestedAction = 'proceed' | 'replan' | 'retry_last_step' | 'human_review';

/**
 * 审查报告（多维结构化）
 *
 * 替代旧的 { valid: boolean; reason?: string } 二元判定。
 * 提供多维度独立检查 + 建议动作（proceed / replan / retry / human_review）。
 */
export interface VerifierReport {
  overall: 'pass' | 'warn' | 'fail';
  summary: string;
  /** 0-1 */
  confidence: number;

  /** 分维度审查结果 */
  dimensionalChecks: DimensionalCheck[];

  /** 建议动作（供 EFSM 决策） */
  suggestedAction: SuggestedAction;
}

// ============================================================================
// Transition.recording 字段（扩展 Transition 接口）
// ============================================================================

/**
 * Transition 录制配置（spec ADDED 部分）
 * 嵌入 transition 的可选配置，控制 PathExecutionRecorder 的行为
 */
export interface TransitionRecordingConfig {
  /** 是否完整保留 prompt/response（默认 true） */
  retainFullContent?: boolean;
  /** 内存满 N 条 exchanges 时落盘（默认 5） */
  autoFlushThreshold?: number;
  /** 启用反问检测（默认 true） */
  enableRefusalDetection?: boolean;
}

// ============================================================================
// 拒绝回答 / 反问模式检测（regret patterns）
// ============================================================================

/**
 * 检测文本是否为反问/拒绝回答
 *
 * spec eliminate-string-hardcoding Task 4：
 * - 内嵌 11 个正则模式已移除
 * - 模式从 `.sharon/config.json` 的 `review.refusalPatterns` 加载（默认空数组）
 * - LLM 主导审查（semantic_match 维度）已替代此函数作为主判定
 * - 此函数保留为可选辅助：用户可配置自定义模式
 */
export function detectRefusal(text: string, patterns?: RegExp[]): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const activePatterns = patterns ?? loadRefusalPatterns();
  if (activePatterns.length === 0) return false;
  return activePatterns.some((p) => p.test(trimmed));
}

/** 从 config 加载反问模式（默认空数组） */
function loadRefusalPatterns(): RegExp[] {
  try {
    const configModule = require('../config/config-loader.js') as {
      loadConfig: (root?: string) => {
        review: { refusalPatterns: string[] };
      };
    };
    const cfg = configModule.loadConfig();
    return (cfg.review.refusalPatterns ?? []).map((p) => new RegExp(p));
  } catch {
    return [];
  }
}
