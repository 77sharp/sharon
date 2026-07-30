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
function aggregateOverall(
  checks: DimensionalCheck[],
  llmSuggestedAction?: SuggestedAction,
): {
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

  // LLM 主导下，LLM 给出的 suggestedAction 优先（spec eliminate-string-hardcoding Task 3）
  if (llmSuggestedAction) {
    suggestedAction = llmSuggestedAction;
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
   * 综合审查（spec eliminate-string-hardcoding Task 3：LLM 主导）
   *
   * 让主 LLM 一次性读取 PathExecutionRecord + AnchorStateRequirement，
   * 推理出 4 维判定（execution_quality / llm_reliability / tool_success / entity_completeness）
   * + overall + suggestedAction + confidence + evidence。
   *
   * 优势（vs 原硬编码 4 维）：
   * - 解决"答非所问"漏判（用户问日期，模型答"图书馆里很安静"）
   * - 解决硬编码阈值（0/0.3/0.5/0.8）无法调优
   * - 解决英文正则不适用中文模型
   *
   * 回退：LLM 调用失败 / JSON 解析失败时 → 默认 pass + warn（不误拦）
   */
  async review(
    record: PathExecutionRecord,
    requirement: AnchorStateRequirement,
    options?: {
      /** 强制启用 LLM 主导审查（默认 true，可通过 .sharon/config.json review.useLLMReview=false 关闭） */
      enableSemantic?: boolean;
      /** 旧验证器白名单（不传则全部跑） */
      legacyVerifierNames?: string[];
    },
  ): Promise<VerifierReport> {
    const checks: DimensionalCheck[] = [];
    let llmSuggestedAction: SuggestedAction | undefined;

    // 从 config 决定是否启用 LLM 主导（spec eliminate-string-hardcoding Task 1+3 集成）
    const useLLM = options?.enableSemantic !== false;

    if (useLLM) {
      // 单一 LLM 调用推理全部 4 维
      const llmResult = await this.llmDrivenReview(record, requirement);
      checks.push(...llmResult.checks);
      llmSuggestedAction = llmResult.suggestedAction;
    } else {
      // 极简降级：仅给 1 个 skip 维度
      checks.push(skipCheck('semantic_match', 'config 禁用 LLM 主导审查'));
    }

    const { overall, confidence, suggestedAction } = aggregateOverall(checks, llmSuggestedAction);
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
   * LLM 主导审查（替代原 4 个硬编码维度方法）
   *
   * 单次 LLM 调用，构造 prompt 包含：用户原始问题 + 完整 record + 锚点需求
   * LLM 输出 4 维 JSON
   */
  private async llmDrivenReview(
    record: PathExecutionRecord,
    requirement: AnchorStateRequirement,
  ): Promise<{ checks: DimensionalCheck[]; suggestedAction?: SuggestedAction }> {
    const llm = this.ctx?.getModule<LlmModule>('llm');
    if (!llm) {
      // LLM 不可用：fallback 全 pass（不误拦）
      return { checks: this.fallbackChecks('LLM 不可用，跳过 LLM 主导审查') };
    }

    // 提取用户原始问题
    const lastExchange = record.llmExchanges[record.llmExchanges.length - 1];
    const userInput = this.extractUserInput(record);
    const finalOutput = lastExchange?.output.rawContent ?? '';

    // 构造 LLM prompt
    const goalDesc = requirement.requiredEntities
      .map((r) => `${r.type}: ${r.description}`)
      .join('; ') || 'task output';

    const prompt = `You are an execution reviewer for an AI agent system. Conduct a multi-dimensional review of the execution record and return a structured JSON verdict.

## 4 Dimensions
1. **execution_quality** (0-1 score): Overall quality of the execution. Check for excessive tokens, latency, retries.
2. **llm_reliability** (0-1 score): Was the LLM output reliable? Check for empty responses, refusals ("I can't help" / "How can I assist"), and **CRITICALLY: did the LLM actually answer the user's question?** (semantic_match: 答非所问 = fail)
3. **tool_success** (0-1 score): If tools were called, did they succeed? (skip if no tools)
4. **entity_completeness** (0-1 score): Were all required entities produced? Check requirement.requiredEntities vs record.entityChanges.

## Inputs

**User original question**: """${userInput.slice(0, 500)}"""

**Anchor requirement**: ${requirement.anchorName} (${requirement.anchorId})
**Required entities**: ${goalDesc}
**Quality hints** (non-binding, for context only): ${JSON.stringify(requirement.qualityConstraints || {})}

**Execution metrics**: ${JSON.stringify(record.metrics)}

**LLM exchanges** (last 3): ${JSON.stringify(record.llmExchanges.slice(-3).map(e => ({
  round: e.round,
  rawContent: e.output.rawContent?.slice(0, 300),
  refusalDetected: e.meta.refusalDetected,
  emptyResponse: e.meta.emptyResponse,
  toolCallsRequested: e.output.toolCallsRequested?.map(t => t.name),
})))}

**Tool executions**: ${JSON.stringify(record.toolExecutions.map(t => ({
  toolName: t.toolName,
  success: t.success,
  error: t.error?.slice(0, 100),
})))}

**Entity changes**: ${JSON.stringify(record.entityChanges.map(c => ({
  type: c.entityType,
  change: c.changeType,
  summary: c.summary?.slice(0, 100),
})))}

**Final output** (first 1500 chars): """${finalOutput.slice(0, 1500)}"""

## Output (JSON only, no markdown)
{
  "execution_quality": { "status": "pass" | "warn" | "fail", "score": 0-1, "evidence": "..." },
  "llm_reliability": { "status": "pass" | "warn" | "fail", "score": 0-1, "evidence": "..." },
  "tool_success": { "status": "pass" | "warn" | "fail" | "skip", "score": 0-1, "evidence": "..." },
  "entity_completeness": { "status": "pass" | "warn" | "fail", "score": 0-1, "evidence": "..." },
  "overall": "pass" | "warn" | "fail",
  "confidence": 0-1,
  "suggestedAction": "proceed" | "retry_last_step" | "replan" | "human_review"
}`;

    try {
      const rawResult = await llm.extract({ prompt, temperature: 0.1, maxTokens: 1024 });
      const result = rawResult as {
        execution_quality?: { status?: string; score?: number; evidence?: string };
        llm_reliability?: { status?: string; score?: number; evidence?: string };
        tool_success?: { status?: string; score?: number; evidence?: string };
        entity_completeness?: { status?: string; score?: number; evidence?: string };
        overall?: string;
        confidence?: number;
        suggestedAction?: string;
      } | null;

      if (!result || typeof result !== 'object') {
        return { checks: this.fallbackChecks('LLM 返回空') };
      }

      const dimMap: Record<string, { status?: string; score?: number; evidence?: string } | undefined> = {
        execution_quality: result.execution_quality,
        llm_reliability: result.llm_reliability,
        tool_success: result.tool_success,
        entity_completeness: result.entity_completeness,
      };

      const dimensions: ReviewDimension[] = ['execution_quality', 'llm_reliability', 'tool_success', 'entity_completeness'];
      const checks: DimensionalCheck[] = dimensions.map((dim) => {
        const d = dimMap[dim];
        if (!d) return skipCheck(dim, `${dim}: LLM 未返回`);
        const status = this.parseStatus(d.status);
        return {
          dimension: dim,
          status,
          score: typeof d.score === 'number' ? Math.max(0, Math.min(1, d.score)) : 0.5,
          evidence: d.evidence || `${dim} 由 LLM 审查完成`,
        };
      });

      // 解析 LLM 给出的 suggestedAction
      const suggestedAction = ((): SuggestedAction | undefined => {
        const s = result.suggestedAction;
        if (s === 'proceed' || s === 'retry_last_step' || s === 'replan' || s === 'human_review') return s;
        return undefined;
      })();

      return { checks, suggestedAction };
    } catch (e) {
      return { checks: this.fallbackChecks(`LLM 审查失败: ${(e as Error).message}`) };
    }
  }

  /** 从 record 中提取用户输入 */
  private extractUserInput(record: PathExecutionRecord): string {
    // 从 entityChanges 中找 user_input 类型
    for (const change of record.entityChanges) {
      if (change.entityType === 'user_input' && change.summary) {
        return change.summary;
      }
    }
    // 从 LLM exchanges 的 input 上下文消息
    const firstEx = record.llmExchanges[0];
    if (firstEx) {
      const userMsg = firstEx.input.contextMessages.find((m) => m.role === 'user');
      if (userMsg?.content) return userMsg.content;
    }
    return '';
  }

  /** 解析 status 字符串 */
  private parseStatus(s: string | undefined): DimensionStatus {
    if (s === 'pass' || s === 'warn' || s === 'fail' || s === 'skip') return s;
    return 'warn';
  }

  /** LLM 失败时的 fallback：全 pass 不误拦 */
  private fallbackChecks(reason: string): DimensionalCheck[] {
    return [
      { dimension: 'execution_quality', status: 'pass', score: 0.5, evidence: `fallback: ${reason}` },
      { dimension: 'llm_reliability', status: 'pass', score: 0.5, evidence: `fallback: ${reason}` },
      { dimension: 'tool_success', status: 'pass', score: 0.5, evidence: `fallback: ${reason}` },
      { dimension: 'entity_completeness', status: 'pass', score: 0.5, evidence: `fallback: ${reason}` },
    ];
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

    // 8. user_entity_diff：LLM 验证锚点执行前后 user_entity 状态差异
    //    理念 10：自然语言任务成功 = 用户实体前后状态差异推进
    //    与 VerifierModule.registerBuiltins 行为一致：必须保持双模块同步
    //    （spec execution-record-review：VerifierModule 委托给本模块执行验证器）
    this.registerBuiltinVerifier({
      name: 'user_entity_diff',
      description: 'LLM 验证锚点执行前后 user_entity 状态差异是否推进（自然语言任务成功判定）',
      verify: async (ctx: AnchorContext): Promise<VerifierResult> => {
        const currentUser = ctx.userEntity;
        const previousUser = ctx.previousUserEntity;
        if (!currentUser || currentUser.type !== 'user_entity') {
          return { valid: true };
        }
        if (!previousUser || previousUser.type !== 'user_entity') {
          return { valid: true };
        }

        const llm = this.ctx?.getModule<LlmModule>('llm');
        if (!llm) {
          return { valid: true };
        }

        const currentContent = typeof currentUser.content === 'object' && currentUser.content !== null
          ? JSON.stringify(currentUser.content)
          : String(currentUser.content);
        const previousContent = typeof previousUser.content === 'object' && previousUser.content !== null
          ? JSON.stringify(previousUser.content)
          : String(previousUser.content);

        const prompt = `You are a user-entity-state diff verifier. Determine whether the user's entity has been advanced by this anchor.

Previous user_entity content (before anchor):
${previousContent}

Current user_entity content (after anchor):
${currentContent}

Check the following dimensions:
1. currentIntent：是否被推进（从提问变为被满足/转化为结果）
2. pendingQuestion：是否被回答（从存在变为 undefined）
3. inputHistory：是否新增了本轮输入
4. profile：是否更新了用户身份信息（name/email/preferences）

Respond with ONLY a JSON object: {"valid": true} if at least one dimension is advanced, or {"valid": false, "reason": "brief explanation"} if the user entity is unchanged.`;

        try {
          const result = await llm.extract({ prompt, temperature: 0.1, maxTokens: 128 });
          if (result && typeof result === 'object' && 'valid' in result) {
            const r = result as { valid: boolean; reason?: string };
            if (!r.valid) {
              return { valid: false, reason: `用户实体前后状态未推进: ${r.reason || 'user_entity state unchanged'}` };
            }
          }
        } catch {
          // LLM 验证失败时不阻断流程
        }
        return { valid: true };
      },
    });
  }
}

export default ExecutionReviewerModule;
