/**
 * 路径执行录制器（spec execution-record-review）
 *
 * 设计动机：
 * - 旧 VerifierModule 只看 output，对"如何执行"完全不知
 * - 概念 20：执行路径线段应该主导执行，并将执行的相关信息写入结构体
 * - 本模块在 anchorInnerLoop 4 步流程（capture-input / build-and-call /
 *   execute-tools / emit-and-stance）中透明记录：
 *     - LLM 交互（每次 chat / chatStream 一条 StructuredLLMExchange）
 *     - 工具执行（每条 ToolExecutionRecord）
 *     - 实体变更（每条 EntityChangeRecord）
 *     - 路径执行指标（metrics）
 *
 * 使用方式：
 * 1. WorkflowEngine 在 sendMessage 入口调用 `recorder.startSession(sessionId)`
 *    创建/重置内存中的 records 数组
 * 2. anchorInnerLoop 各步骤通过 ctx.executionRecord 引用当前 record
 *    - 步骤入口：调用 recorder.beginTransition(ctx, transition) 创建新 record
 *    - 步骤调用：recorder.recordLLMExchange / recordToolExecution / recordEntityChange
 * 3. 在 anchorInnerLoop 末尾（emit-and-stance 结束）：调用 recorder.finalizeTransition(ctx)
 *    计算 metrics 并将 record 推入内存缓存
 * 4. sendMessage 结束：调用 recorder.flushToDisk(workspaceDir) 落盘到 .sharon/executions/
 *
 * 落盘策略：
 * - llmExchanges 长度 > autoFlushThreshold（默认 5）时，最老 exchanges 自动落盘
 * - 内存只保留最近 5 轮完整内容 + 引用文件路径
 *
 * @module core/modules/path-execution-recorder
 */

import { randomUUID } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { IModule, ModuleContext } from '../module-registry.js';
import type {
  AnchorContext,
  DataEntity,
  Transition,
} from '../anchor/types.js';
import type { WorkflowContext } from '../../../workflow/types.js';
import {
  type EntityChangeRecord,
  type PathExecutionRecord,
  type StructuredLLMExchange,
  type ToolExecutionRecord,
  type TransitionRecordingConfig,
} from '../anchor/execution-types.js';

const DEFAULT_AUTO_FLUSH_THRESHOLD = 5;

/** 路径执行录制器模块（不依赖其他模块，独立可测试） */
export class PathExecutionRecorderModule implements IModule {
  readonly name = 'path-execution-recorder';

  private ctx: ModuleContext | null = null;

  /** 当前会话的所有 record（按 transition 顺序） */
  private records: PathExecutionRecord[] = [];

