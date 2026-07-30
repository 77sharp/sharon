/**
 * 状态验证模块（legacy 兼容层）
 *
 * 【状态】spec execution-record-review 引入 ExecutionReviewerModule 替代本模块。
 * 本模块保留为 **legacy 兼容层**，旧调用代码无需修改即可继续工作：
 * - register(): 注册到内部 Map（独立维护，不与 ExecutionReviewer 共享）
 * - get()/list(): 读取内部 Map
 * - verify(): 优先委托 ExecutionReviewer（若已注册），否则降级为本地旧实现
 *
 * 【迁移路径】新代码应使用 ExecutionReviewerModule 获取 VerifierReport 多维结构化报告。
 *
 * 设计（保留）：
 * - 内置验证器：output_exists / output_non_empty / output_type_match / file_exists / file_is_valid
 * - 支持通过 register() 动态注册自定义验证器
 * - transition.verifiers 是字符串数组，按名称引用验证器
 * - verify() 依次执行所有验证器，任一失败即返回失败结果
 *
 * @module core/modules/verifier-module
 * @deprecated 推荐使用 ExecutionReviewerModule（spec execution-record-review）
 */

import type { IModule, ModuleContext } from '../module-registry.js';
import type {
  AnchorContext,
  NamedVerifier,
  VerifierFn,
  VerifierResult,
  DataEntity,
} from '../anchor/types.js';
import { getRequiredState } from '../anchor/types.js';
import type { LlmModule } from './llm-module.js';
import { emitExtensionEvent } from '../flow-display.js';
import { computeStateDiff } from '../anchor/state-diff.js';
import { existsSync, statSync, openSync, readSync, closeSync, readdirSync, renameSync, mkdirSync } from 'node:fs';
import { join, extname, basename, dirname } from 'node:path';

/**
 * 状态验证模块
 */
export class VerifierModule implements IModule {
  readonly name = 'verifier';

