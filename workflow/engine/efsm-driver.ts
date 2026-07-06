/**
 * EFSM 状态机驱动器（理念 1：状态锚点流转；理念 6：失败回退 + 备用路径）
 *
 * driveEFSM 按 transitions + guard 驱动锚点流转：
 * 1. 从 efsm.start 执行当前锚点（通过 executeAnchor 回调）
 * 2. 执行后求值 goal，满足则结束
 * 3. 否则从出边选首个 guard 通过的 transition（主路径失败自动尝试候选绕行）
 * 4. 执行 transition.action，前进到 transition.to
 *
 * 失败处理（理念 6）：
 * - executeAnchor 抛错 → 回退到上一快照
 * - 若提供 onFailureReplan：调用获取备用子 EFSM，splice 进当前 EFSM（替换失败锚点），沿备用路径继续
 * - 同一锚点重试上限 maxRetriesPerAnchor，超限或无备用 → 重新抛出
 *
 * @module workflow/engine/efsm-driver
 */

import type {
  Anchor,
  AnchorContext,
  DataEntity,
  EFSMDefinition,
  Snapshot,
  EntityRepository,
} from '../../src/core/anchor/types.js';

/** driveEFSM 依赖（由 WorkflowEngine 注入） */
export interface DriveEFSMDeps {
  efsm: EFSMDefinition;
  repository: EntityRepository;
  snapshots: Snapshot[];
  executeAnchor: (anchor: Anchor) => Promise<AnchorContext>;
  onAnchorExecuted?: (anchorId: string, entities: DataEntity[]) => void;
  /** 失败时生成备用子 EFSM（理念 6）；返回 null 表示无备用路径 */
  onFailureReplan?: (failed: Anchor) => Promise<EFSMDefinition | null>;
  /** 同一锚点最大重试次数（默认 1） */
  maxRetriesPerAnchor?: number;
}

/** driveEFSM 结果 */
export interface DriveEFSMResult {
  lastContext: AnchorContext;
  lastOutput?: DataEntity;
  goalReached: boolean;
  /** 是否曾触发备用路径 */
  usedAlternatePath: boolean;
}

export class RetryExhaustedError extends Error {
  constructor(public readonly anchorId: string, message: string) {
    super(message);
    this.name = 'RetryExhaustedError';
  }
}

/**
 * 驱动 EFSM 状态机
 */
