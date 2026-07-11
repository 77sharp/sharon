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
import type { Anchor, DataEntity, DataEntityType, EntityRepository, EntityRequirement } from './types.js';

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
   * @returns 目标实体类型和描述，null 表示无法推断
   */
  predictGoalEntity(input: string): Promise<{ type: string; summary: string } | null>;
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

    // 仓库为空：至少返回 user_input 和 system_stance 类型的实体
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
        ...entities.filter((e) => e.type === 'system_stance' || e.type === 'user_profile'),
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
    // 2. 最近一条 system_stance
    // 3. 依赖当前 user_input 的实体（file/url/code_block/email 等）
    // 4. user_profile（跨任务持久化）
    // 5. previousFinalOutput（理念 1：跨任务衔接）
    const latestSystemStance = entities
      .filter((e) => e.type === 'system_stance')
      .sort((a, b) => b.createdAt - a.createdAt)[0];

    const relevantEntities = entities.filter((e) =>
      e.id === currentUserInput.id ||
      (latestSystemStance && e.id === latestSystemStance.id) ||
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
    void startEntities; // 预留参数，当前基于规则预测不依赖起始实体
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
      // 关键词和文件路径均未命中 → 用 LLM 推断目标实体类型
      try {
        const llmGoal = await this.goalLLM.predictGoalEntity(userInput);
        if (llmGoal) {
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
      } catch {
        // LLM 失败时不阻断，仅返回 draft_output
      }
    }

    return goalEntities;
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
