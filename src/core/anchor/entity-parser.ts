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
 * - user_entity 持久化主体维护（理念 10）：
 *   - user_input 注入到 user_entity.content.lastInput / inputHistory
 *   - name/email 写入 user_entity.content.profile
 */

import { randomUUID } from 'node:crypto';
import type { DataEntity, DataEntityType, EntityRepository, UserEntityContent } from './types.js';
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
   * @param input - 用户输入
   * @param startEntities - 0a 起始锚点持有的实体（用于构造 0a 摘要传给 LLM）
   */
  predictGoalEntity?(
    input: string,
    startEntities?: DataEntity[],
  ): Promise<{ type: string; summary: string } | null>;
}

/** 解析结果 */
export interface ParseUserInputResult {
  /** 用户输入实体（消息，仅作为消息记录） */
  userInput: DataEntity;
  /** 用户实体（理念 10：独立持久化的用户主体，跨轮复用） */
  userEntity: DataEntity;
  /** 系统立场实体 */
  systemStance: DataEntity;
  /** 推断出的目标实体（如有） */
  inferredGoal?: DataEntity;
  /** 上一轮 final_output（理念 1：结果锚点显式注入下次 start） */
  previousFinalOutput?: DataEntity;
  /** 目标锚点预测的实体列表（来自 AnchorAnalyzer.predictGoalState） */
  predictedGoalEntities: DataEntity[];
}

