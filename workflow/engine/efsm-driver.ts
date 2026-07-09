/**
 * EFSM 状态机驱动器（理念 1：状态锚点流转；理念 6：失败回退 + 备用路径；理念 14：操作在转换中）
 *
 * driveEFSM 按 transitions + guard 驱动锚点流转（完全 transition-driven）：
 * 1. 进入当前锚点（仅作为状态检查点，由 createContext 构造空 AnchorContext）
 * 2. 查找进入当前锚点的 transition（incoming）
 * 3. 执行 incoming transition.action（承载 LLM 调用、工具执行、输出生成 —— 理念 14）
 * 4. 检查 goal 是否满足
 * 5. 选择首个 guard 通过的出边 transition
 * 6. 执行 outgoing transition.action（仅做状态跳转，真正的执行已在 incoming 完成）
 * 7. 前进到 transition.to，循环直到 goal 满足
 *
 * 失败处理（理念 6）：
 * - createContext 或 transition.action 抛错 → 回退到上一快照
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
  Transition,
} from '../../src/core/anchor/types.js';

/** driveEFSM 依赖（由 WorkflowEngine 注入） */
export interface DriveEFSMDeps {
  efsm: EFSMDefinition;
  repository: EntityRepository;
  snapshots: Snapshot[];
  /**
   * 创建 AnchorContext 的工厂函数（理念 14：锚点仅作状态检查点）
   * 实际执行由 transition.action 完成
   */
  createContext?: (anchor: Anchor, transition?: Transition) => Promise<AnchorContext> | AnchorContext;
  /** 当前锚点完成（incoming action 已执行）后回调，用于快照持久化 */
  onAnchorExecuted?: (anchorId: string, entities: DataEntity[]) => void | Promise<void>;
  /**
   * 失败时生成备用子 EFSM（理念 6）；返回 null 表示无备用路径
   * failureReason 携带失败原因（如验证失败的具体错误信息），供 replan 增强 prompt
   */
  onFailureReplan?: (failed: Anchor, failureReason?: string) => Promise<EFSMDefinition | null>;
  /**
   * 状态验证器（理念 15）
   * 在锚点进入并执行 action 后，对 AnchorContext 进行状态验证
   * 验证失败时触发回退 + 备用路径（理念 6）
   */
  verifyAnchor?: (
    verifierNames: string[],
    ctx: AnchorContext,
  ) => Promise<{ valid: boolean; reason?: string }>;
  /** 同一锚点最大重试次数（默认 1） */
  maxRetriesPerAnchor?: number;
  /**
   * 锚点状态变更回调（用于 Dashboard 可视化）
   * 在锚点进入、完成、失败、备用路径时调用
   */
  onStatusChange?: (
    anchorId: string,
    status: 'active' | 'done' | 'failed' | 'alternate',
    verificationResult?: { valid: boolean; reason?: string },
  ) => void;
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
 * 默认空 AnchorContext（仅当调用方未提供 createContext 时兜底使用）
 * 实际生产中由 WorkflowEngine 通过 AnchorContextImpl 注入
 */
function createDefaultContext(anchor: Anchor): AnchorContext {
  const emptyEntity: DataEntity = {
    id: `default-${anchor.id}`,
    type: 'user_input',
    content: '',
    provenance: { anchorId: anchor.id, llm: false },
    verified: false,
    dependencies: [],
    createdAt: Date.now(),
    summary: '',
  };
  return {
    anchor,
    sessionId: '',
    entities: [],
    inputs: [],
    intermediate: [],
    userEntity: emptyEntity,
    systemStanceEntity: emptyEntity,
    roundCount: 0,
    addIntermediate: () => {},
    setOutput: () => {},
    getInputEntities: () => [],
    getIntermediateEntities: () => [],
    getOutput: () => undefined,
    incrementRound: () => {},
    resetOutput: () => {},
    addEntity: () => {},
  };
}

/**
 * 失败处理：回退到上一快照，尝试备用路径；返回是否已切到备用路径及新的 currentId
 */
async function handleFailure(
  anchor: Anchor,
  error: unknown,
  ctx: FailureContext,
): Promise<{ handled: boolean; newCurrentId?: string }> {
  const {
    snapshots,
    repository,
    retryCount,
    failedIds,
    onFailureReplan,
    maxRetriesPerAnchor,
    workingAnchors,
    workingTransitions,
  } = ctx;

  // 失败回退到上一快照
  const prev = snapshots[snapshots.length - 1];
  if (prev) {
    repository.restore(prev.entities);
  }

  // 尝试备用路径（理念 6）
  // 将失败原因（如状态验证失败的具体错误）传递给 onFailureReplan，
  // 使 replanner 能感知失败原因并尝试不同的方法
  const failureReason = error instanceof Error ? error.message : String(error);
  const attempts = (retryCount.get(anchor.id) ?? 0) + 1;
  retryCount.set(anchor.id, attempts);
  if (onFailureReplan && attempts <= maxRetriesPerAnchor) {
    const altSub = await onFailureReplan(anchor, failureReason).catch(() => null);
    if (altSub && altSub.anchors.length > 0) {
      const spliced = spliceAlternate(workingAnchors, workingTransitions, anchor.id, altSub);
      if (spliced) {
        failedIds.add(anchor.id);
        return { handled: true, newCurrentId: altSub.start };
      }
    }
  }

  // 无备用路径或重试耗尽：重新抛出
  throw error;
}

interface FailureContext {
  snapshots: Snapshot[];
  repository: EntityRepository;
  retryCount: Map<string, number>;
  failedIds: Set<string>;
  onFailureReplan?: (failed: Anchor, failureReason?: string) => Promise<EFSMDefinition | null>;
  maxRetriesPerAnchor: number;
  workingAnchors: Anchor[];
  workingTransitions: EFSMDefinition['transitions'];
}

/**
 * 驱动 EFSM 状态机
 */
export async function driveEFSM(deps: DriveEFSMDeps): Promise<DriveEFSMResult> {
  const {
    efsm,
    repository,
    snapshots,
    createContext,
    onAnchorExecuted,
    onFailureReplan,
    verifyAnchor,
    maxRetriesPerAnchor = 1,
    onStatusChange,
  } = deps;

  // 流程展示：导入 FlowDisplay（lazy import 避免循环依赖）
  const { showConcept, showPhase } = await import('../../src/core/flow-display.js');

  // 可变工作集（支持 splice 备用路径）
  const workingAnchors: Anchor[] = [...efsm.anchors];
  const workingTransitions: EFSMDefinition['transitions'] = [...efsm.transitions];
  const failedIds = new Set<string>();
  const retryCount = new Map<string, number>();

  let currentId = efsm.start;
  let lastContext: AnchorContext | undefined;
  let lastOutput: DataEntity | undefined;
  let usedAlternatePath = false;
  let iterations = 0;
  const maxIterations = workingAnchors.length * 6 + 32;

  const failureCtx: FailureContext = {
    snapshots,
    repository,
    retryCount,
    failedIds,
    onFailureReplan,
    maxRetriesPerAnchor,
    workingAnchors,
    workingTransitions,
  };

  // driveEFSM 启动：进入 EFSM 主循环
  showPhase('start', 'EFSM 状态机开始流转', `起点 = ${efsm.start}`, [
    `工作锚点数: ${workingAnchors.length}`,
    `工作转换数: ${workingTransitions.length}`,
    `目标: ${efsm.goal.description || '(自定义 goal 评估器)'}`,
  ]);

  while (iterations++ < maxIterations) {
    const anchor = workingAnchors.find((a) => a.id === currentId);
    if (!anchor) {
      throw new Error(`EFSM driver: anchor "${currentId}" not found`);
    }

    // 1. 查找进入当前锚点的 transition（incoming）
    const incomingTransition = workingTransitions.find((t) => t.to === currentId);

    // 理念 10 + 14：每个锚点维护 user_entity + system_stance_entity
    // 锚点本身只描述状态，进入时构造空的 AnchorContext（仅状态检查点）
    // eslint-disable-next-line no-console
    showConcept(10, 'progress', [
      `进入锚点: ${anchor.id} (${anchor.name})`,
      `outputEntity 类型: ${anchor.outputEntity.type}`,
      `availableTools: [${(anchor.outputEntity as any).availableTools?.join(', ') || '全部'}]`,
    ], `${anchor.name} — 锚点进入`);
    onStatusChange?.(currentId, 'active');

    // 2. 创建空的 AnchorContext（仅作为状态检查点；理念 14：锚点不执行任务操作）
    try {
      lastContext = createContext
        ? await createContext(anchor, incomingTransition)
        : createDefaultContext(anchor);
    } catch (error) {
      // 理念 6：createContext 失败 → 回退 + 备用路径
      // eslint-disable-next-line no-console
      showConcept(6, 'rollback', [
        `createContext 在锚点 ${anchor.id} 抛错: ${(error as Error).message}`,
        '回退到上一快照 + 触发 onFailureReplan 备用路径',
      ], '失败回退');
      const r = await handleFailure(anchor, error, failureCtx);
      if (r.handled && r.newCurrentId) {
        currentId = r.newCurrentId;
        usedAlternatePath = true;
        // eslint-disable-next-line no-console
        showConcept(6, 'alternate', [
          `splice 备用子 EFSM 完成，新 currentId = ${currentId}`,
        ], '备用路径生效');
        continue;
      }
      // handleFailure 在无备用路径时会重新抛出，理论上不会到这里
      throw error;
    }

    // v1.2 修复：起始锚点（无 incoming）也需要执行 inner loop 产出 output，
    // 否则 outgoing guard 永远失败。规则：
    //   - 有 incoming：incoming action 跑 inner loop
    //   - 无 incoming（起始锚点）：找该锚点的第一个 outgoing transition，
    //     用它的 action 跑 inner loop（transition.action 已设计为幂等）
    let activeTransition = incomingTransition;
    if (!activeTransition) {
      const firstOutgoing = workingTransitions.find((t) => t.from === currentId);
      if (firstOutgoing) {
        activeTransition = firstOutgoing;
      }
    }
    if (activeTransition) {
      try {
        // eslint-disable-next-line no-console
        showPhase('progress', `执行 transition ${activeTransition.from} → ${activeTransition.to}`,
          'transition.action 触发 anchorInnerLoop 6 步流程 (receive→build→compact→call→tools→emit)', [
            `transition.maxRounds = ${activeTransition.maxRounds}`,
            `availableTools = [${activeTransition.availableTools.join(', ') || '全部'}]`,
          ]);
        lastContext = await activeTransition.action(lastContext);
        // eslint-disable-next-line no-console
        showPhase('progress', `transition 完成`, `${activeTransition.from} → ${activeTransition.to} action 已返回`, [
          `output 已产出: ${lastContext.getOutput()?.type || '(fallback)'}`,
        ]);
      } catch (error) {
        // 理念 6：action 失败 → 回退 + 备用路径
        // eslint-disable-next-line no-console
        showConcept(6, 'failed', [
          `transition ${activeTransition.from} → ${activeTransition.to} 抛错: ${(error as Error).message}`,
          '回退到上一快照 + 触发 onFailureReplan',
        ], 'Action 失败');
        onStatusChange?.(currentId, 'failed');
        const r = await handleFailure(anchor, error, failureCtx);
        if (r.handled && r.newCurrentId) {
          currentId = r.newCurrentId;
          usedAlternatePath = true;
          // eslint-disable-next-line no-console
          showConcept(6, 'alternate', [
            `splice 备用子 EFSM 完成，新 currentId = ${currentId}`,
          ], '备用路径生效');
          onStatusChange?.(currentId, 'alternate');
          continue;
        }
        throw error;
      }
    }
    // v1.2 修复：更新 lastOutput（来自 action 产出的 output）
    lastOutput = lastContext.getOutput() ?? lastOutput;

    // 理念 15：状态验证
    // 在锚点进入并执行 action 后，验证当前锚点状态是否符合要求
    // 验证失败 → 回退 + 备用路径（与 action 失败相同的处理路径）
    if (verifyAnchor && activeTransition && activeTransition.verifiers.length > 0) {
      let verifyResult: { valid: boolean; reason?: string };
      try {
        verifyResult = await verifyAnchor(activeTransition.verifiers, lastContext);
      } catch (verr) {
        verifyResult = { valid: false, reason: `验证器执行异常: ${(verr as Error).message}` };
      }
      if (!verifyResult.valid) {
        // eslint-disable-next-line no-console
        showConcept(15, 'failed', [
          `锚点 "${currentId}" 状态验证失败`,
          `原因: ${verifyResult.reason || '未知'}`,
          '验证器列表: ' + activeTransition.verifiers.join(', '),
        ], '状态验证失败 → 回退 + 备用路径');
        onStatusChange?.(currentId, 'failed', verifyResult);
        const verifyError = new Error(
          `状态验证失败 [${currentId}]: ${verifyResult.reason || '未知'}`,
        );
        const r = await handleFailure(anchor, verifyError, failureCtx);
        if (r.handled && r.newCurrentId) {
          currentId = r.newCurrentId;
          usedAlternatePath = true;
          showConcept(15, 'alternate', [
            `验证失败后 splice 备用子 EFSM，新 currentId = ${currentId}`,
          ], '备用路径生效');
          onStatusChange?.(currentId, 'alternate');
          continue;
        }
        throw verifyError;
      }
      // 验证通过
      showConcept(15, 'done', [
        `锚点 "${currentId}" 状态验证通过`,
        `验证器: ${activeTransition.verifiers.join(', ')}`,
      ], '状态验证');
      onStatusChange?.(currentId, 'done', verifyResult);
    }

    await Promise.resolve(onAnchorExecuted?.(anchor.id, repository.getAll()));

    // 5. 检查 goal
    const goalReached = await Promise.resolve(efsm.goal.evaluate(repository.getAll()));
    if (goalReached) {
      // eslint-disable-next-line no-console
      showPhase('done', 'goal 已达成', `在锚点 ${anchor.id} 终止，driveEFSM 即将返回`, [
        `lastOutput: ${lastOutput?.type} (id=${lastOutput?.id})`,
        `usedAlternatePath: ${usedAlternatePath}`,
      ]);
      return { lastContext, lastOutput, goalReached: true, usedAlternatePath };
    }

    // 6. 选 outgoing transition
    const outgoing = workingTransitions.filter(
      (t) => t.from === currentId && !failedIds.has(t.to),
    );
    if (outgoing.length === 0) {
      return { lastContext, lastOutput, goalReached: false, usedAlternatePath };
    }

    // v1.2 修复：跨锚点 guard 评估
    // 锚点的 outgoing guard 通常依赖前一个锚点的 output（如 "ctx.getOutput() exists"）。
    // createContext 每次创建新 ctx（output 字段为空），但语义上前一个锚点的 output
    // 已经存在。这里用一个 wrapper 让 guard 评估时能看到 lastOutput，而不影响
    // 实际 ctx（避免污染 action 的 setOutput 副作用）。
    let guardCtx = lastContext!;
    if (lastOutput && !guardCtx.getOutput()) {
      const realCtx = guardCtx;
      const wrapper: AnchorContext = Object.create(realCtx);
      wrapper.getOutput = () => lastOutput;
      guardCtx = wrapper;
    }
    const chosen = await pickTransition(outgoing, guardCtx);
    if (!chosen) {
      throw new Error(
        `EFSM driver: no transition from "${currentId}" has a passing guard`,
      );
    }

    // outgoing transition 的 action 已被 incoming 阶段执行过（该 action 跑 inner loop
    // 并产出 output），此处不再重复调用。直接推进 currentId 到下一个锚点。
    // 但若 action 仍被调用了（如 placeholder 工厂或 splice 后的占位 action），
    // 仍需调一次以触发可能的副作用（实际上 createTransitionActionFactory 设计为幂等）。
    try {
      lastContext = await chosen.action(lastContext);
    } catch (error) {
      const r = await handleFailure(anchor, error, failureCtx);
      if (r.handled && r.newCurrentId) {
        currentId = r.newCurrentId;
        usedAlternatePath = true;
        continue;
      }
      throw error;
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
        action: async (ctx) => ctx,
        promptTemplate: '',
        availableTools: [],
        maxRounds: 10,
        verifiers: [],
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
