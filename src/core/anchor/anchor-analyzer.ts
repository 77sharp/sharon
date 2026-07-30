/**
 * 锚点有限状态机：情景状态锚点分析器（理念 9）
 *
 * 独立分析器，负责分析情景状态锚点中对应的数据实体对象：
 * - analyzeAnchor: 从 Anchor 的 inputEntities 构建输入数据实体（理念 14：Anchor 无 outputEntity，
 *   outputReq 由调用方从 Transition 传入）
 * - analyzeStartAnchor: 从仓库获取起始锚点 0a 的已有实体
 * - predictGoalAnchor: 基于关键词预测目标锚点 0b 的实体需求，
 *   关键词匹配失败时用 LLM 补充预测（理念 7：LLM 作为通用工具模块）
 *
 * @module core/anchor/anchor-analyzer
 */

import { randomUUID } from 'node:crypto';
import type {
  Anchor,
  DataEntity,
  DataEntityType,
  EntityRepository,
  EntityRequirement,
  UserEntityContent,
  SystemStanceContent,
} from './types.js';

/** 目标关键词映射表 */
const GOAL_KEYWORD_MAP: Array<{
  keywords: string[];
  type: DataEntityType;
  subtype?: string;
  summary: string;
}> = [
  { keywords: ['大纲', 'outline'], type: 'document', subtype: 'outline', summary: 'Goal: outline document' },
  { keywords: ['总结', 'summary', 'summarize', '归纳'], type: 'document', subtype: 'summary', summary: 'Goal: summary document' },
  { keywords: ['翻译', 'translate', 'translation', '译文'], type: 'document', subtype: 'translation', summary: 'Goal: translation document' },
];

/** 目标预测 LLM 接口（理念 7：LLM 作为通用工具模块） */
export interface GoalPredictionLLM {
  /**
   * LLM 推断任务目标实体类型
   * @param input 用户输入
   * @param startEntities 0a 起始锚点持有的实体（用于构造 0a 摘要传给 LLM）
   * @returns 目标实体类型和描述，null 表示无法推断
   */
  predictGoalEntity(
    input: string,
    startEntities?: DataEntity[],
  ): Promise<{ type: string; summary: string } | null>;

  /**
   * LLM 推断 0a→0b 的状态差异（理念 10：自然语言任务成功 = 状态差异推进）
   * 可选：未提供时 expected_* 退化为复制 0a 原状态
   * @param input 用户输入
   * @param startEntities 0a 起始锚点持有的实体（含 user_entity, system_stance, user_input 等）
   * @returns 预期 0b 的 user_entity 和 system_stance content 增量。
   *          - userEntityDiff: 相对于当前 user_entity 的字段更新（currentIntent / pendingQuestion / resolvedAt）
   *          - systemStanceDiff: 相对于当前 system_stance 的字段更新（tone / persona）
   *          - null 表示无法推断（保留 0a 原状态）
   */
  predictEntityStateDiff?(
    input: string,
    startEntities: DataEntity[],
  ): Promise<{
    userEntityDiff: Partial<UserEntityContent>;
    systemStanceDiff: Partial<SystemStanceContent>;
  } | null>;
}

/** 检测输入中是否包含文件路径（带扩展名） */
function containsFilePath(input: string): boolean {
  const pattern = /(?:[~.]\/|[a-zA-Z]:\\|\/|[a-zA-Z0-9_./\\-]+)+\.([a-zA-Z0-9]+)/;
  return pattern.test(input);
}

/**
 * 情景状态锚点分析器（理念 9）
 *
 * 分析情景状态锚点对应的数据实体对象，为规划器与引擎提供
 * 起始/目标锚点的实体视图。基于规则与关键词匹配，关键词匹配
 * 失败时用 LLM 补充预测目标实体类型（理念 7）。
 */
export class AnchorAnalyzer {
  private goalLLM?: GoalPredictionLLM;

