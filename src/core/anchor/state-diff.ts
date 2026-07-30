/**
 * 状态差异计算器（StateDiffCalculator）
 *
 * 理念 9 治本：RoutePlanner 应该比较**两个状态**（0a 起始状态 vs 0b 目标状态），
 * 而不是两个单实体。状态 = 实体集合（DataEntity[]）。
 *
 * 3 维差异：
 * - additions: 0a 没有，0b 期望新增的实体
 * - removals: 0a 有，0b 不再需要的实体（极少；user_entity / system_stance 永不移除）
 * - modifications: 0a 和 0b 都有但 content 变化的实体对（按 id 匹配）
 * - unchanged: 0a 和 0b 都有且 content 相同的实体（无需变化）
 *
 * 匹配规则：
 * 1. 主匹配：id 完全相同 → 候选 modification
 * 2. 次匹配：id 不同但 type + summary 关键词匹配 → 也算 modification（用于 LLM 推 0b 时
 *    使用了不同的 id，例如 0a 是 user_entity，0b 是 expected_user_entity）
 * 3. 不匹配 → 0b 中独有的为 addition，0a 中独有的为 removal
 *
 * 用途：
 * - RoutePlanner 内部：根据 StateDiff 决定 3 种变化各需要什么工具
 * - 验证器：user_entity_diff / system_stance_diff 基于 StateDiff 判断
 *
 * 治本：之前 RoutePlanner 看不到 0a/0b 多实体，只看单对；现在 RoutePlanner 接收多实体
 * 后用 computeStateDiff 拆分 3 维差异。
 *
 * @module core/anchor/state-diff
 */

import type { DataEntity } from './types.js';

/** 状态差异结果 */
export interface StateDiff {
  /** 0a 没有，0b 期望新增的实体 */
  additions: DataEntity[];
  /** 0a 有，0b 不再需要的实体 */
  removals: DataEntity[];
  /** 0a 和 0b 都有但 content 变化的实体对 */
  modifications: Array<{
    before: DataEntity;
    after: DataEntity;
  }>;
  /** 0a 和 0b 都有且 content 相同的实体（无需变化） */
  unchanged: DataEntity[];
}

/** 按 key 排序后 JSON 序列化（用于对象 content 的语义相等比较） */
function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJsonStringify(v)).join(',') + ']';
  }
  // 对象：按 key 排序后序列化
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const pairs = keys.map((k) => JSON.stringify(k) + ':' + canonicalJsonStringify((value as Record<string, unknown>)[k]));
  return '{' + pairs.join(',') + '}';
}

/** content 是否"相同"的判断：按 key 排序后 JSON 序列化字符串相等（语义相等） */
function isContentEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  try {
    return canonicalJsonStringify(a) === canonicalJsonStringify(b);
  } catch {
    return false;
  }
}

/**
 * type 语义相似判断（用于次匹配：id 不同但 type 语义相似）
 * 规则：
 * - 完全相同 → true
 * - 互为前缀（如 user_entity / expected_user_entity）→ true
 * - 否则 false
 */
function isTypeSimilar(a: string, b: string): boolean {
  if (a === b) return true;
  // 互为前缀：去掉 "expected_" 前缀后相同
  const strip = (t: string) => t.replace(/^expected_/, '').replace(/^current_/, '');
  return strip(a) === strip(b);
}

/**
 * summary 关键词匹配（用于次匹配：id 不同但语义相似的实体）
 * 提取 summary 中的关键词（中英文皆可），看 0b.summary 是否包含 0a.summary 的关键词
 */
function summaryKeywordsMatch(a: DataEntity, b: DataEntity): boolean {
  const sa = (a.summary ?? '').toLowerCase().trim();
  const sb = (b.summary ?? '').toLowerCase().trim();
  if (sa === '' || sb === '') return false;
  // 提取长度 ≥ 2 的关键词
  const aWords = sa.split(/\s+/).filter((w) => w.length >= 2);
  if (aWords.length === 0) return false;
  // 至少 1 个关键词在 b 中出现
  return aWords.some((w) => sb.includes(w));
}

/**
 * 计算两个状态之间的差异（StateDiff）
 *
 * @param startState - 0a 起始状态的实体集合
 * @param goalState - 0b 目标状态的实体集合
 * @returns StateDiff 包含 4 个分类：additions / removals / modifications / unchanged
 */
export function computeStateDiff(
  startState: DataEntity[],
  goalState: DataEntity[],
): StateDiff {
  const additions: DataEntity[] = [];
  const removals: DataEntity[] = [];
  const modifications: StateDiff['modifications'] = [];
  const unchanged: DataEntity[] = [];

  // 用 Map 索引 0a 实体（按 id）
  const startById = new Map<string, DataEntity>();
  for (const e of startState) {
    startById.set(e.id, e);
  }

  // 用 Set 记录 0b 已匹配的 0a 实体
  const matchedStartIds = new Set<string>();

  // 遍历 0b：对每个 0b 实体找 0a 匹配
  for (const goalEntity of goalState) {
    // 1. 主匹配：id 相同
    const startEntity = startById.get(goalEntity.id);
    if (startEntity) {
      matchedStartIds.add(startEntity.id);
      if (isContentEqual(startEntity.content, goalEntity.content)) {
        unchanged.push(startEntity);
      } else {
        modifications.push({ before: startEntity, after: goalEntity });
      }
      continue;
    }

    // 2. 次匹配：id 不同但 type 语义相似 + summary 关键词匹配
    let bestMatch: DataEntity | null = null;
    for (const candidate of startState) {
      if (matchedStartIds.has(candidate.id)) continue;
      if (!isTypeSimilar(candidate.type, goalEntity.type)) continue;
      if (!summaryKeywordsMatch(candidate, goalEntity)) continue;
      // 找到候选但继续找更相似的（保留第一个）
      bestMatch = bestMatch ?? candidate;
    }
    if (bestMatch) {
      matchedStartIds.add(bestMatch.id);
      if (isContentEqual(bestMatch.content, goalEntity.content)) {
        unchanged.push(bestMatch);
      } else {
        modifications.push({ before: bestMatch, after: goalEntity });
      }
      continue;
    }

    // 3. 不匹配：0b 中独有 → addition
    additions.push(goalEntity);
  }

  // 遍历 0a：未匹配的实体 → removal
  for (const startEntity of startState) {
    if (!matchedStartIds.has(startEntity.id)) {
      removals.push(startEntity);
    }
  }

  return { additions, removals, modifications, unchanged };
}

/**
 * 简化版：只返回 additions / removals / modifications 三个变化部分（不含 unchanged）
 * 用于验证器等场景
 */
export interface StateChanges {
  additions: DataEntity[];
  removals: DataEntity[];
  modifications: StateDiff['modifications'];
}

export function computeStateChanges(
  startState: DataEntity[],
  goalState: DataEntity[],
): StateChanges {
  const diff = computeStateDiff(startState, goalState);
  return {
    additions: diff.additions,
    removals: diff.removals,
    modifications: diff.modifications,
  };
}