export async function driveEFSM(deps: DriveEFSMDeps): Promise<DriveEFSMResult> {
  const {
    efsm,
    repository,
    snapshots,
    executeAnchor,
    onAnchorExecuted,
    onFailureReplan,
    maxRetriesPerAnchor = 1,
  } = deps;

  // 可变工作集（支持 splice 备用路径）
  const workingAnchors: Anchor[] = [...efsm.anchors];
  const workingTransitions: EFSMDefinition['transitions'] = [...efsm.transitions];
  const failedIds = new Set<string>();
  const retryCount = new Map<string, number>();

  let currentId = efsm.start;
  let lastContext: AnchorContext | undefined;
  let lastOutput: DataEntity | undefined;
  let usedAlternatePath = false;
  const globalVisited = new Set<string>();
  let iterations = 0;
  const maxIterations = workingAnchors.length * 6 + 32;

  while (iterations++ < maxIterations) {
    if (globalVisited.has(currentId) && !usedAlternatePath) {
      // 箯入死循环保护（备用路径注入后放宽）
    }
    globalVisited.add(currentId);

    const anchor = workingAnchors.find((a) => a.id === currentId);
    if (!anchor) {
      throw new Error(`EFSM driver: anchor "${currentId}" not found`);
    }

    // 1. 执行当前锚点
    try {
      lastContext = await executeAnchor(anchor);
    } catch (error) {
      // 失败回退到上一快照
      const prev = snapshots[snapshots.length - 1];
      if (prev) {
        repository.restore(prev.entities);
      }

      // 尝试备用路径（理念 6）
      const attempts = (retryCount.get(anchor.id) ?? 0) + 1;
      retryCount.set(anchor.id, attempts);
      if (onFailureReplan && attempts <= maxRetriesPerAnchor) {
        const altSub = await onFailureReplan(anchor).catch(() => null);
        if (altSub && altSub.anchors.length > 0) {
          const spliced = spliceAlternate(workingAnchors, workingTransitions, anchor.id, altSub);
          if (spliced) {
            failedIds.add(anchor.id);
            currentId = altSub.start;
            usedAlternatePath = true;
            continue;
          }
        }
      }

      // 无备用路径或重试耗尽：重新抛出
      throw error;
    }

    lastOutput = lastContext.getOutput();
    onAnchorExecuted?.(anchor.id, repository.getAll());

    // 2. 检查 goal
    if (efsm.goal.evaluate(repository.getAll())) {
      return { lastContext, lastOutput, goalReached: true, usedAlternatePath };
    }

    // 3. 选 transition：首个 guard 通过的，且目标不在 failedIds 中
    const outgoing = workingTransitions.filter(
      (t) => t.from === currentId && !failedIds.has(t.to),
    );
    if (outgoing.length === 0) {
      return { lastContext, lastOutput, goalReached: false, usedAlternatePath };
    }

    const chosen = await pickTransition(outgoing, lastContext);
    if (!chosen) {
      throw new Error(
        `EFSM driver: no transition from "${currentId}" has a passing guard`,
      );
    }

    if (chosen.action) {
      await chosen.action(lastContext);
    }
    currentId = chosen.to;
  }

  throw new Error('EFSM driver: exceeded max iterations without reaching goal');
}

/**
 * splice 备用子 EFSM：用 altSub 替换 failedAnchorId
 * - 移除 failedAnchorId 的出边
 * - 加入 altSub 的 anchors + transitions
 * - 若 failedAnchorId 有原出边到 next，则连接 altSub.terminal → next
 * 返回 altSub.start 供调用方设置 currentId（调用方自行使用返回值）
 */
function spliceAlternate(
  workingAnchors: Anchor[],
  workingTransitions: EFSMDefinition['transitions'],
  failedAnchorId: string,
  altSub: EFSMDefinition,
): boolean {
  if (altSub.anchors.length === 0) return false;

  // 找失败锚点的原出边目标
  const failedOutgoing = workingTransitions.filter((t) => t.from === failedAnchorId);
  const nextIds = failedOutgoing.map((t) => t.to);

  // 移除失败锚点相关的所有 transition（入边与出边）
  for (let i = workingTransitions.length - 1; i >= 0; i--) {
    const t = workingTransitions[i];
    if (t.from === failedAnchorId || t.to === failedAnchorId) {
      workingTransitions.splice(i, 1);
    }
  }
  // 移除失败锚点本身
  const failedIdx = workingAnchors.findIndex((a) => a.id === failedAnchorId);
  if (failedIdx >= 0) workingAnchors.splice(failedIdx, 1);

  // 加入备用子 EFSM 的 anchors + transitions
  workingAnchors.push(...altSub.anchors);
  workingTransitions.push(...altSub.transitions);

  // 连接备用子 EFSM 的终端 → 原下一锚点
  const altTerminal = altSub.anchors[altSub.anchors.length - 1];
  for (const nextId of nextIds) {
    if (nextId !== failedAnchorId) {
      workingTransitions.push({
        from: altTerminal.id,
        to: nextId,
        name: `${altTerminal.id}-->${nextId} (alt)`,
      });
    }
  }

  return true;
}

async function pickTransition(
  outgoing: EFSMDefinition['transitions'],
  ctx: AnchorContext,
): Promise<EFSMDefinition['transitions'][number] | undefined> {
  for (const t of outgoing) {
    if (!t.guard) return t;
    const ok = await Promise.resolve(t.guard.evaluate(ctx));
    if (ok) return t;
  }
  return undefined;
}

export default driveEFSM;