  constructor(goalLLM?: GoalPredictionLLM) {
    this.goalLLM = goalLLM;
  }
  /**
   * 分析锚点对应的数据实体
   * 从 anchor.inputEntities 构建输入 DataEntity 列表（理念 14：Anchor 无 outputEntity）。
   * outputReq 由调用方从 Transition 传入，用于构建输出 DataEntity。
   *
   * @param anchor - 待分析的锚点定义
   * @param outputReq - 可选的输出实体需求（来自 Transition.outputEntity）
   * @returns 输入实体列表与输出实体列表
   */
  analyzeAnchor(
    anchor: Anchor,
    outputReq?: EntityRequirement,
  ): { inputEntities: DataEntity[]; outputEntities: DataEntity[] } {
    const now = Date.now();

    const inputEntities: DataEntity[] = anchor.inputEntities.map((req, idx) => ({
      id: `anchor_input_${anchor.id}_${idx}_${randomUUID().slice(0, 8)}`,
      type: req.type,
      content: '',
      provenance: { anchorId: anchor.id, llm: false },
      verified: false,
      dependencies: [],
      createdAt: now,
      summary: req.description,
    }));

    // 理念 14：outputEntity 已从 Anchor 迁移到 Transition
    // 如果调用方提供了 outputReq（来自 Transition），则构建输出实体
    const outputEntities: DataEntity[] = outputReq
      ? [{
          id: `anchor_output_${anchor.id}_${randomUUID().slice(0, 8)}`,
          type: outputReq.type,
          content: '',
          provenance: { anchorId: anchor.id, llm: false },
          verified: false,
          dependencies: [],
          createdAt: now,
          summary: outputReq.description,
        }]
      : [];

    return { inputEntities, outputEntities };
  }

  /**
   * 分析起始锚点 0a 的实体
   *
   * 只返回与当前任务相关的实体（避免历史实体膨胀）：
   * - 最近一条 user_input（当前用户输入）
   * - 最近一条 user_entity（用户实体，独立持久化，理念 10）
   * - 最近一条 system_stance
   * - 依赖当前 user_input 的实体（file/url/code_block/email 等，由 EntityParser 提取）
   * - user_profile（跨任务持久化）
   * - previousFinalOutput（理念 1：上一轮 final_output 注入）
   *
   * 若仓库中尚无 user_input 实体，则根据用户输入创建一个（不写入仓库）。
   *
   * @param userInput - 当前用户输入文本
   * @param repository - 实体仓库
   * @param previousFinalOutput - 上一轮 final_output（理念 1：跨任务衔接）
   * @returns 起始锚点持有的数据实体
   */
  analyzeStartAnchor(
    userInput: string,
    repository: EntityRepository,
    previousFinalOutput?: DataEntity,
  ): DataEntity[] {
    const entities = repository.getAll();
    const now = Date.now();

    // 仓库为空：至少返回 user_input、user_entity、system_stance 类型的实体
    // 理念 10：user_entity 独立持久化，是 0a 起始锚点的核心组成
    if (entities.length === 0) {
      return [
        {
          id: `start_user_input_${randomUUID().slice(0, 8)}`,
          type: 'user_input',
          content: userInput,
          provenance: { anchorId: 'start-anchor', llm: false },
          verified: false,
          dependencies: [],
          createdAt: now,
          summary: `User input: ${userInput.slice(0, 100)}`,
        },
        {
          id: `start_user_entity_${randomUUID().slice(0, 8)}`,
          type: 'user_entity',
          content: {
            profile: {},
            lastInput: userInput,
            inputHistory: [{ text: userInput, at: now }],
            currentIntent: userInput.slice(0, 100),
          },
          provenance: { anchorId: 'start-anchor', llm: false },
          verified: false,
          dependencies: [],
          createdAt: now,
          summary: 'User entity for start anchor (empty repo placeholder)',
        },
        {
          id: `start_system_stance_${randomUUID().slice(0, 8)}`,
          type: 'system_stance',
          content: { tone: 'friendly' },
          provenance: { anchorId: 'start-anchor', llm: false },
          verified: false,
          dependencies: [],
          createdAt: now,
          summary: 'System stance for start anchor',
        },
        ...(previousFinalOutput ? [previousFinalOutput] : []),
      ];
    }

    // 找到最近的 user_input（createdAt 最大者）
    const userInputs = entities
      .filter((e) => e.type === 'user_input')
      .sort((a, b) => b.createdAt - a.createdAt);
    const currentUserInput = userInputs[0];

    // 仓库非空但无 user_input：创建一个但不写入仓库
    if (!currentUserInput) {
      return [
        ...entities.filter((e) => e.type === 'system_stance' || e.type === 'user_entity' || e.type === 'user_profile'),
        {
          id: `start_user_input_${randomUUID().slice(0, 8)}`,
          type: 'user_input',
          content: userInput,
          provenance: { anchorId: 'start-anchor', llm: false },
          verified: false,
          dependencies: [],
          createdAt: now,
          summary: `User input: ${userInput.slice(0, 100)}`,
        },
        ...(previousFinalOutput ? [previousFinalOutput] : []),
      ];
    }

    // 只返回与当前任务相关的实体：
    // 1. 当前 user_input（最近创建的）
    // 2. 最近一条 user_entity（理念 10：用户实体独立持久化，必含）
    // 3. 最近一条 system_stance
    // 4. 依赖当前 user_input 的实体（file/url/code_block/email 等）
    // 5. user_profile（跨任务持久化）
    // 6. previousFinalOutput（理念 1：跨任务衔接）
    const latestSystemStance = entities
      .filter((e) => e.type === 'system_stance')
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const latestUserEntity = entities
      .filter((e) => e.type === 'user_entity')
      .sort((a, b) => b.createdAt - a.createdAt)[0];

    const relevantEntities = entities.filter((e) =>
      e.id === currentUserInput.id ||
      (latestSystemStance && e.id === latestSystemStance.id) ||
      (latestUserEntity && e.id === latestUserEntity.id) ||
      e.type === 'user_profile' ||
      e.dependencies.includes(currentUserInput.id) ||
      (previousFinalOutput && e.id === previousFinalOutput.id)
    );

    // 确保 previousFinalOutput 被包含（即使仓库中没有该实体）
    if (previousFinalOutput && !relevantEntities.some((e) => e.id === previousFinalOutput.id)) {
      relevantEntities.push(previousFinalOutput);
    }

    return relevantEntities;
  }