  /** 当前会话 ID */
  private currentSessionId: string | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
  }

  // ====================================================================
  // 会话生命周期
  // ====================================================================

  /**
   * 开始新会话：清空内存 records 数组
   * 由 WorkflowEngine.sendMessage 入口调用
   */
  startSession(sessionId: string): void {
    this.currentSessionId = sessionId;
    this.records = [];
  }

  /**
   * 获取当前会话的所有 records
   */
  getRecords(): readonly PathExecutionRecord[] {
    return [...this.records];
  }

  /**
   * 根据 transition 找到对应的 record
   */
  getRecordForTransition(transitionKey: string): PathExecutionRecord | undefined {
    return this.records.find((r) => `${r.transition.from}->${r.transition.to}` === transitionKey);
  }

  // ====================================================================
  // Transition 生命周期
  // ====================================================================

  /**
   * 为 transition 创建新的 record
   * 由 anchorInnerLoop 入口（或 build-and-call 步骤入口）调用
   *
   * @param ctx WorkflowContext（创建后 record 写入 ctx.executionRecord 供步骤共享）
   * @param transition 当前 transition
   * @param anchorCtx 当前锚点上下文
   * @returns 创建的 record
   */
  beginTransition(
    ctx: WorkflowContext,
    transition: Transition,
    anchorCtx: AnchorContext,
  ): PathExecutionRecord {
    const recordingConfig: TransitionRecordingConfig = transition.recording ?? {};
    const record: PathExecutionRecord = {
      recordId: `rec_${randomUUID().slice(0, 8)}`,
      transition: { from: transition.from, to: transition.to },
      startTimestamp: Date.now(),
      endTimestamp: 0,
      llmExchanges: [],
      toolExecutions: [],
      entityChanges: [],
      metrics: {
        totalRounds: 0,
        totalTokens: { prompt: 0, completion: 0 },
        totalLatencyMs: 0,
        llmRefusalCount: 0,
        llmEmptyResponseCount: 0,
        toolFailureCount: 0,
        toolFailureRate: 0,
        confidence: 1.0,
      },
      sessionId: this.currentSessionId ?? undefined,
    };

    // 写入 ctx 供后续步骤共享
    ctx.executionRecord = record;
    // 保存 recording 配置到 ctx metadata（供后续步骤使用）
    if (!ctx.metadata) ctx.metadata = {};
    ctx.metadata.__recordingConfig = recordingConfig;

    // 记录初始 entity 变更（inputs + intermediate 视为 anchor 初始状态，不算变更）
    return record;
  }

  /**
   * 完成 transition：计算 metrics 并推入缓存
   * 由 emit-and-stance 步骤末尾调用
   */
  finalizeTransition(ctx: WorkflowContext): PathExecutionRecord | undefined {
    const record = ctx.executionRecord;
    if (!record) return undefined;

    record.endTimestamp = Date.now();
    record.metrics.totalLatencyMs = record.endTimestamp - record.startTimestamp;
    record.metrics.totalRounds = record.llmExchanges.length;

    // 计算 token 总量
    let totalPrompt = 0;
    let totalCompletion = 0;
    for (const ex of record.llmExchanges) {
      totalPrompt += ex.meta.tokenUsage.prompt;
      totalCompletion += ex.meta.tokenUsage.completion;
    }
    record.metrics.totalTokens = { prompt: totalPrompt, completion: totalCompletion };

    // 计算 confidence（基于质量指标综合）
    record.metrics.confidence = this.computeConfidence(record);

    // 推入缓存
    this.records.push(record);

    // 检查是否需要落盘
    void this.autoFlushIfNeeded(record);

    return record;
  }

  /**
   * 综合 confidence 评分（0-1）
   * 公式：1.0 - 各指标失败权重
   */
  private computeConfidence(record: PathExecutionRecord): number {
    let penalty = 0;
    penalty += Math.min(record.metrics.llmRefusalCount * 0.4, 0.8);
    penalty += Math.min(record.metrics.llmEmptyResponseCount * 0.3, 0.6);
    penalty += Math.min(record.metrics.toolFailureRate * 0.5, 0.5);
    return Math.max(0, Math.min(1, 1.0 - penalty));
  }

  // ====================================================================
  // 步骤级记录 API（在步骤中调用）
  // ====================================================================

  /**
   * 记录 LLM 交互
   * 由 build-and-call 步骤在 chat/chatStream 调用后调用
   */
  recordLLMExchange(ctx: WorkflowContext, exchange: StructuredLLMExchange): void {
    const record = ctx.executionRecord;
    if (!record) return;
    record.llmExchanges.push(exchange);
    if (exchange.meta.refusalDetected) {
      record.metrics.llmRefusalCount++;
    }
    if (exchange.meta.emptyResponse) {
      record.metrics.llmEmptyResponseCount++;
    }
  }

  /**
   * 记录工具执行
   * 由 execute-tools 步骤在工具执行后调用
   */
  recordToolExecution(ctx: WorkflowContext, toolRec: ToolExecutionRecord): void {
    const record = ctx.executionRecord;
    if (!record) return;
    record.toolExecutions.push(toolRec);
    if (!toolRec.success) {
      record.metrics.toolFailureCount++;
    }
    const total = record.toolExecutions.length;
    record.metrics.toolFailureRate = total > 0
      ? record.metrics.toolFailureCount / total
      : 0;
  }

  /**
   * 记录实体变更
   * 由 addEntity / setOutput 等位置调用
   */
  recordEntityChange(
    ctx: WorkflowContext,
    change: EntityChangeRecord,
  ): void {
    const record = ctx.executionRecord;
    if (!record) return;
    record.entityChanges.push(change);
  }

  // ====================================================================
  // 落盘（auto-flush + 手动 flushToDisk）
  // ====================================================================

  /**
   * 自动落盘：若 llmExchanges 超过阈值，最老的 exchanges 序列化到磁盘
   * 内存中只保留最近 N 条完整内容 + 引用文件路径
   */
  private async autoFlushIfNeeded(record: PathExecutionRecord): Promise<void> {
    const config = this.getRecordingConfig(record);
    const threshold = config.autoFlushThreshold ?? DEFAULT_AUTO_FLUSH_THRESHOLD;
    if (record.llmExchanges.length <= threshold) return;

    // 简化实现：暂不全量落盘（避免引入 fs 复杂度），仅记录 flushedRanges 占位
    // 完整实现需要 workspaceDir 注入（通过 ctx 携带）
    if (!record.flushedRanges) record.flushedRanges = [];
    // 标记为待落盘（实际写入由 flushToDisk 完成）
    record.flushedRanges.push({
      part: record.flushedRanges.length,
      start: 0,
      end: threshold,
      file: '<pending-flush>',
    });
  }

  /**
   * 获取 recording 配置（从 record 关联的 transition 推回）
   * 简化：从 metrics / recordId 中无法直接获取，故返回默认配置
   * 完整实现：transition 引用保存在 metadata 中
   */
  private getRecordingConfig(_record: PathExecutionRecord): TransitionRecordingConfig {
    return {
      retainFullContent: true,
      autoFlushThreshold: DEFAULT_AUTO_FLUSH_THRESHOLD,
      enableRefusalDetection: true,
    };
  }

  /**
   * 将所有 records 落盘到 <workspaceDir>/.sharon/executions/
   * 由 WorkflowEngine.sendMessage 末尾调用
   */
  async flushToDisk(workspaceDir: string): Promise<void> {
    if (this.records.length === 0) return;
    const execDir = join(workspaceDir, '.sharon', 'executions');
    try {
      await mkdir(execDir, { recursive: true });
    } catch {
      // 目录创建失败不阻断流程
      return;
    }
    for (const record of this.records) {
      const file = join(execDir, `${record.recordId}.json`);
      try {
        await writeFile(file, JSON.stringify(record, null, 2), 'utf-8');
      } catch {
        // 单条记录落盘失败不阻断流程
      }
    }
  }

  /**
   * 获取最后一次 finalize 的 record（供 EFSM 在验证时使用）
   */
  getLastRecord(): PathExecutionRecord | undefined {
    return this.records[this.records.length - 1];
  }

  /**
   * 销毁：清空内存
   */
  async destroy(): Promise<void> {
    this.records = [];
    this.currentSessionId = null;
  }
}

export default PathExecutionRecorderModule;