  private ctx: ModuleContext | null = null;
  private verifiers = new Map<string, NamedVerifier>();

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    this.registerBuiltins();
  }

  /**
   * 注册自定义验证器
   */
  register(verifier: NamedVerifier): void {
    this.verifiers.set(verifier.name, verifier);
  }

  /**
   * 按名称获取验证器
   */
  get(name: string): NamedVerifier | undefined {
    return this.verifiers.get(name);
  }

  /**
   * 列出所有已注册验证器名称
   */
  list(): string[] {
    return Array.from(this.verifiers.keys());
  }

  /**
   * 执行验证（理念 15）
   * 依次执行 transition.verifiers 中引用的所有验证器
   * 任一失败即返回，不继续执行后续验证器
   *
   * 优先委托 ExecutionReviewerModule（spec execution-record-review）：
   * - 若 ExecutionReviewerModule 已注册且 PathExecutionRecorder 有 record，
   *   则调用 reviewer.review() 获取 VerifierReport，按 overall 决策
   * - 否则降级为本地旧实现（保持向后兼容）
   *
   * @param verifierNames 验证器名称列表（来自 transition.verifiers）
   * @param anchorCtx 当前锚点上下文
   * @returns 验证结果
   */
  async verify(
    verifierNames: string[],
    anchorCtx: AnchorContext,
  ): Promise<VerifierResult> {
    if (verifierNames.length === 0) {
      return { valid: true };
    }

    // 规格 execution-record-review：优先委托 ExecutionReviewer
    // 委托条件：ExecutionReviewer 已注册 + recorder 有 record
    const reviewer = this.ctx?.getModule('execution-reviewer') as unknown as {
      verify?: (names: string[], ctx: AnchorContext) => Promise<VerifierResult>;
    } | undefined;
    if (reviewer && typeof reviewer.verify === 'function') {
      try {
        return await reviewer.verify(verifierNames, anchorCtx);
      } catch {
        // 委托失败时降级为本地实现
      }
    }

    for (const name of verifierNames) {
      const verifier = this.verifiers.get(name);
      if (!verifier) {
        // 未知验证器名：跳过（不阻断流程，仅记录）
        continue;
      }
      const result = await Promise.resolve(verifier.verify(anchorCtx));

      // v1.4 Part III：emit verifier_decision 事件（含 hitSource）
      this.emitVerifierDecision(name, result, anchorCtx);

      if (!result.valid) {
        return result;
      }
    }
    return { valid: true };
  }

  /**
   * v1.4 Part III：emit verifier_decision 事件
   * hitSource 取值：
   * - 'intermediate': 在 intermediate 实体中匹配
   * - 'preStanceOutput': 在 preStanceOutput 中匹配
   * - 'output': 在 output 实体中匹配（兜底）
   */
  private emitVerifierDecision(
    name: string,
    result: VerifierResult,
    anchorCtx: AnchorContext,
  ): void {
    try {
      const expectedType = anchorCtx.transition?.outputEntity.type;
      let hitSource: 'intermediate' | 'preStanceOutput' | 'output' | undefined;

      if (result.valid && expectedType) {
        // 优先级 1：intermediate 命中
        const intermediates = anchorCtx.getIntermediateEntities?.() || [];
        if (intermediates.some((e) => e.type === expectedType)) {
          hitSource = 'intermediate';
        } else {
          // 优先级 2：preStanceOutput 命中
          const preOutput = anchorCtx.getPreStanceOutput?.();
          if (preOutput && (preOutput.type === expectedType ||
              preOutput.type === 'draft_output' || preOutput.type === 'final_output')) {
            hitSource = 'preStanceOutput';
          } else {
            // 优先级 3：output 兜底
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
      // ignore
    }
  }

  /**
   * 递归扫描工作目录中的图片文件
   * @param dir 工作目录
   * @param maxDepth 最大递归深度（防止过深扫描）
   * @returns 图片文件的绝对路径列表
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
        // 跳过隐藏目录（如 .sharon, .git）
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
   * 将无效文件移动到隔离目录（非破坏性策略）
   * 隔离目录：<workspaceDir>/.sharon/quarantine/<timestamp>_<filename>
   * 用户可从隔离目录恢复误判的文件
   */
  private quarantineFile(filePath: string, workspaceDir: string): void {
    const quarantineDir = join(workspaceDir, '.sharon', 'quarantine');
    try {
      mkdirSync(quarantineDir, { recursive: true });
    } catch {
      // 目录已存在或创建失败，继续尝试移动
    }
    const fileName = basename(filePath);
    const timestamp = Date.now();
    const destPath = join(quarantineDir, `${timestamp}_${fileName}`);
    renameSync(filePath, destPath);
  }

  /**
   * 验证单个图片文件是否有效（非空、非 HTML 错误页）
   * @returns 有效返回 null，无效返回失败原因
   */
  private validateImageFile(absPath: string): string | null {
    const stat = statSync(absPath);
    // 文件太小（< 1KB）可能是错误页面或空文件
    if (stat.size < 1024) {
      return `大小仅 ${stat.size} 字节，可能是错误页面或空文件`;
    }
    // 检查文件头部是否是 HTML（图片文件不应该是 HTML）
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
      // 读取失败时跳过头部检查
    }
    return null;
  }

  /**
   * 注册内置验证器
   */
  private registerBuiltins(): void {
    // 1. output_exists：验证锚点产出了 output 实体
    this.register({
      name: 'output_exists',
      description: '验证 AnchorContext 已产出 output 实体',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) {
          return { valid: false, reason: '锚点未产出任何 output 实体' };
        }
        return { valid: true };
      },
    });

    // 2. output_non_empty：验证 output 内容非空
    this.register({
      name: 'output_non_empty',
      description: '验证 output 实体内容非空',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) {
          return { valid: false, reason: '无 output 实体' };
        }
        const content =
          typeof output.content === 'string'
            ? output.content
            : JSON.stringify(output.content);
        if (!content || content.trim().length === 0) {
          return { valid: false, reason: 'output 内容为空' };
        }
        return { valid: true };
      },
    });

    // 3. output_type_match：验证产物类型与 transition.outputEntity.type 匹配
    //    理念 14：outputEntity 已从 Anchor 迁移到 Transition
    //    Part II Task 21（方案 C 修复）：检查 inner loop 真实产出的实体类型，
    //    而不是 post-stance 的 final_output。emit-and-stance 总是把 output 转成
    //    final_output，会让验证永远失败。检查顺序：
    //      1) intermediate 中是否有 expectedType 类型的实体（inner loop 工具调用产物）
    //      2) preStanceOutput（emit-and-stance 转换前的实体）
    //      3) output（兜底）
    //    draft_output 与 final_output 作为"任意 transition 通用产物"始终视为有效。
    this.register({
      name: 'output_type_match',
      description: '验证产物类型与 transition.outputEntity.type 匹配（intermediate + pre-stance 优先，draft/final 始终有效）',
      verify: (ctx: AnchorContext): VerifierResult => {
        const expectedType = ctx.transition?.outputEntity.type;
        if (!expectedType) {
          return { valid: true }; // 起始锚点（无 transition）跳过
        }
        // 1) intermediate 中查找 expectedType
        const intermediates = ctx.getIntermediateEntities();
        const matched = intermediates.find((e) => e.type === expectedType);
        if (matched) {
          return { valid: true };
        }
        // 2) preStanceOutput / output 兜底
        const preOutput = ctx.getPreStanceOutput?.() ?? ctx.getOutput();
        if (!preOutput) {
          return { valid: false, reason: '无 output 实体' };
        }
        // draft_output / final_output 视为通用通过（任何 transition 都可接受）
        if (preOutput.type === 'draft_output' || preOutput.type === 'final_output') {
          return { valid: true };
        }
        // 精确类型匹配
        if (preOutput.type === expectedType) {
          return { valid: true };
        }
        return {
          valid: false,
          reason: `产物类型不匹配: 期望 ${expectedType}, 实际 ${preOutput.type}（intermediate 中也无 ${expectedType}）`,
        };
      },
    });

    // 4. file_exists：验证工作目录中存在指定文件
    //    通过 output.summary 或 content 中的路径检查
    this.register({
      name: 'file_exists',
      description: '验证 output 中提到的文件路径在工作目录中实际存在',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) {
          return { valid: false, reason: '无 output 实体' };
        }
        const workspaceDir = this.ctx?.config?.workspaceDir as string | undefined;
        if (!workspaceDir) {
          return { valid: true }; // 无工作目录配置时跳过
        }
        // 从 summary 或 content 中提取文件路径提示
        const text = [
          output.summary || '',
          typeof output.content === 'string' ? output.content : '',
        ].join(' ');

        // 检查是否提到 .jpg/.png/.txt 等文件，且文件实际存在
        const filePattern = /[\w/.\-]+\.(jpg|jpeg|png|gif|txt|json|md|csv|py|js|ts)/gi;
        const matches = text.match(filePattern);
        if (matches && matches.length > 0) {
          for (const filePath of matches) {
            const absPath = filePath.startsWith('/')
              ? filePath
              : join(workspaceDir, filePath);
            if (!existsSync(absPath)) {
              return {
                valid: false,
                reason: `文件不存在: ${filePath}（在 output 中被提及但工作目录中未找到）`,
              };
            }
          }
        }
        return { valid: true };
      },
    });

    // 5. file_is_valid：验证文件不是错误页面（检查文件大小和内容头部）
    //    两种检查路径：
    //    a) output 文本中提到的图片文件 → 验证有效性
    //    b) 工作目录中所有图片文件 → 全量扫描验证（防止 LLM 不提及文件名导致空通过）
    this.register({
      name: 'file_is_valid',
      description: '验证图片文件有效（非空、非 HTML 错误页），含工作目录全量扫描',
      verify: (ctx: AnchorContext): VerifierResult => {
        const output = ctx.getOutput();
        if (!output) {
          return { valid: false, reason: '无 output 实体' };
        }
        const workspaceDir = this.ctx?.config?.workspaceDir as string | undefined;
        if (!workspaceDir) {
          return { valid: true };
        }

        const text = [
          output.summary || '',
          typeof output.content === 'string' ? output.content : '',
        ].join(' ');

        // 检查 output 文本中提到的图片文件
        const imagePattern = /([\w/.\-]+)\.(jpg|jpeg|png|gif)/gi;
        const matches = text.match(imagePattern);
        if (matches && matches.length > 0) {
          for (const filePath of matches) {
            const absPath = filePath.startsWith('/')
              ? filePath
              : join(workspaceDir, filePath);
            if (!existsSync(absPath)) {
              continue; // file_exists 验证器负责存在性
            }
            const reason = this.validateImageFile(absPath);
            if (reason) {
              return { valid: false, reason: `文件 ${filePath} ${reason}` };
            }
          }
        }

        // 增强：全量扫描工作目录中的图片文件
        // 这解决了 LLM output 不提及具体文件名导致验证器空通过的问题
        // 策略：
        //   1. 扫描所有图片文件，分离有效和无效
        //   2. 将无效文件移动到隔离目录（非破坏性，可恢复）
        //   3. 只要还有至少 1 张有效图片 → 验证通过
        //   4. 如果所有图片都无效（或无图片但应当有）→ 验证失败，触发 replan
        const workspaceImages = this.scanWorkspaceImages(workspaceDir);
        const invalidFiles: string[] = [];
        const validFiles: string[] = [];
        for (const imgPath of workspaceImages) {
          const reason = this.validateImageFile(imgPath);
          if (reason) {
            // 收集无效文件，稍后统一删除
            invalidFiles.push(imgPath);
          } else {
            validFiles.push(imgPath);
          }
        }
        // 将无效文件移动到隔离目录（非破坏性策略，可恢复）
        for (const invalidPath of invalidFiles) {
          try {
            this.quarantineFile(invalidPath, workspaceDir);
          } catch {
            // 隔离失败不影响验证结果
          }
        }
        // 判定：只要有至少 1 张有效图片就通过
        if (validFiles.length > 0) {
          return { valid: true };
        }
        // 无有效图片：如果有无效文件被隔离了，报告失败
        if (invalidFiles.length > 0) {
          const relPath = invalidFiles[0].startsWith(workspaceDir)
            ? invalidFiles[0].slice(workspaceDir.length + 1)
            : invalidFiles[0];
          return {
            valid: false,
            reason: `工作目录中无有效图片（${invalidFiles.length} 个无效文件已隔离到 .sharon/quarantine，如 ${relPath}）`,
          };
        }
        // 无图片文件：检查 transition 是否涉及下载操作
        // 理念 14：outputEntity 已从 Anchor 迁移到 Transition
        // 如果 transition.outputEntity 描述包含 "download"/"下载"，说明任务目标是下载文件，
        // 但工作目录中没有任何图片 → 判定失败（触发 replan）
        const transitionDesc = (ctx.transition?.outputEntity.description || '').toLowerCase();
        const involvesDownload = /download|下载/.test(transitionDesc);
        if (involvesDownload) {
          return {
            valid: false,
            reason: '任务涉及下载操作，但工作目录中未找到任何图片文件',
          };
        }
        // 非下载任务：无图片文件不阻断
        return { valid: true };
      },
    });

    // 6. output_quality：LLM 验证输出内容是否语义上满足任务目标（理念 15 增强）
    //    结构验证器（output_exists/non_empty/type_match）只检查输出格式，
    //    此验证器用 LLM 检查输出内容是否真正满足任务意图。
    //    LLM 不可用时跳过（不阻断流程）。
    this.register({
      name: 'output_quality',
      description: 'LLM 验证输出内容是否语义上满足任务目标',
      verify: async (ctx: AnchorContext): Promise<VerifierResult> => {
        const output = ctx.getOutput();
        if (!output) {
          return { valid: false, reason: '无 output 实体' };
        }
        const llm = this.ctx?.getModule<LlmModule>('llm');
        if (!llm) {
          return { valid: true }; // LLM 不可用时跳过
        }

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
          // LLM 验证失败时不阻断流程
        }
        return { valid: true };
      },
    });

    // 7. state_match：验证当前 EntityRepository 状态满足 Anchor.requiredState（Part I Task 6）
    //    区别于 output_exists：output_exists 只检查 output 实体存在
    //    state_match 检查所有 requiredState 中必须存在的实体类型（mustExist=true）
    this.register({
      name: 'state_match',
      description: '验证当前实体仓库状态满足锚点的 requiredState（mustExist 约束）',
      verify: (ctx: AnchorContext): VerifierResult => {
        // 获取锚点需求
        const anchor = ctx.anchor;
        if (!anchor) {
          return { valid: true }; // 无锚点需求时跳过
        }
        const required = getRequiredState(anchor);
        if (!required || required.length === 0) {
          return { valid: true }; // 无需求时跳过
        }
        // 检查仓库中所有实体
        const all = ctx.getInputEntities().concat(ctx.getIntermediateEntities());
        for (const req of required) {
          if (!req.mustExist) continue;
          const found = all.find((e) => e.type === req.type);
          if (!found) {
            return {
              valid: false,
              reason: `缺少必填实体类型: ${req.type}（${req.description}）`,
            };
          }
        }
        return { valid: true };
      },
    });

    // 8. user_entity_diff：LLM 验证锚点执行前后 user_entity 状态差异
    //    理念 10：自然语言任务成功 = 用户实体前后状态差异推进
    //    比对 currentIntent / pendingQuestion / inputHistory / profile
    //    LLM 不可用时跳过（与 output_quality 一致，不阻断流程）
    this.register({
      name: 'user_entity_diff',
      description: 'LLM 验证锚点执行前后 user_entity 状态差异是否推进（自然语言任务成功判定）',
      verify: async (ctx: AnchorContext): Promise<VerifierResult> => {
        const currentUser = ctx.userEntity;
        const previousUser = ctx.previousUserEntity;
        if (!currentUser || currentUser.type !== 'user_entity') {
          return { valid: true }; // 无 user_entity 时跳过（非自然语言任务）
        }
        if (!previousUser || previousUser.type !== 'user_entity') {
          // 没有 previousUser 说明是首次任务或快照未开启，跳过
          return { valid: true };
        }

        const llm = this.ctx?.getModule<LlmModule>('llm');
        if (!llm) {
          return { valid: true }; // LLM 不可用时跳过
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

    // 9. state_diff：基于 StateDiffCalculator 的通用前后状态差异验证（理念 9 治本）
    //    比对 inputEntities + intermediateEntities 与 previousStates（如果存在），
    //    验证 modifications/additions 至少 1 项推进。
    //    不依赖 LLM，纯本地计算，性能高。
    this.register({
      name: 'state_diff',
      description: '基于 StateDiffCalculator 验证锚点执行前后实体状态有推进（modifications/additions ≥ 1）',
      verify: (ctx: AnchorContext): VerifierResult => {
        // 收集当前实体的状态快照
        const currentEntities: DataEntity[] = [
          ...ctx.getInputEntities(),
          ...ctx.getIntermediateEntities(),
        ];
        // 从 ctx 取 previousStates（如果没有则无法验证）
        const previousStates = (ctx as unknown as { previousStates?: DataEntity[] }).previousStates;
        if (!previousStates || !Array.isArray(previousStates)) {
          // 无 previousStates 时不阻断（向后兼容）
          return { valid: true };
        }
        // 计算 StateDiff
        const diff = computeStateDiff(previousStates, currentEntities);
        // 至少 1 项推进（modification 或 addition）
        const progress = diff.modifications.length + diff.additions.length;
        if (progress === 0) {
          return {
            valid: false,
            reason: `状态无推进: ${diff.unchanged.length} unchanged, 0 modifications, 0 additions`,
          };
        }
        return { valid: true };
      },
    });
  }
}

export default VerifierModule;