  /**
   * 预测目标锚点 0b 的实体
   * 基于用户输入推断目标场景的实体需求：
   * - 始终预测 draft_output 回复文本实体
   * - 包含任务关键词（大纲/总结/翻译等）→ 额外预测对应目标文档实体
   * - 包含文件路径但无任务关键词 → 预测 document 实体
   * - 以上均未命中且有 LLM → 用 LLM 推断目标实体类型（理念 7 增强）
   * - 以上均未命中且无 LLM → 仅预测 draft_output
   *
   * @param userInput - 用户输入文本
   * @param startEntities - 起始锚点的实体列表（预留参数，当前基于规则预测不依赖起始实体）
   * @returns 目标锚点预测的实体列表
   */
  async predictGoalAnchor(userInput: string, startEntities: DataEntity[]): Promise<DataEntity[]> {
    const now = Date.now();
    const goalEntities: DataEntity[] = [];
    const lowered = userInput.toLowerCase();
    const hasFilePath = containsFilePath(userInput);

    // 始终预测 draft_output 回复文本实体
    goalEntities.push({
      id: `goal_draft_output_${randomUUID().slice(0, 8)}`,
      type: 'draft_output',
      content: 'Predicted reply text for the user',
      provenance: { anchorId: 'anchor-analyzer', llm: true },
      verified: false,
      dependencies: [],
      createdAt: now,
      summary: 'Goal: draft_output reply text',
    });

    // 理念 10：自然语言任务成功 = user_entity 前后状态差异推进
    // 0b 必须持有 expected_user_entity（预期下一步 user_entity 状态）和
    // expected_system_stance（预期下一步 system_stance 状态），作为 0a→0b 状态差异的预期基准。
    // 状态差异由 LLM 推断（基于 0a 起始状态 + userInput）。
    // LLM 不可用或推断失败时，expected_* 退化为"复制 0a 原状态"（无差异 = 任务推进不显式）。
    const startUserEntity = startEntities.find((e) => e.type === 'user_entity');
    const startSystemStance = startEntities.find((e) => e.type === 'system_stance');
    const stateDiff = this.goalLLM
      ? await this.callPredictStateDiff(userInput, startEntities)
      : null;
    goalEntities.push(
      this.buildExpectedUserEntity(startUserEntity, stateDiff?.userEntityDiff, now),
    );
    goalEntities.push(
      this.buildExpectedSystemStance(startSystemStance, stateDiff?.systemStanceDiff, now),
    );

    // 匹配任务关键词，预测对应目标文档实体
    let matchedGoal: DataEntity | undefined;
    for (const goal of GOAL_KEYWORD_MAP) {
      if (goal.keywords.some((kw) => lowered.includes(kw.toLowerCase()))) {
        matchedGoal = {
          id: `goal_${goal.subtype ?? goal.type}_${randomUUID().slice(0, 8)}`,
          type: goal.type,
          content: goal.summary,
          provenance: { anchorId: 'anchor-analyzer', llm: true },
          verified: false,
          dependencies: [],
          createdAt: now,
          summary: goal.summary,
        };
        break;
      }
    }

    if (matchedGoal) {
      goalEntities.push(matchedGoal);
    } else if (hasFilePath) {
      // 包含文件路径但无任务关键词 → 预测 document 实体
      goalEntities.push({
        id: `goal_document_${randomUUID().slice(0, 8)}`,
        type: 'document',
        content: 'Goal: output document for file-based task',
        provenance: { anchorId: 'anchor-analyzer', llm: true },
        verified: false,
        dependencies: [],
        createdAt: now,
        summary: 'Goal: document output',
      });
    } else if (this.goalLLM) {
      // 关键词和文件路径均未命中 → 用 LLM 推断"特殊"目标实体类型
      // 注意：draft_output 已由本地代码 [L271-281] 总是推，LLM 不应再推 draft_output
      // （否则会重复）。LLM 只推 document/file/tool_result/intermediate_data 等"额外目标"。
      // 如果 LLM 判断是简单对话，预期返回 null（不推任何额外目标）。
      try {
        const llmGoal = await this.goalLLM.predictGoalEntity(userInput, startEntities);
        if (llmGoal && llmGoal.type !== 'draft_output') {
          goalEntities.push({
            id: `goal_llm_${randomUUID().slice(0, 8)}`,
            type: llmGoal.type as DataEntityType,
            content: llmGoal.summary,
            provenance: { anchorId: 'anchor-analyzer', llm: true },
            verified: false,
            dependencies: [],
            createdAt: now,
            summary: llmGoal.summary,
          });
        }
        // llmGoal.type === 'draft_output' 时跳过：本地代码已推，LLM 重复是冗余
        // llmGoal === null 时跳过：简单对话，无需额外目标
      } catch {
        // LLM 失败时不阻断，仅返回 draft_output
      }
    }

    return goalEntities;
  }

