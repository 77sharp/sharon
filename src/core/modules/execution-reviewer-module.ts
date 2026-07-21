/**
 * 执行审查器（spec execution-record-review）
 *
 * 设计动机：
 * - 旧 VerifierModule 只看 output，反问式回答全通过、空响应无限重试
 * - 概念 20（续）：审查器要包含对结构体综合即将进入的锚点信息的结构体进行审查
 * - ExecutionReviewerModule 是统一审查入口，集成：
 *   1. 旧 7 个验证器（output_exists / output_non_empty / output_type_match /
 *      file_exists / file_is_valid / output_quality / state_match）→ 包装为 DimensionalCheck
 *   2. 新增 metric_review 维度：检查 llmRefusalCount / llmEmptyResponseCount /
 *      toolFailureRate / confidence
 *   3. 新增 semantic_review 维度：LLM 增强版 output_quality，喂入 ExecutionRecord + Requirement
 *
 * 输出 VerifierReport（含 5 维度 + suggestedAction 决策建议）。
 *
 * @module core/modules/execution-reviewer-module
 */

import {
  existsSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
  renameSync,
  mkdirSync,
} from 'node:fs';
import { join, extname, basename } from 'node:path';
import type { IModule, ModuleContext } from '../module-registry.js';
import type {
  AnchorContext,
  NamedVerifier,
  VerifierResult,
} from '../anchor/types.js';
import { getRequiredState } from '../anchor/types.js';
import type { LlmModule } from './llm-module.js';
import { emitExtensionEvent } from '../flow-display.js';
import {
  type AnchorStateRequirement,
  type DimensionStatus,
  type DimensionalCheck,
  type PathExecutionRecord,
  type ReviewDimension,
  type SuggestedAction,
  type VerifierReport,
} from '../anchor/execution-types.js';

// ============================================================================
// 工具：判定 overall 状态 + suggestedAction
// ============================================================================

/**
 * 综合各维度结果得出 overall 状态
 * - 任一 fail → overall = 'fail'
 * - 全部 pass 但有 warn → 'warn'
 * - 全部 pass → 'pass'
 */
function aggregateOverall(checks: DimensionalCheck[]): {
  overall: 'pass' | 'warn' | 'fail';
  confidence: number;
  suggestedAction: SuggestedAction;
} {
  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  const allPass = checks.every((c) => c.status === 'pass' || c.status === 'skip');

  const overall: 'pass' | 'warn' | 'fail' = hasFail
    ? 'fail'
    : (hasWarn ? 'warn' : 'pass');

  // confidence = 各维度 score 的平均（仅 pass / warn / fail 计入）
  const scored = checks.filter((c) => c.status !== 'skip');
  const confidence = scored.length === 0
    ? 0
    : scored.reduce((acc, c) => acc + c.score, 0) / scored.length;

  // suggestedAction 决策
  let suggestedAction: SuggestedAction = 'proceed';
  if (hasFail) {
    // 多个 fail → replan；单个 fail 可 retry
    const failCount = checks.filter((c) => c.status === 'fail').length;
    if (failCount >= 2) {
      suggestedAction = 'replan';
    } else {
      // 单个 fail：若 confidence 极低则 human_review，否则 retry
      if (confidence < 0.2) {
        suggestedAction = 'human_review';
      } else {
        suggestedAction = 'retry_last_step';
      }
    }
  } else if (hasWarn) {
    suggestedAction = 'proceed';
  } else if (allPass) {
    suggestedAction = 'proceed';
  }

  return { overall, confidence, suggestedAction };
}

/** 空 DimensionalCheck（用于 skip 状态） */
function skipCheck(dimension: ReviewDimension, evidence: string): DimensionalCheck {
  return {
    dimension,
    status: 'skip',
    score: 0,
    evidence,
  };
}

// ============================================================================
// 主类
// ============================================================================

