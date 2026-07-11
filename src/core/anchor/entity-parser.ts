/**
 * 锚点有限状态机：实体解析器
 * 将用户输入解析为数据实体，并生成系统立场实体
 *
 * 提取能力：
 * - 文件路径（带扩展名）
 * - URL
 * - 代码块
 * - 邮箱地址
 * - 目标实体推断（大纲/总结/翻译/转换等）
 * - user_profile 维护（名字、偏好等）
 */

import { randomUUID } from 'node:crypto';
import type { DataEntity, DataEntityType, EntityRepository } from './types.js';
import { AnchorAnalyzer } from './anchor-analyzer.js';
import type { GoalPredictionLLM } from './anchor-analyzer.js';

/** 实体解析器选项 */
export interface EntityParserOptions {
  /** 系统立场内容，默认 { tone: 'friendly' } */
  systemStance?: unknown;
  /** 可选的 LLM，用于规则提取不足时补充识别复杂实体 */
  llm?: EntityExtractionLLM;
}

/** 轻量实体提取 LLM 接口 */
export interface EntityExtractionLLM {
  /**
   * 让 LLM 从输入中补充提取数据实体
   * @param input - 用户输入文本
   * @returns 候选实体列表（每项包含 type、content 与可选 summary）
   */
  extractEntities(input: string): Promise<Array<{
    type: DataEntityType;
    content: unknown;
    summary?: string;
  }>>;
  /**
   * 可选：LLM 推断任务目标实体类型（理念 7 增强）
   * 当 AnchorAnalyzer 关键词匹配失败时调用
   */
  predictGoalEntity?(input: string): Promise<{ type: string; summary: string } | null>;
}

/** 解析结果 */
export interface ParseUserInputResult {
  /** 用户输入实体 */
  userInput: DataEntity;
  /** 系统立场实体 */
  systemStance: DataEntity;
  /** 推断出的目标实体（如有） */
  inferredGoal?: DataEntity;
  /** 上一轮 final_output（理念 1：结果锚点显式注入下次 start） */
  previousFinalOutput?: DataEntity;
  /** 目标锚点预测的实体列表（来自 AnchorAnalyzer.predictGoalState） */
  predictedGoalEntities: DataEntity[];
}

/** 常见文件扩展名 */
const FILE_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'doc', 'docx', 'pdf', 'json', 'yaml', 'yml',
  'xml', 'html', 'htm', 'css', 'js', 'ts', 'tsx', 'jsx', 'py', 'java',
  'c', 'cpp', 'h', 'go', 'rs', 'rb', 'php', 'sh', 'sql', 'csv',
]);

/** 判断字符串是否为合法文件扩展名 */
function isValidExtension(ext: string): boolean {
  return FILE_EXTENSIONS.has(ext.toLowerCase());
}

export class EntityParser {
  private defaultStance: unknown;
  private llm?: EntityExtractionLLM;
  private anchorAnalyzer: AnchorAnalyzer;

  constructor(options?: EntityParserOptions) {
    this.defaultStance = options?.systemStance ?? { tone: 'friendly' };
    this.llm = options?.llm;
    // 将 EntityExtractionLLM.predictGoalEntity 适配为 GoalPredictionLLM
    const goalLLM: GoalPredictionLLM | undefined =
      options?.llm?.predictGoalEntity
        ? { predictGoalEntity: options.llm.predictGoalEntity!.bind(options.llm) }
        : undefined;
    this.anchorAnalyzer = new AnchorAnalyzer(goalLLM);
  }