/** 创建空的 user_entity content（首次创建时使用） */
function createEmptyUserEntityContent(): UserEntityContent {
  return {
    profile: {},
    lastInput: '',
    inputHistory: [],
    currentIntent: '',
  };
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

/** 系统立场的环境元信息（spec 理念 10：环境元信息 + 当前时间） */
export interface StanceEnvironment {
  /** 工作目录（spec 16：workspace 即封闭系统） */
  workspace: string;
  /** 操作系统 + 架构 */
  os: string;
  /** Node 版本 */
  nodeVersion: string;
}

/** 系统立场的标准 content schema（spec 理念 10） */
export interface SystemStanceContent {
  /** 用户传入的基线字段（如 tone, persona 等） */
  [key: string]: unknown;
  /** 当前时间（ISO 8601） */
  currentTime: string;
  /** 当前时间（人类可读：2026-07-22 00:30:00 星期二） */
  currentTimeHuman: string;
  /** 时区（如 Asia/Shanghai） */
  timezone: string;
  /** 环境元信息 */
  environment: StanceEnvironment;
  /** 时段（v1.4 spec time-aware-stance：late-night / early-morning / morning / noon / afternoon / evening） */
  timeOfDay: TimeOfDay;
  /** 由时段推断的推荐 tone 标签（仅当用户未显式设置 tone 时生效） */
  suggestedTone: string;
  /** 是否为自动推断的 tone（true：来自时段；false：来自用户 baseline） */
  toneAutoInferred: boolean;
}

/** 星期映射（中文） */
const WEEKDAYS_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/** 时段到 tone 标签的映射（v1.4 spec time-aware-stance） */
type TimeOfDay = 'late-night' | 'early-morning' | 'morning' | 'noon' | 'afternoon' | 'evening';

/**
 * 根据当前时间推断时段
 * - late-night: 22:00-05:00（深夜/凌晨，应更安静、温柔）
 * - early-morning: 05:00-08:00（清晨，应清新、问候）
 * - morning: 08:00-11:30
 * - noon: 11:30-14:00（午间，可以轻松）
 * - afternoon: 14:00-18:00
 * - evening: 18:00-22:00（傍晚，应温暖、总结感）
 */
function inferTimeOfDay(d: Date): TimeOfDay {
  const h = d.getHours();
  if (h >= 22 || h < 5) return 'late-night';
  if (h >= 5 && h < 8) return 'early-morning';
  if (h >= 8 && h < 11.5) return 'morning';
  if (h >= 11.5 && h < 14) return 'noon';
  if (h >= 14 && h < 18) return 'afternoon';
  return 'evening';
}

/** 时段对应的推荐 tone 提示（用于 LLM 上下文） */
const TIME_OF_DAY_TONE: Record<TimeOfDay, string> = {
  'late-night': 'gentle-and-quiet',     // 22:00-05:00
  'early-morning': 'fresh-and-caring',  // 05:00-08:00
  'morning': 'energetic-and-crisp',     // 08:00-11:30
  'noon': 'relaxed-and-light',          // 11:30-14:00
  'afternoon': 'focused-and-clear',     // 14:00-18:00
  'evening': 'warm-and-reflective',     // 18:00-22:00
};

/** 格式化为人类可读时间（spec 理念 10：系统主体应知道当前时间） */
function formatHumanTime(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${day} ${h}:${mi}:${s} ${WEEKDAYS_CN[d.getDay()]}`;
}

/** 收集环境元信息 */
function collectEnvironment(): StanceEnvironment {
  return {
    workspace: process.cwd(),
    os: `${process.platform} ${process.arch}`,
    nodeVersion: process.version,
  };
}

/**
 * 把基线 stance 对象与当前时间/环境元信息合并
 * （spec 理念 10 + v1.4 spec time-aware-stance）
 *
 * 时间驱动的 tone 推断：
 * - 用户显式设置 tone（如 { tone: 'professional' }）→ 尊重用户选择
 * - 用户未设置 tone → 根据 timeOfDay 推断 suggestedTone
 *
 * 目的：避免 LLM 在深夜也以"欢快"语气回复，让对话更贴合场景。
 */
function buildStanceContent(baseline: unknown, now: Date = new Date()): SystemStanceContent {
  const base = (typeof baseline === 'object' && baseline !== null)
    ? (baseline as Record<string, unknown>)
    : {};
  const timeOfDay = inferTimeOfDay(now);
  const userTone = typeof base.tone === 'string' ? base.tone : undefined;
  const toneAutoInferred = !userTone;
  return {
    ...base,
    currentTime: now.toISOString(),
    currentTimeHuman: formatHumanTime(now),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    environment: collectEnvironment(),
    timeOfDay,
    suggestedTone: TIME_OF_DAY_TONE[timeOfDay],
    toneAutoInferred,
  };
}

export class EntityParser {
  private defaultStance: unknown;
  private llm?: EntityExtractionLLM;
  private anchorAnalyzer: AnchorAnalyzer;

  constructor(options?: EntityParserOptions) {
    // v1.4 spec identity-aware-stance：默认 stance 包含 identity 字段，
    // 强调 Sharon 是 AI 助手，没有物理身体，不能参与喝茶/吃饭/睡觉等人类活动。
    // 用户可显式覆盖 identity，但 base identity section 始终在 system prompt 最前，
    // 双重保障 LLM 不会陷入角色扮演。
    this.defaultStance = options?.systemStance ?? {
      tone: 'friendly',
      identity: 'You are Sharon, a local AI assistant. You do NOT have a physical body — you cannot drink, eat, sleep, or perform human physical activities. When users invite you to such activities, respond honestly and stay as an AI companion.',
    };
    this.llm = options?.llm;
    // 将 EntityExtractionLLM.predictGoalEntity 适配为 GoalPredictionLLM
    const goalLLM: GoalPredictionLLM | undefined =
      options?.llm?.predictGoalEntity
        ? {
            predictGoalEntity: (input: string, startEntities?: DataEntity[]) =>
              options.llm!.predictGoalEntity!(input, startEntities),
          }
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

    // spec fix-user-input-cumulative：标记所有历史 user_input 为 stale
    // 原因：仓库里多条 user_input 累积会导致上下文错乱，
    // 即使 filterInputs 已经按 createdAt 取最新，stale 标记也是防御层，
    // 让 entityToMessage 等下游消费者显式跳过历史记录。
    const previousInputs = repository.findByType('user_input');
    for (const old of previousInputs) {
      repository.update({ ...old, stale: true });
    }

    repository.add(userInput);

    // 复用仓库中已有的 system_stance，避免多轮对话时累积（理念 10：实体复用）。
    // 每次 parse 都刷新 currentTime / environment（spec 理念 10：系统主体应知道当前时间 + 环境）。
    const existingStance = repository.findByType('system_stance').pop();
    const systemStance: DataEntity = existingStance
      ? {
          ...existingStance,
          content: buildStanceContent(existingStance.content),
          updatedAt: Date.now(),
        }
      : {
          id: `system_stance_${randomUUID().slice(0, 8)}`,
          type: 'system_stance',
          content: buildStanceContent(this.defaultStance),
          provenance: { anchorId: 'entity-parser', llm: false },
          verified: true,
          dependencies: [],
          createdAt: Date.now(),
          summary: `System stance for session ${sessionId}`,
        };

    if (!existingStance) {
      repository.add(systemStance);
    } else {
      // 已存在：更新仓库中的 content，让环境信息反映最新时间
      repository.update(systemStance);
    }

    // 理念 10：解析/复用 user_entity（独立持久化用户主体）
    // 复用仓库中已有的 user_entity，避免多轮对话时累积
    // 每轮 parse 都把 user_input 注入到 user_entity.content.lastInput / inputHistory
    const existingUserEntity = repository.findByType('user_entity').pop();
    const baseUserContent: UserEntityContent = existingUserEntity
      ? this.normalizeUserEntityContent(existingUserEntity.content)
      : createEmptyUserEntityContent();

    // 注入本轮 user_input 到用户实体（理念 10：用户语言文本的输入注入到这个用户的实体中）
    const injectedAt = Date.now();
    const updatedHistory = [
      ...baseUserContent.inputHistory,
      { text: input, at: injectedAt },
    ];
    const userEntity: DataEntity = existingUserEntity
      ? {
          ...existingUserEntity,
          content: {
            ...baseUserContent,
            lastInput: input,
            inputHistory: updatedHistory,
            currentIntent: this.inferCurrentIntent(input, baseUserContent.currentIntent),
            // 推进意图后清除上一轮的 pendingQuestion
            pendingQuestion: undefined,
            resolvedAt: baseUserContent.currentIntent ? injectedAt : baseUserContent.resolvedAt,
          },
          updatedAt: injectedAt,
        }
      : {
          id: `user_entity_${randomUUID().slice(0, 8)}`,
          type: 'user_entity',
          content: {
            ...baseUserContent,
            lastInput: input,
            inputHistory: [{ text: input, at: injectedAt }],
            currentIntent: this.inferCurrentIntent(input, ''),
          },
          provenance: { anchorId: 'entity-parser', llm: false },
          verified: true,
          dependencies: [],
          createdAt: injectedAt,
          summary: `User entity for session ${sessionId}`,
        };

    if (existingUserEntity) {
      repository.update(userEntity);
    } else {
      repository.add(userEntity);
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

    // 维护 user_entity.content.profile（理念 10：身份画像）
    // 原 maintainUserProfile 逻辑下沉为更新 user_entity 内部字段
    const profileUpdate = this.extractProfileFromInput(input);
    if (profileUpdate.name || profileUpdate.email) {
      const currentContent = this.normalizeUserEntityContent(userEntity.content);
      const newContent: UserEntityContent = {
        ...currentContent,
        profile: {
          ...currentContent.profile,
          ...(profileUpdate.name ? { name: profileUpdate.name } : {}),
          ...(profileUpdate.email ? { email: profileUpdate.email } : {}),
        },
      };
      const updatedUserEntity: DataEntity = {
        ...userEntity,
        content: newContent,
        updatedAt: Date.now(),
      };
      repository.update(updatedUserEntity);
      // 同步局部 userEntity 引用，供后续 LLM 提取等步骤使用
      Object.assign(userEntity, updatedUserEntity);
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

    return { userInput, userEntity, systemStance, inferredGoal, previousFinalOutput, predictedGoalEntities };
  }

  /**
   * 把可能为 string/非完整对象 的 entity.content 规整为 UserEntityContent
   * （兼容历史脏数据：旧 user_profile 实体可能被错误塞入 user_entity.content）
   */
  private normalizeUserEntityContent(content: unknown): UserEntityContent {
    const empty = createEmptyUserEntityContent();
    if (typeof content !== 'object' || content === null) return empty;
    const c = content as Partial<UserEntityContent> & Record<string, unknown>;
    const profile: UserEntityContent['profile'] =
      typeof c.profile === 'object' && c.profile !== null
        ? (c.profile as UserEntityContent['profile'])
        : {};
    return {
      profile,
      lastInput: typeof c.lastInput === 'string' ? c.lastInput : empty.lastInput,
      inputHistory: Array.isArray(c.inputHistory) ? (c.inputHistory as UserEntityContent['inputHistory']) : empty.inputHistory,
      currentIntent: typeof c.currentIntent === 'string' ? c.currentIntent : empty.currentIntent,
      pendingQuestion: typeof c.pendingQuestion === 'string' ? c.pendingQuestion : undefined,
      resolvedAt: typeof c.resolvedAt === 'number' ? c.resolvedAt : undefined,
    };
  }

  /**
   * 从输入中提取 currentIntent（规则 fallback：取首句或关键词命中）
   * 后续可由 LLM 注入的更复杂的提取器替代
   */
  private inferCurrentIntent(input: string, previousIntent: string): string {
    const trimmed = input.trim();
    if (trimmed.length === 0) return previousIntent;
    // 优先取第一句（按中文/英文句末标点切分）
    const sentenceMatch = trimmed.split(/[。.!?！？\n]/)[0]?.trim();
    const candidate = sentenceMatch && sentenceMatch.length > 0 ? sentenceMatch : trimmed.slice(0, 50);
    return candidate.length > 80 ? candidate.slice(0, 80) + '…' : candidate;
  }

  /**
   * 从输入中提取 profile 字段（name/email）
   * 旧 maintainUserProfile 的正则逻辑下沉到这里
   */
  private extractProfileFromInput(input: string): { name?: string; email?: string } {
    const nameMatch = input.match(/(?:我叫|我是|我的名字是)\s*([^，。,.\s]{1,20})/);
    const name = nameMatch ? nameMatch[1].trim() : undefined;
    const emailMatch = input.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const email = emailMatch ? emailMatch[0] : undefined;
    return { name, email };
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
   * 注意：理念 10 后邮箱不再创建顶层 user_profile 实体，
   * 而是通过 extractProfileFromInput 写入 user_entity.content.profile.email
   * 本方法仅保留为历史兼容占位：返回空数组，避免在解析步骤创建冗余实体。
   */
  private extractEmails(_input: string): DataEntity[] {
    // 邮箱提取逻辑已下沉到 extractProfileFromInput（写入 user_entity.content.profile）
    return [];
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