  /**
   * 安全调用 LLM 推断 0a→0b 状态差异
   * LLM 不可用 / 未提供 / 抛出异常时返回 null（让 expected_* 走退化分支）
   */
  private async callPredictStateDiff(
    userInput: string,
    startEntities: DataEntity[],
  ): Promise<{
    userEntityDiff: Partial<UserEntityContent>;
    systemStanceDiff: Partial<SystemStanceContent>;
  } | null> {
    if (!this.goalLLM || !this.goalLLM.predictEntityStateDiff) return null;
    try {
      return await this.goalLLM.predictEntityStateDiff(userInput, startEntities);
    } catch {
      return null;
    }
  }

  /**
   * 构造 expected_user_entity 实体
   * - 如果 0a 有 user_entity + LLM 推了 diff：合并到 0a content 上
   * - 如果 0a 有 user_entity + LLM 不可用：content 复制 0a（无差异）
   * - 如果 0a 无 user_entity：content 为最小可用结构
   *
   * 合并语义（治本）：LLM 显式 undefined 等价于"未传"（保留 0a 值），避免 LLM diff 中的
   * undefined 字段意外覆盖 0a 已有值。LLM 显式传值（null / 数字 / 字符串）才覆盖。
   */
  private buildExpectedUserEntity(
    startUserEntity: DataEntity | undefined,
    diff: Partial<UserEntityContent> | undefined,
    now: number,
  ): DataEntity {
    const startContent = (startUserEntity?.content ?? {}) as Partial<UserEntityContent>;
    const merged: Partial<UserEntityContent> = { ...startContent };
    if (diff) {
      for (const [k, v] of Object.entries(diff)) {
        if (v !== undefined) {
          // 显式传值（包括 null）→ 覆盖
          (merged as Record<string, unknown>)[k] = v;
        }
        // undefined → 跳过，保留 startContent 值
      }
    }
    // 自动设置 resolvedAt：仅在 LLM 完全省略 resolvedAt 字段 + currentIntent 推进时
    if (diff?.currentIntent && !('resolvedAt' in diff)) {
      merged.resolvedAt = now;
    }
    return {
      id: `goal_expected_user_entity_${randomUUID().slice(0, 8)}`,
      type: 'expected_user_entity',
      content: merged as UserEntityContent,
      provenance: { anchorId: 'anchor-analyzer', llm: !!diff },
      verified: false,
      dependencies: startUserEntity ? [startUserEntity.id] : [],
      createdAt: now,
      summary: diff
        ? `Expected user state after task: ${diff.currentIntent ?? 'state advanced'}`
        : 'Expected user state (no LLM diff, copy from 0a)',
    };
  }