/**
 * 执行审查器模块
 *
 * 暴露：
 * - getBuiltinVerifiers()  →  旧 7 个验证器（包装为新格式）
 * - review(record, requirement)  →  VerifierReport（多维度结构化审查）
 *
 * 向后兼容：
 * - 旧 VerifierModule 通过 ExecutionReviewerModule.verify 委派（保留 API）
 * - EFSM driver 通过 review() 拿 VerifierReport，根据 suggestedAction 决策
 */
export class ExecutionReviewerModule implements IModule {
  readonly name = 'execution-reviewer';

  private ctx: ModuleContext | null = null;

  /** 旧验证器映射（name → NamedVerifier） */
  private builtinVerifiers = new Map<string, NamedVerifier>();

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    this.registerBuiltins();
  }

  /**
   * 获取所有旧验证器（供 EFSM / 旧 VerifierModule 兼容层访问）
   */
  getBuiltinVerifiers(): NamedVerifier[] {
    return Array.from(this.builtinVerifiers.values());
  }

  /**
   * 按名称获取旧验证器
   */
  getBuiltinVerifier(name: string): NamedVerifier | undefined {
    return this.builtinVerifiers.get(name);
  }

  /**
   * 列出所有已注册验证器名称
   */
  listBuiltinVerifiers(): string[] {
    return Array.from(this.builtinVerifiers.keys());
  }

  /**
   * 注册旧验证器（供扩展）
   */
  registerBuiltinVerifier(verifier: NamedVerifier): void {
    this.builtinVerifiers.set(verifier.name, verifier);
  }

  // ====================================================================
  // 核心：review()
  // ====================================================================

  /**
   * 综合审查：执行 PathExecutionRecord + AnchorStateRequirement 的多维审查
   * @param record 执行记录（来自 PathExecutionRecorder）
   * @param requirement 目标锚点需求（来自 AnchorPlanner 推导）
   * @returns VerifierReport
   */
  async review(
    record: PathExecutionRecord,
    requirement: AnchorStateRequirement,
    options?: {
      /** 是否启用 semantic_review（LLM 增强） */
      enableSemantic?: boolean;
      /** 旧验证器白名单（不传则全部跑） */
      legacyVerifierNames?: string[];
    },
  ): Promise<VerifierReport> {
    const checks: DimensionalCheck[] = [];

    // 1. metric_review：基于 record.metrics 的快速检查
    checks.push(this.metricReview(record, requirement));

    // 2. llm_reliability：基于 record.llmExchanges 的反问/空响应检查
    checks.push(this.llmReliabilityReview(record, requirement));

    // 3. tool_success：基于 record.toolExecutions 的工具成功率检查
    checks.push(this.toolSuccessReview(record, requirement));

    // 4. entity_completeness：基于 requirement.requiredEntities 的实体完整性检查
    //    注意：entity 信息在 record.entityChanges 中（已变更）+ AnchorContext 外部实体
    checks.push(this.entityCompletenessReview(record, requirement));

    // 5. semantic_match（可选）：LLM 增强版语义匹配
    if (options?.enableSemantic) {
      const semCheck = await this.semanticReview(record, requirement);
      checks.push(semCheck);
    }

    const { overall, confidence, suggestedAction } = aggregateOverall(checks);
    const summary = this.buildSummary(overall, checks, suggestedAction);

    // 发射审查事件
    try {
      emitExtensionEvent('verifier_report', {
        overall,
        confidence,
        suggestedAction,
        checks: checks.map((c) => ({
          dimension: c.dimension,
          status: c.status,
          score: c.score,
        })),
      });
    } catch {
      // 忽略事件发射错误
    }

    return {
      overall,
      summary,
      confidence,
      dimensionalChecks: checks,
      suggestedAction,
    };
  }

  /**
   * 旧 VerifierModule.verify 的兼容接口
   * - 按 verifierNames 顺序执行旧验证器
   * - 第一个失败即返回
   * - 任一失败返回 { valid: false, reason }
   *
   * @deprecated 推荐使用 ExecutionReviewerModule.review() 获取多维结构化报告
   */
  async verify(
    verifierNames: string[],
    anchorCtx: AnchorContext,
  ): Promise<VerifierResult> {
    if (verifierNames.length === 0) {
      return { valid: true };
    }
    for (const name of verifierNames) {
      const verifier = this.builtinVerifiers.get(name);
      if (!verifier) {
        // 未知验证器名：跳过（不阻断流程）
        continue;
      }
      const result = await Promise.resolve(verifier.verify(anchorCtx));
      // 触发兼容事件
      this.emitLegacyDecision(name, result, anchorCtx);
      if (!result.valid) {
        return result;
      }
    }
    return { valid: true };
  }

  // ====================================================================
  // 5 个审查维度
  // ====================================================================

  /** metric_review 维度 */
  private metricReview(
    record: PathExecutionRecord,
    requirement: AnchorStateRequirement,
  ): DimensionalCheck {
    const quality = requirement.qualityConstraints ?? {};
    const maxRefusal = quality.maxLLMRefusalCount ?? 0;
    const maxEmpty = quality.maxLLMEmptyCount ?? 0;
    const maxFailureRate = quality.maxToolFailureRate ?? 0.3;
    const minConfidence = quality.minConfidence ?? 0.5;

    const refusalOk = record.metrics.llmRefusalCount <= maxRefusal;
    const emptyOk = record.metrics.llmEmptyResponseCount <= maxEmpty;
    const failureOk = record.metrics.toolFailureRate <= maxFailureRate;
    const confidenceOk = record.metrics.confidence >= minConfidence;

    const failed: string[] = [];
    if (!refusalOk) failed.push(`llmRefusalCount=${record.metrics.llmRefusalCount} > ${maxRefusal}`);
    if (!emptyOk) failed.push(`llmEmptyResponseCount=${record.metrics.llmEmptyResponseCount} > ${maxEmpty}`);
    if (!failureOk) failed.push(`toolFailureRate=${record.metrics.toolFailureRate.toFixed(2)} > ${maxFailureRate}`);
    if (!confidenceOk) failed.push(`confidence=${record.metrics.confidence.toFixed(2)} < ${minConfidence}`);

    // 边界值检测：任一指标接近阈值（80% 以上）则 warn
    // 注：阈值=0 时跳过边界检查（避免 0 * 0.8 = 0 触发误判）
    const nearEdge =
      (maxRefusal > 0 && record.metrics.llmRefusalCount >= maxRefusal * 0.8) ||
      (maxEmpty > 0 && record.metrics.llmEmptyResponseCount >= maxEmpty * 0.8) ||
      (maxFailureRate > 0 && record.metrics.toolFailureRate >= maxFailureRate * 0.8);

    const status: DimensionStatus = failed.length > 0 ? 'fail' : (nearEdge ? 'warn' : 'pass');
    const score = failed.length === 0
      ? (nearEdge ? 0.7 : 1.0)
      : 0.0;

    return {
      dimension: 'execution_quality',
      status,
      score,
      evidence: failed.length > 0
        ? `质量指标超阈值: ${failed.join('; ')}`
        : `所有质量指标在阈值内 (refusal=${record.metrics.llmRefusalCount}, empty=${record.metrics.llmEmptyResponseCount}, failureRate=${record.metrics.toolFailureRate.toFixed(2)}, confidence=${record.metrics.confidence.toFixed(2)})`,
      remedy: failed.length > 0
        ? '降低工具失败率 / 提升 LLM 响应质量 / 提升 confidence'
        : undefined,
    };
  }

  /** llm_reliability 维度 */
  private llmReliabilityReview(
    record: PathExecutionRecord,
    requirement: AnchorStateRequirement,
  ): DimensionalCheck {
    const requireActualAnswer = requirement.qualityConstraints?.requireActualAnswer ?? true;

    // 检查每个 LLM exchange 是否有反问/空响应
    const refusals: string[] = [];
    const empties: string[] = [];
    for (let i = 0; i < record.llmExchanges.length; i++) {
      const ex = record.llmExchanges[i];
      if (ex.meta.refusalDetected) refusals.push(`round${i + 1}`);
      if (ex.meta.emptyResponse) empties.push(`round${i + 1}`);
    }

    let status: DimensionStatus = 'pass';
    let evidence = `LLM 可靠性: 拒绝=${refusals.length}, 空响应=${empties.length}`;
    let remedy: string | undefined;

    if (requireActualAnswer && refusals.length > 0) {
      status = 'fail';
      evidence += `, 拒绝轮次=${refusals.join(',')}`;
      remedy = '需在 prompt 中明确禁止反问式回答';
    } else if (empties.length > 0) {
      status = 'warn';
      evidence += `, 空响应轮次=${empties.join(',')}`;
    }

    return {
      dimension: 'llm_reliability',
      status,
      score: status === 'pass' ? 1.0 : (status === 'warn' ? 0.6 : 0.0),
      evidence,
      remedy,
    };
  }

  /** tool_success 维度 */
  private toolSuccessReview(
    record: PathExecutionRecord,
    _requirement: AnchorStateRequirement,
  ): DimensionalCheck {
    const total = record.toolExecutions.length;
    const success = record.toolExecutions.filter((t) => t.success).length;
    const successRate = total > 0 ? success / total : 1.0;

    if (total === 0) {
      return {
        dimension: 'tool_success',
        status: 'skip',
        score: 1.0,
        evidence: '本路径无工具调用',
      };
    }

    let status: DimensionStatus = 'pass';
    if (successRate < 0.5) status = 'fail';
    else if (successRate < 0.8) status = 'warn';

    return {
      dimension: 'tool_success',
      status,
      score: successRate,
      evidence: `工具执行: ${success}/${total} 成功 (${(successRate * 100).toFixed(0)}%)`,
      remedy: status === 'fail' ? '检查工具参数 / 修复工具失败原因' : undefined,
    };
  }

  /** entity_completeness 维度 */
  private entityCompletenessReview(
    record: PathExecutionRecord,
    requirement: AnchorStateRequirement,
  ): DimensionalCheck {
    // 从 record.entityChanges 中提取已创建/更新的实体类型集合
    const presentTypes = new Set<string>();
    for (const change of record.entityChanges) {
      if (change.changeType === 'created' || change.changeType === 'updated') {
        presentTypes.add(change.entityType);
      }
    }

    const missing: string[] = [];
    for (const req of requirement.requiredEntities) {
      if (req.mustExist && !presentTypes.has(req.type)) {
        missing.push(req.type);
      }
    }

    const status: DimensionStatus = missing.length > 0 ? 'fail' : 'pass';
    return {
      dimension: 'entity_completeness',
      status,
      score: missing.length === 0 ? 1.0 : Math.max(0, 1.0 - missing.length * 0.3),
      evidence: missing.length > 0
        ? `缺少必填实体: ${missing.join(', ')}`
        : `所有必填实体已存在: ${Array.from(presentTypes).join(', ') || '(本路径未产出实体)'}`,
      remedy: missing.length > 0 ? `需产出实体: ${missing.join(', ')}` : undefined,
    };
  }

  /** semantic_review 维度（LLM 增强版） */
  private async semanticReview(
    record: PathExecutionRecord,
    requirement: AnchorStateRequirement,
  ): Promise<DimensionalCheck> {
    const llm = this.ctx?.getModule<LlmModule>('llm');
    if (!llm) {
      return skipCheck('semantic_match', 'LLM 不可用，跳过 semantic_review');
    }

    // 准备上下文：最后一个 LLM exchange 的 output（通常是最终回答）
    const lastExchange = record.llmExchanges[record.llmExchanges.length - 1];
    if (!lastExchange) {
      return skipCheck('semantic_match', '无 LLM exchange，跳过 semantic_review');
    }

    const finalOutput = lastExchange.output.rawContent;
    const goalDesc = requirement.requiredEntities
      .map((r) => `${r.type}: ${r.description}`)
      .join('; ') || 'task output';

    const prompt = `You are a semantic quality reviewer. Determine if the final output semantically satisfies the anchor requirements.

Anchor requirement: ${requirement.anchorName} (${requirement.anchorId})
Required entities: ${goalDesc}
Quality constraints: ${JSON.stringify(requirement.qualityConstraints || {})}

Final output (first 1000 chars): ${finalOutput.slice(0, 1000)}

Execution summary: ${record.llmExchanges.length} LLM calls, ${record.toolExecutions.length} tool calls, confidence=${record.metrics.confidence.toFixed(2)}

Respond with ONLY a JSON object: {"status": "pass" | "fail" | "warn", "score": 0-1, "evidence": "brief explanation", "remedy": "optional fix direction"}`;

    try {
      const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 256 });
      if (result && typeof result === 'object') {
        const r = result as {
          status?: 'pass' | 'fail' | 'warn';
          score?: number;
          evidence?: string;
          remedy?: string;
        };
        const status: DimensionStatus =
          r.status === 'pass' || r.status === 'fail' || r.status === 'warn'
            ? r.status
            : 'warn';
        return {
          dimension: 'semantic_match',
          status,
          score: typeof r.score === 'number' ? r.score : 0.5,
          evidence: r.evidence || 'LLM 语义审查完成',
          ...(r.remedy !== undefined ? { remedy: r.remedy } : {}),
        };
      }
    } catch {
      // LLM 失败：降级为 metric_review 的代理
    }
    return skipCheck('semantic_match', 'LLM semantic review 失败，已降级为 metric_review');
  }

  /**
   * 构造 summary
   */
  private buildSummary(
    overall: 'pass' | 'warn' | 'fail',
    checks: DimensionalCheck[],
    suggestedAction: SuggestedAction,
  ): string {
    const failedDims = checks
      .filter((c) => c.status === 'fail')
      .map((c) => c.dimension);
    if (failedDims.length > 0) {
      return `[${overall.toUpperCase()}] 审查失败: ${failedDims.join(', ')}，建议动作=${suggestedAction}`;
    }
    const warnDims = checks.filter((c) => c.status === 'warn').map((c) => c.dimension);
    if (warnDims.length > 0) {
      return `[${overall.toUpperCase()}] 审查通过但有警告: ${warnDims.join(', ')}`;
    }
    return `[PASS] 全部 ${checks.length} 维度审查通过`;
  }

  // ====================================================================
  // 旧 7 个验证器（与 VerifierModule 行为保持一致，包装为新格式）
  // ====================================================================

  /**
   * 递归扫描工作目录中的图片文件
   */
  private scanWorkspaceImages(dir: string, maxDepth = 3): string[] {
    const imageExts = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp']);
    const results: string[] = [];

    const scan = (currentDir: string, depth: number): void => {
      if (depth > maxDepth) return;
      let entries: string[];
      try {
        entries = readdirSync(currentDir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.startsWith('.')) continue;
        const fullPath = join(currentDir, entry);
        let stat;
        try {
          stat = statSync(fullPath);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          scan(fullPath, depth + 1);
        } else if (imageExts.has(extname(entry).toLowerCase())) {
          results.push(fullPath);
        }
      }
    };

    scan(dir, 0);
    return results;
  }

  /**
   * 验证图片文件有效性
   */
  private validateImageFile(absPath: string): string | null {
    const stat = statSync(absPath);
    if (stat.size < 1024) {
      return `大小仅 ${stat.size} 字节，可能是错误页面或空文件`;
    }
    try {
      const fd = openSync(absPath, 'r');
      const buf = Buffer.alloc(16);
      readSync(fd, buf, 0, 16, 0);
      closeSync(fd);
      const head = buf.toString('ascii', 0, 16).trim().toLowerCase();
      if (head.startsWith('<!doctype') || head.startsWith('<html')) {
        return '内容是 HTML 文档，不是有效图片';
      }
    } catch {
      // 忽略头部检查
    }
    return null;
  }

  private quarantineFile(filePath: string, workspaceDir: string): void {
    const quarantineDir = join(workspaceDir, '.sharon', 'quarantine');
    try {
      mkdirSync(quarantineDir, { recursive: true });
    } catch {
      // 忽略
    }
    const fileName = basename(filePath);
    const timestamp = Date.now();
    const destPath = join(quarantineDir, `${timestamp}_${fileName}`);
    try {
      renameSync(filePath, destPath);
    } catch {
      // 隔离失败忽略
    }
  }

  /**
   * 发射兼容事件（供 VerifierModule 兼容层使用）
   */
  private emitLegacyDecision(
    name: string,
    result: VerifierResult,
    anchorCtx: AnchorContext,
  ): void {
    try {
      const expectedType = anchorCtx.transition?.outputEntity.type;
      let hitSource: 'intermediate' | 'preStanceOutput' | 'output' | undefined;

      if (result.valid && expectedType) {
        const intermediates = anchorCtx.getIntermediateEntities?.() || [];
        if (intermediates.some((e) => e.type === expectedType)) {
          hitSource = 'intermediate';
        } else {
          const preOutput = anchorCtx.getPreStanceOutput?.();
          if (preOutput && (preOutput.type === expectedType ||
              preOutput.type === 'draft_output' || preOutput.type === 'final_output')) {
            hitSource = 'preStanceOutput';
          } else {
            const output = anchorCtx.getOutput?.();
            if (output) {
              hitSource = 'output';
            }
          }
        }
      }

      emitExtensionEvent('verifier_decision', {
        name,
        valid: result.valid,
        reason: result.reason,
        hitSource,
        outputType: expectedType,
      });
    } catch {
      // 忽略
    }
  }

  /**
   * 注册 7 个旧验证器
   */
  private registerBuiltins(): void {
    // 1. output_exists
    this.registerBuiltinVerifier({
      name: 'output_exists',
      description: '验证 AnchorContext 已产出 output 实体',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) return { valid: false, reason: '锚点未产出任何 output 实体' };
        return { valid: true };
      },
    });

    // 2. output_non_empty
    this.registerBuiltinVerifier({
      name: 'output_non_empty',
      description: '验证 output 实体内容非空',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) return { valid: false, reason: '无 output 实体' };
        const content = typeof output.content === 'string'
          ? output.content
          : JSON.stringify(output.content);
        if (!content || content.trim().length === 0) {
          return { valid: false, reason: 'output 内容为空' };
        }
        return { valid: true };
      },
    });

    // 3. output_type_match
    this.registerBuiltinVerifier({
      name: 'output_type_match',
      description: '验证产物类型与 transition.outputEntity.type 匹配',
      verify: (ctx: AnchorContext): VerifierResult => {
        const expectedType = ctx.transition?.outputEntity.type;
        if (!expectedType) return { valid: true };
        const intermediates = ctx.getIntermediateEntities();
        const matched = intermediates.find((e) => e.type === expectedType);
        if (matched) return { valid: true };
        const preOutput = ctx.getPreStanceOutput?.() ?? ctx.getOutput();
        if (!preOutput) return { valid: false, reason: '无 output 实体' };
        if (preOutput.type === 'draft_output' || preOutput.type === 'final_output') {
          return { valid: true };
        }
        if (preOutput.type === expectedType) return { valid: true };
        return {
          valid: false,
          reason: `产物类型不匹配: 期望 ${expectedType}, 实际 ${preOutput.type}`,
        };
      },
    });

    // 4. file_exists
    this.registerBuiltinVerifier({
      name: 'file_exists',
      description: '验证 output 中提到的文件路径在工作目录中实际存在',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) return { valid: false, reason: '无 output 实体' };
        const workspaceDir = this.ctx?.config?.workspaceDir as string | undefined;
        if (!workspaceDir) return { valid: true };
        const text = [
          output.summary || '',
          typeof output.content === 'string' ? output.content : '',
        ].join(' ');
        const filePattern = /[\w/.\-]+\.(jpg|jpeg|png|gif|txt|json|md|csv|py|js|ts)/gi;
        const matches = text.match(filePattern);
        if (matches && matches.length > 0) {
          for (const filePath of matches) {
            const absPath = filePath.startsWith('/') ? filePath : join(workspaceDir, filePath);
            if (!existsSync(absPath)) {
              return { valid: false, reason: `文件不存在: ${filePath}` };
            }
          }
        }
        return { valid: true };
      },
    });

    // 5. file_is_valid
    this.registerBuiltinVerifier({
      name: 'file_is_valid',
      description: '验证图片文件有效（非空、非 HTML 错误页）',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) return { valid: false, reason: '无 output 实体' };
        const workspaceDir = this.ctx?.config?.workspaceDir as string | undefined;
        if (!workspaceDir) return { valid: true };

        const text = [
          output.summary || '',
          typeof output.content === 'string' ? output.content : '',
        ].join(' ');

        const imagePattern = /([\w/.\-]+)\.(jpg|jpeg|png|gif)/gi;
        const matches = text.match(imagePattern);
        if (matches && matches.length > 0) {
          for (const filePath of matches) {
            const absPath = filePath.startsWith('/') ? filePath : join(workspaceDir, filePath);
            if (!existsSync(absPath)) continue;
            const reason = this.validateImageFile(absPath);
            if (reason) {
              return { valid: false, reason: `文件 ${filePath} ${reason}` };
            }
          }
        }

        const workspaceImages = this.scanWorkspaceImages(workspaceDir);
        const invalidFiles: string[] = [];
        const validFiles: string[] = [];
        for (const imgPath of workspaceImages) {
          const reason = this.validateImageFile(imgPath);
          if (reason) invalidFiles.push(imgPath);
          else validFiles.push(imgPath);
        }
        for (const invalidPath of invalidFiles) {
          try { this.quarantineFile(invalidPath, workspaceDir); } catch { /* ignore */ }
        }
        if (validFiles.length > 0) return { valid: true };
        if (invalidFiles.length > 0) {
          return { valid: false, reason: `工作目录中无有效图片` };
        }
        const transitionDesc = (ctx.transition?.outputEntity.description || '').toLowerCase();
        if (/download|下载/.test(transitionDesc)) {
          return { valid: false, reason: '任务涉及下载操作，但工作目录中未找到任何图片文件' };
        }
        return { valid: true };
      },
    });

    // 6. output_quality（LLM 增强）
    this.registerBuiltinVerifier({
      name: 'output_quality',
      description: 'LLM 验证输出内容是否语义上满足任务目标',
      verify: async (ctx: AnchorContext): Promise<VerifierResult> => {
        const output = ctx.getOutput();
        if (!output) return { valid: false, reason: '无 output 实体' };
        const llm = this.ctx?.getModule<LlmModule>('llm');
        if (!llm) return { valid: true };

        const goalDesc = ctx.transition?.outputEntity.description || ctx.transition?.outputEntity.type || 'task output';
        const outputContent = typeof output.content === 'string'
          ? output.content
          : JSON.stringify(output.content);

        const prompt = `You are a quality verifier. Determine if the output satisfies the task goal.

Task goal: ${goalDesc}
Output content (first 500 chars): ${outputContent.slice(0, 500)}

Respond with ONLY a JSON object: {"valid": true} or {"valid": false, "reason": "brief explanation"}`;

        try {
          const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 128 });
          if (result && typeof result === 'object' && 'valid' in result) {
            const r = result as { valid: boolean; reason?: string };
            if (!r.valid) {
              return { valid: false, reason: `LLM 质量验证失败: ${r.reason || 'output does not satisfy task goal'}` };
            }
          }
        } catch {
          // 忽略
        }
        return { valid: true };
      },
    });

    // 7. state_match
    this.registerBuiltinVerifier({
      name: 'state_match',
      description: '验证当前实体仓库状态满足锚点的 requiredState',
      verify: (ctx: AnchorContext): VerifierResult => {
        const anchor = ctx.anchor;
        if (!anchor) return { valid: true };
        const required = getRequiredState(anchor);
        if (!required || required.length === 0) return { valid: true };
        const all = ctx.getInputEntities().concat(ctx.getIntermediateEntities());
        for (const req of required) {
          if (!req.mustExist) continue;
          const found = all.find((e) => e.type === req.type);
          if (!found) {
            return { valid: false, reason: `缺少必填实体类型: ${req.type}（${req.description}）` };
          }
        }
        return { valid: true };
      },
    });
  }
}

export default ExecutionReviewerModule;