  /**
   * 解析用户输入为数据实体
   * @param input - 用户输入文本
   * @param sessionId - 当前会话 ID
   * @param repository - 实体仓库，用于持久化生成的实体
   * @param previousFinalOutput - 上一轮 final_output（理念 1：结果锚点显式注入下次 start）
   * @returns 用户输入实体、系统立场实体和可选的推断目标实体
   */
  async parseUserInput(
    input: string,
    sessionId: string,
    repository: EntityRepository,
    previousFinalOutput?: DataEntity,
  ): Promise<ParseUserInputResult> {
    const userInput: DataEntity = {
      id: `user_input_${randomUUID().slice(0, 8)}`,
      type: 'user_input',
      content: input,
      provenance: { anchorId: 'entity-parser', llm: false },
      verified: true,
      dependencies: previousFinalOutput ? [previousFinalOutput.id] : [],
      createdAt: Date.now(),
      summary: `User input: ${input.slice(0, 100)}`,
    };

    repository.add(userInput);

    // 复用仓库中已有的 system_stance，避免多轮对话时累积（理念 10：实体复用）
    const existingStance = repository.findByType('system_stance').pop();
    const systemStance: DataEntity = existingStance ?? {
      id: `system_stance_${randomUUID().slice(0, 8)}`,
      type: 'system_stance',
      content: this.defaultStance,
      provenance: { anchorId: 'entity-parser', llm: false },
      verified: true,
      dependencies: [],
      createdAt: Date.now(),
      summary: `System stance for session ${sessionId}`,
    };

    if (!existingStance) {
      repository.add(systemStance);
    }

    // 提取真实数据实体
    for (const entity of this.extractFilePaths(input)) {
      entity.dependencies.push(userInput.id);
      repository.add(entity);
    }

    for (const entity of this.extractUrls(input)) {
      entity.dependencies.push(userInput.id);
      repository.add(entity);
    }

    for (const entity of this.extractCodeBlocks(input)) {
      entity.dependencies.push(userInput.id);
      repository.add(entity);
    }

    for (const entity of this.extractEmails(input)) {
      entity.dependencies.push(userInput.id);
      repository.add(entity);
    }

    // 维护 user_profile
    const userProfile = this.maintainUserProfile(input, sessionId, repository);
    if (userProfile) {
      repository.add(userProfile);
    }

    // 推断目标实体
    const inferredGoal = this.inferGoalEntity(input, sessionId);
    if (inferredGoal) {
      inferredGoal.dependencies.push(userInput.id);
      repository.add(inferredGoal);
    }

    // 用 LLM 补充提取规则未覆盖的复杂实体
    if (this.llm) {
      try {
        const existingSignatures = new Set(this.collectSignatures(repository));
        const llmEntities = await this.extractWithLLM(input, userInput.id, existingSignatures);
        for (const entity of llmEntities) {
          repository.add(entity);
        }
      } catch {
        // LLM 提取失败不应阻塞主流程
      }
    }

    // 预测目标锚点实体（理念 9：锚点有限状态机目标锚点预测）
    // Part I Task 2：使用 predictGoalState 替代 predictGoalAnchor（状态 vs 需求语义化）
    const predictedGoalEntities = await this.anchorAnalyzer.predictGoalState(input, repository.getAll());

    return { userInput, systemStance, inferredGoal, previousFinalOutput, predictedGoalEntities };
  }

  /**
   * 从输入中提取文件路径实体
   */
  private extractFilePaths(input: string): DataEntity[] {
    const results: DataEntity[] = [];
    // 匹配 Unix/Windows 风格路径，要求有扩展名
    const pattern = /(?:[~.]\/|[a-zA-Z]:\\|\/|[a-zA-Z0-9_./\\-]+)+\.([a-zA-Z0-9]+)/g;

    let match: RegExpExecArray | null;
    const seen = new Set<string>();

    while ((match = pattern.exec(input)) !== null) {
      const path = match[0];
      const ext = match[1];
      if (!isValidExtension(ext) || seen.has(path)) continue;
      seen.add(path);

      results.push({
        id: `file_${randomUUID().slice(0, 8)}`,
        type: 'file',
        content: path,
        provenance: { anchorId: 'entity-parser', llm: false },
        verified: false,
        dependencies: [],
        createdAt: Date.now(),
        summary: `File: ${path}`,
      });
    }

    return results;
  }