  /**
   * 构造 expected_system_stance 实体（同治本合并语义）
   */
  private buildExpectedSystemStance(
    startStance: DataEntity | undefined,
    diff: Partial<SystemStanceContent> | undefined,
    now: number,
  ): DataEntity {
    const startContent = (startStance?.content ?? { tone: 'friendly' }) as Partial<SystemStanceContent>;
    const merged: Partial<SystemStanceContent> = { ...startContent };
    if (diff) {
      for (const [k, v] of Object.entries(diff)) {
        if (v !== undefined) {
          (merged as Record<string, unknown>)[k] = v;
        }
      }
    }
    return {
      id: `goal_expected_system_stance_${randomUUID().slice(0, 8)}`,
      type: 'expected_system_stance',
      content: merged as SystemStanceContent,
      provenance: { anchorId: 'anchor-analyzer', llm: !!diff },
      verified: false,
      dependencies: startStance ? [startStance.id] : [],
      createdAt: now,
      summary: diff
        ? `Expected system stance: tone=${diff.tone ?? 'unchanged'}`
        : 'Expected system stance (no LLM diff, copy from 0a)',
    };
  }

  // ====================================================================
  // 第一原则：状态 vs 需求分离（Part I Task 2.1）
  // 以下方法为概念重命名的语义化别名，强调"捕获系统状态"的概念：
  // - captureStartState  (alias of analyzeStartAnchor)
  // - predictGoalState   (alias of predictGoalAnchor)
  // - captureStateFor    (alias of analyzeAnchor)
  // 旧方法名保持不变以确保向后兼容
  // ====================================================================

  /**
   * 捕获起始锚点的系统状态
   * 语义化命名：原 analyzeStartAnchor — 强调"捕获状态快照"而非"分析需求"
   * @param userInput 用户输入
   * @param repository 实体仓库
   * @param previousFinalOutput 上一轮 final_output
   * @returns 起始锚点持有的数据实体（系统状态快照）
   */
  captureStartState(
    userInput: string,
    repository: EntityRepository,
    previousFinalOutput?: DataEntity,
  ): DataEntity[] {
    return this.analyzeStartAnchor(userInput, repository, previousFinalOutput);
  }

  /**
   * 预测目标锚点的系统状态
   * 语义化命名：原 predictGoalAnchor — 强调"预测目标状态"而非"预测需求"
   * @param userInput 用户输入
   * @param startEntities 起始实体
   * @returns 目标锚点预测的实体
   */
  async predictGoalState(userInput: string, startEntities: DataEntity[]): Promise<DataEntity[]> {
    return this.predictGoalAnchor(userInput, startEntities);
  }

  /**
   * 捕获指定锚点的系统状态
   * 语义化命名：原 analyzeAnchor — 强调"捕获状态"而非"分析需求"
   * @param anchor 锚点定义
   * @param outputReq 输出实体需求（来自 Transition.outputEntity）
   * @returns 输入/输出实体列表
   */
  captureStateFor(
    anchor: Anchor,
    outputReq?: EntityRequirement,
  ): { inputEntities: DataEntity[]; outputEntities: DataEntity[] } {
    return this.analyzeAnchor(anchor, outputReq);
  }
}

export default AnchorAnalyzer;
