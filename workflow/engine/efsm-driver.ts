/**
 * EFSM 状态机驱动器（理念 1：状态锚点流转）
 *
 * driveEFSM 按 transitions + guard 驱动锚点流转，取代线性遍历：
 * 1. 从 efsm.start 开始执行当前锚点（通过 executeAnchor 回调）
 * 2. 执行后求值 goal，满足则结束
 * 3. 否则从当前锚点的出边 transitions 中选首个 guard 通过的（主路径 guard 失败时自动尝试候选绕行）
 * 4. 执行 transition.action，前进到 transition.to，循环
 *
 * 失败处理（P2）：executeAnchor 抛错时回退到上一快照并重新抛出。
 * P6 将在此处接入 replan + splice 备用路径。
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
  /** 状态机定义 */
  efsm: EFSMDefinition;
  /** 实体仓库（用于 goal 求值与回退） */
  repository: EntityRepository;
  /** 快照栈（回退用） */
  snapshots: Snapshot[];
  /**
   * 执行单个锚点（由引擎实现：构建上下文 → 跑 anchorInnerLoop → 产出 output → 压快照）
   * 返回该锚点的 AnchorContext（供 guard 求值读取 output）
   */
  executeAnchor: (anchor: Anchor) => Promise<AnchorContext>;
  /** 可选：锚点执行成功后的快照通知（引擎可在此持久化快照） */
  onAnchorExecuted?: (anchorId: string, entities: DataEntity[]) => void;
}

/** driveEFSM 结果 */
export interface DriveEFSMResult {
  /** 最后执行的锚点上下文 */
  lastContext: AnchorContext;
  /** 最后产出的 output 实体 */
  lastOutput?: DataEntity;
  /** 是否因 goal 达成而结束 */
  goalReached: boolean;
}

/**
 * 驱动 EFSM 状态机
 * @throws 当无可用 transition 且 goal 未达成时抛出 NoTransitionError
 * @throws 当 executeAnchor 失败时（已回退到上一快照）重新抛出原始错误
 */
export async function driveEFSM(deps: DriveEFSMDeps): Promise<DriveEFSMResult> {
  const { efsm, repository, snapshots, executeAnchor, onAnchorExecuted } = deps;

  let currentId = efsm.start;
  let lastContext: AnchorContext | undefined;
  let lastOutput: DataEntity | undefined;
  const visited = new Set<string>();
  const maxIterations = efsm.anchors.length * 4 + 16; // 安全上限，防止环

  for (let i = 0; i < maxIterations; i++) {
    const anchor = efsm.anchors.find((a) => a.id === currentId);
    if (!anchor) {
      throw new Error(`EFSM driver: anchor "${currentId}" not found in definition`);
    }

    if (visited.has(currentId)) {
      throw new Error(`EFSM driver: detected cycle at anchor "${currentId}"`);
    }
    visited.add(currentId);

    // 1. 执行当前锚点
    try {
      lastContext = await executeAnchor(anchor);
    } catch (error) {
      // P2：回退到上一快照并重新抛出；P6 将在此 replan
      const prev = snapshots[snapshots.length - 1];
      if (prev) {
        repository.restore(prev.entities);
      }
      throw error;
    }

    lastOutput = lastContext.getOutput();
    onAnchorExecuted?.(anchor.id, repository.getAll());

    // 2. 检查 goal
    if (efsm.goal.evaluate(repository.getAll())) {
      return { lastContext, lastOutput, goalReached: true };
    }

    // 3. 选 transition：首个 guard 通过的（主路径 guard 失败 → 自动尝试候选绕行）
    const outgoing = efsm.transitions.filter((t) => t.from === currentId);
    if (outgoing.length === 0) {
      // 无出边但 goal 未达成：结束（终端锚点但 goal 条件不满足）
      return { lastContext, lastOutput, goalReached: false };
    }

    const chosen = await pickTransition(outgoing, lastContext);
    if (!chosen) {
      throw new Error(
        `EFSM driver: no transition from "${currentId}" has a passing guard`,
      );
    }

    // 4. 执行 transition action，前进
    if (chosen.action) {
      await chosen.action(lastContext);
    }
    currentId = chosen.to;
  }

  throw new Error('EFSM driver: exceeded max iterations without reaching goal');
}

/**
 * 从出边中选择首个 guard 通过的 transition
 * - 无 guard 视为通过
 * - guard 失败则尝试下一个（候选绕行）
 */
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