  /**
   * 从输入中提取 URL 实体
   */
  private extractUrls(input: string): DataEntity[] {
    const results: DataEntity[] = [];
    const pattern = /https?:\/\/[^\s<>"'{}|[\]]+/g;

    let match: RegExpExecArray | null;
    const seen = new Set<string>();

    while ((match = pattern.exec(input)) !== null) {
      const url = match[0];
      if (seen.has(url)) continue;
      seen.add(url);

      results.push({
        id: `document_${randomUUID().slice(0, 8)}`,
        type: 'document',
        content: url,
        provenance: { anchorId: 'entity-parser', llm: false },
        verified: false,
        dependencies: [],
        createdAt: Date.now(),
        summary: `URL: ${url}`,
      });
    }

    return results;
  }

  /**
   * 从输入中提取 fenced 代码块实体
   */
  private extractCodeBlocks(input: string): DataEntity[] {
    const results: DataEntity[] = [];
    const pattern = /```(\w*)\n([\s\S]*?)```/g;

    let match: RegExpExecArray | null;
    while ((match = pattern.exec(input)) !== null) {
      const language = match[1] || 'text';
      const code = match[2].trim();

      results.push({
        id: `document_${randomUUID().slice(0, 8)}`,
        type: 'document',
        content: { language, code },
        provenance: { anchorId: 'entity-parser', llm: false },
        verified: false,
        dependencies: [],
        createdAt: Date.now(),
        summary: `Code block (${language})`,
      });
    }

    return results;
  }

  /**
   * 从输入中提取邮箱地址实体
   */
  private extractEmails(input: string): DataEntity[] {
    const results: DataEntity[] = [];
    const pattern = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

    let match: RegExpExecArray | null;
    const seen = new Set<string>();

    while ((match = pattern.exec(input)) !== null) {
      const email = match[0];
      if (seen.has(email)) continue;
      seen.add(email);

      results.push({
        id: `user_profile_${randomUUID().slice(0, 8)}`,
        type: 'user_profile',
        content: { email },
        provenance: { anchorId: 'entity-parser', llm: false },
        verified: false,
        dependencies: [],
        createdAt: Date.now(),
        summary: `Email: ${email}`,
      });
    }

    return results;
  }

  /**
   * 维护 user_profile 实体
   * 如果仓库中已存在则更新，否则创建
   */
  private maintainUserProfile(
    input: string,
    sessionId: string,
    repository: EntityRepository,
  ): DataEntity | undefined {
    const nameMatch = input.match(/(?:我叫|我是|我的名字是)\s*([^，。,.\s]{1,20})/);
    const name = nameMatch ? nameMatch[1].trim() : undefined;

    if (!name) return undefined;

    const existing = repository.findByType('user_profile')[0];
    if (existing) {
      const updatedContent =
        typeof existing.content === 'object' && existing.content !== null
          ? { ...(existing.content as Record<string, unknown>), name }
          : { name };

      const updated: DataEntity = {
        ...existing,
        content: updatedContent,
        summary: `User profile: ${name}`,
      };
      return updated;
    }

    return {
      id: `user_profile_${randomUUID().slice(0, 8)}`,
      type: 'user_profile',
      content: { name },
      provenance: { anchorId: 'entity-parser', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: `User profile for session ${sessionId}`,
    };
  }

  /**
   * 根据关键词推断目标实体类型
   */
  private inferGoalEntity(input: string, _sessionId: string): DataEntity | undefined {
    const lowered = input.toLowerCase();

    const goalMap: Array<{ keywords: string[]; type: DataEntityType; subtype?: string; summary: string }> = [
      { keywords: ['大纲', 'outline'], type: 'document', subtype: 'outline', summary: 'Goal: outline document' },
      { keywords: ['总结', 'summary', 'summarize', '归纳'], type: 'document', subtype: 'summary', summary: 'Goal: summary document' },
      { keywords: ['翻译', 'translate', 'translation', '译文'], type: 'document', subtype: 'translation', summary: 'Goal: translation document' },
      { keywords: ['转换', 'convert', '转成', '转化为'], type: 'document', subtype: 'converted', summary: 'Goal: converted document' },
      { keywords: ['邮件', 'email', 'e-mail'], type: 'document', subtype: 'email', summary: 'Goal: email document' },
      { keywords: ['代码', 'code', '程序'], type: 'document', subtype: 'code', summary: 'Goal: code document' },
    ];

    for (const goal of goalMap) {
      if (goal.keywords.some((kw) => lowered.includes(kw.toLowerCase()))) {
        return {
          id: `goal_${randomUUID().slice(0, 8)}`,
          type: goal.type,
          content: {
            subtype: goal.subtype,
            description: goal.summary,
          },
          provenance: { anchorId: 'entity-parser', llm: false },
          verified: false,
          dependencies: [],
          createdAt: Date.now(),
          summary: goal.summary,
        };
      }
    }

    return undefined;
  }

  /**
   * 收集仓库中已有实体的去重签名
   */
  private collectSignatures(repository: EntityRepository): string[] {
    return repository.getAll().map((entity) => {
      const contentStr = typeof entity.content === 'string'
        ? entity.content
        : JSON.stringify(entity.content);
      return `${entity.type}:${contentStr}`;
    });
  }

  /**
   * 调用 LLM 补充提取数据实体
   */
  private async extractWithLLM(
    input: string,
    userInputId: string,
    existingSignatures: Set<string>,
  ): Promise<DataEntity[]> {
    if (!this.llm) return [];

    const candidates = await this.llm.extractEntities(input);
    if (!Array.isArray(candidates)) return [];

    const results: DataEntity[] = [];
    const seen = new Set(existingSignatures);

    for (const candidate of candidates) {
      if (!candidate || !candidate.type || candidate.content === undefined) continue;

      const contentStr = typeof candidate.content === 'string'
        ? candidate.content
        : JSON.stringify(candidate.content);
      const signature = `${candidate.type}:${contentStr}`;
      if (seen.has(signature)) continue;
      seen.add(signature);

      results.push({
        id: `entity_${randomUUID().slice(0, 8)}`,
        type: candidate.type,
        content: candidate.content,
        provenance: { anchorId: 'entity-parser', llm: true },
        verified: false,
        dependencies: [userInputId],
        createdAt: Date.now(),
        summary: candidate.summary || `LLM extracted ${candidate.type}`,
      });
    }

    return results;
  }
}
