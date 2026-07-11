/**
 * EFSM 状态机驱动器（理念 1：状态锚点流转；理念 6：失败回退 + 备用路径；理念 14：操作在转换中）
 *
 * driveEFSM 按 transitions + guard 驱动锚点流转（理念14：路径是转换的主体）：
 * 1. 进入当前锚点（仅作为状态检查点，不执行任务操作）
 * 2. 检查 goal 是否满足（在任何 action 之前——可能上一转换已满足 goal）
 * 3. 选择首个 guard 通过的出边 transition（起始锚点无 lastContext 时跳过 guard）
 * 4. 创建目标锚点的 AnchorContext
 * 5. 执行 transition.action（承载 LLM 调用、工具执行、输出生成 —— 操作在转换中完成）
 * 6. 验证目标锚点状态（理念 15）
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
  SystemState,
  EntityRepository,
  Transition,
} from '../../src/core/anchor/types.js';

/** driveEFSM 依赖（由 WorkflowEngine 注入） */
export interface DriveEFSMDeps {
  efsm: EFSMDefinition;
  repository: EntityRepository;
  snapshots: Snapshot[];
  /**
   * 创建 AnchorContext 的工厂函数（理念 14：操作在转换中）
   * 为目标锚点构造 context，供 transition.action 使用
   * transition 参数供调用方判断来源（如 lastFinalOutput 注入条件）
   */
  createContext?: (anchor: Anchor, transition?: Transition) => Promise<AnchorContext> | AnchorContext;
  /** 目标锚点完成（transition action 已执行）后回调，用于快照持久化 */
  onAnchorExecuted?: (anchorId: string, entities: DataEntity[]) => void | Promise<void>;
  /**
   * 失败时生成备用子 EFSM（理念 6）；返回 null 表示无备用路径
   * failureReason 携带失败原因（如验证失败的具体错误信息），供 replan 增强 prompt
   * failedTransition 携带失败的转换（理念 14：从 transition 获取 outputEntity 需求）
   */
  onFailureReplan?: (failed: Anchor, failureReason?: string, failedTransition?: Transition) => Promise<EFSMDefinition | null>;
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
  /**
   * 是否启用状态快照（Part I Task 8）
   * @default false
   */
  enableStateSnapshot?: boolean;
  /**
   * 状态栈引用（Part I Task 8）
   */
  stateStack?: SystemState[];
  /**
   * 弹出状态栈并恢复（Part I Task 8）
   * 由 WorkflowEngine 注入
   */
  popStateFn?: (repository: EntityRepository) => boolean;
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
    getPreStanceOutput: () => undefined,
    incrementRound: () => {},
    resetOutput: () => {},
    addEntity: () => {},
  };
}

/**
 * 失败上下文（Part I Task 8：扩展以支持状态快照回退）
 */
interface FailureContext {
  snapshots: Snapshot[];
  repository: EntityRepository;
  retryCount: Map<string, number>;
  failedIds: Set<string>;
  onFailureReplan?: (failed: Anchor, failureReason?: string, failedTransition?: Transition) => Promise<EFSMDefinition | null>;
  maxRetriesPerAnchor: number;
  workingAnchors: Anchor[];
  workingTransitions: EFSMDefinition['transitions'];
  /**
   * 是否启用状态快照（Part I Task 8）
   * - 默认 false：仅回退 entities
   * - true：使用 WorkflowEngine.stateStack 完整回退
   */
  enableStateSnapshot?: boolean;
  /**
   * 状态栈引用（Part I Task 8）
   * 启用状态快照时使用
   */
  stateStack?: SystemState[];
  /**
   * 弹出状态栈并恢复（Part I Task 8）
   * 由 WorkflowEngine 注入
   */
  popStateFn?: (repository: EntityRepository) => boolean;
}

/**
 * 失败处理：回退到上一快照，尝试备用路径；返回是否已切到备用路径及新的 currentId
 */
async function handleFailure(
  anchor: Anchor,
  error: unknown,
  ctx: FailureContext,
  failedTransition?: Transition,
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
  const { enableStateSnapshot, popStateFn } = ctx;

  // 失败回退：Part I Task 8 - 启用状态快照时使用 stateStack 完整恢复
  if (enableStateSnapshot && popStateFn) {
    popStateFn(repository);
  } else {
    // 向后兼容：仅恢复 entities
    const prev = snapshots[snapshots.length - 1];
    if (prev) {
      repository.restore(prev.entities);
    }
  }

  // 尝试备用路径（理念 6）
  // 将失败原因（如状态验证失败的具体错误）传递给 onFailureReplan，
  // 使 replanner 能感知失败原因并尝试不同的方法
  // 理念 14：传递 failedTransition 使 replanner 能获取 outputEntity 需求
  const failureReason = error instanceof Error ? error.message : String(error);
  const attempts = (retryCount.get(anchor.id) ?? 0) + 1;
  retryCount.set(anchor.id, attempts);
  if (onFailureReplan && attempts <= maxRetriesPerAnchor) {
    const altSub = await onFailureReplan(anchor, failureReason, failedTransition).catch(() => null);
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
    // Part I Task 8：传递状态快照配置
    enableStateSnapshot: deps.enableStateSnapshot,
    stateStack: deps.stateStack,
    popStateFn: deps.popStateFn,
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

    // 理念 14：锚点仅作为状态检查点，不执行任务操作
    // 进入锚点时只做状态检查（goal 评估），操作由 outgoing transition 承载
    // eslint-disable-next-line no-console
    showConcept(10, 'progress', [
      `进入锚点(状态检查点): ${anchor.id} (${anchor.name})`,
      `inputEntities 类型: ${anchor.inputEntities.map((e) => e.type).join(', ') || '(无)'}`,
    ], `${anchor.name} — 锚点进入（理念14：锚点不执行操作）`);
    onStatusChange?.(currentId, 'active');

    // 1. 检查 goal（在任何 action 之前——可能上一转换已满足 goal）
    const goalReached = await Promise.resolve(efsm.goal.evaluate(repository.getAll()));
    if (goalReached) {
      // eslint-disable-next-line no-console
      showPhase('done', 'goal 已达成', `在锚点 ${anchor.id} 终止，driveEFSM 即将返回`, [
        `lastOutput: ${lastOutput?.type} (id=${lastOutput?.id})`,
        `usedAlternatePath: ${usedAlternatePath}`,
      ]);
      return { lastContext: lastContext!, lastOutput, goalReached: true, usedAlternatePath };
    }

    // 2. 选 outgoing transition（理念 14：路径是转换的主体）
    const outgoing = workingTransitions.filter(
      (t) => t.from === currentId && !failedIds.has(t.to),
    );
    if (outgoing.length === 0) {
      return { lastContext: lastContext!, lastOutput, goalReached: false, usedAlternatePath };
    }

    // 起始锚点（无 lastContext）用空 context 评估 guard
    // 非起始锚点用 lastContext（来自上一转换的目标 context，已有 output）评估 guard
    let chosen: Transition | undefined;
    if (!lastContext) {
      // 起始锚点：用空 context 评估 guard（getOutput 返回 undefined）
      // assembleEFSM 为起始锚点的 outgoing guard 设为 always-true，
      // 因为起始锚点是状态检查点，无 output 可检查
      const startGuardCtx = createDefaultContext(anchor);
      chosen = await pickTransition(outgoing, startGuardCtx);
    } else {
      // guard 评估：lastContext 已有 output（由上一转换的 action 产出）
      // 若 lastOutput 存在但 lastContext.getOutput() 为空（context 切换边界），
      // 用 wrapper 让 guard 能看到 lastOutput
      let guardCtx = lastContext;
      if (lastOutput && !guardCtx.getOutput()) {
        const realCtx = guardCtx;
        const wrapper: AnchorContext = Object.create(realCtx);
        wrapper.getOutput = () => lastOutput;
        guardCtx = wrapper;
      }
      chosen = await pickTransition(outgoing, guardCtx);
    }
    if (!chosen) {
      throw new Error(
        `EFSM driver: no transition from "${currentId}" has a passing guard`,
      );
    }

    // 3. 创建目标锚点的 AnchorContext（操作在转换中用目标 context 执行）
    const destAnchor = workingAnchors.find((a) => a.id === chosen!.to);
    if (!destAnchor) {
      throw new Error(`EFSM driver: destination anchor "${chosen!.to}" not found`);
    }

    let destCtx: AnchorContext;
    try {
      destCtx = createContext
        ? await createContext(destAnchor, chosen)
        : createDefaultContext(destAnchor);
    } catch (error) {
      // 理念 6：createContext 失败 → 回退 + 备用路径
      // eslint-disable-next-line no-console
      showConcept(6, 'rollback', [
        `createContext 在目标锚点 ${destAnchor.id} 抛错: ${(error as Error).message}`,
        '回退到上一快照 + 触发 onFailureReplan 备用路径',
      ], '失败回退');
      const r = await handleFailure(destAnchor, error, failureCtx, chosen);
      if (r.handled && r.newCurrentId) {
        currentId = r.newCurrentId;
        usedAlternatePath = true;
        // eslint-disable-next-line no-console
        showConcept(6, 'alternate', [
          `splice 备用子 EFSM 完成，新 currentId = ${currentId}`,
        ], '备用路径生效');
        continue;
      }
      throw error;
    }

    // 4. 执行 transition.action（理念 14：操作在转换中进行，用目标锚点 context）
    //    action 跑 anchorInnerLoop 6 步流程，产出 output（provenance = 目标锚点 id）
    try {
      // eslint-disable-next-line no-console
      showPhase('progress', `执行 transition ${chosen.from} → ${chosen.to}`,
        'transition.action 触发 anchorInnerLoop 6 步流程 (receive→build→compact→call→tools→emit)', [
          `transition.maxRounds = ${chosen.maxRounds}`,
          `availableTools = [${chosen.availableTools.join(', ') || '全部'}]`,
        ]);
      destCtx = await chosen.action(destCtx);
      // eslint-disable-next-line no-console
      showPhase('progress', `transition 完成`, `${chosen.from} → ${chosen.to} action 已返回`, [
        `output 已产出: ${destCtx.getOutput()?.type || '(fallback)'}`,
      ]);
    } catch (error) {
      // 理念 6：action 失败 → 回退 + 备用路径
      // eslint-disable-next-line no-console
      showConcept(6, 'failed', [
        `transition ${chosen.from} → ${chosen.to} 抛错: ${(error as Error).message}`,
        '回退到上一快照 + 触发 onFailureReplan',
      ], 'Action 失败');
      onStatusChange?.(chosen.to, 'failed');
      const r = await handleFailure(destAnchor, error, failureCtx, chosen);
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

    lastOutput = destCtx.getOutput() ?? lastOutput;
    lastContext = destCtx;

    // 5. 验证目标锚点状态（理念 15）
    if (verifyAnchor && chosen.verifiers.length > 0) {
      let verifyResult: { valid: boolean; reason?: string };
      try {
        verifyResult = await verifyAnchor(chosen.verifiers, destCtx);
      } catch (verr) {
        verifyResult = { valid: false, reason: `验证器执行异常: ${(verr as Error).message}` };
      }
      if (!verifyResult.valid) {
        // eslint-disable-next-line no-console
        showConcept(15, 'failed', [
          `目标锚点 "${chosen.to}" 状态验证失败`,
          `原因: ${verifyResult.reason || '未知'}`,
          '验证器列表: ' + chosen.verifiers.join(', '),
        ], '状态验证失败 → 回退 + 备用路径');
        onStatusChange?.(chosen.to, 'failed', verifyResult);
        const verifyError = new Error(
          `状态验证失败 [${chosen.to}]: ${verifyResult.reason || '未知'}`,
        );
        const r = await handleFailure(destAnchor, verifyError, failureCtx, chosen);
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
        `目标锚点 "${chosen.to}" 状态验证通过`,
        `验证器: ${chosen.verifiers.join(', ')}`,
      ], '状态验证');
      onStatusChange?.(chosen.to, 'done', verifyResult);
    }

    // 6. 目标锚点完成，快照持久化
    await Promise.resolve(onAnchorExecuted?.(destAnchor.id, repository.getAll()));

    // 7. 前进到目标锚点（下一轮循环将在目标锚点检查 goal）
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
  // 理念 14：Transition 需要 inputEntity/outputEntity（从原失败出边继承）
  const altTerminal = altSub.anchors[altSub.anchors.length - 1];
  for (const nextId of nextIds) {
    if (nextId !== failedAnchorId) {
      // 从原失败出边获取 inputEntity/outputEntity（保持路径连续性）
      const origOutgoing = failedOutgoing.find((t) => t.to === nextId);
      workingTransitions.push({
        from: altTerminal.id,
        to: nextId,
        name: `${altTerminal.id}-->${nextId} (alt)`,
        action: async (ctx) => ctx,
        inputEntity: origOutgoing?.inputEntity ?? { type: 'intermediate_data', mustExist: true, description: 'alt transition input' },
        outputEntity: origOutgoing?.outputEntity ?? { type: 'draft_output', mustExist: false, description: 'alt transition output' },
        promptTemplate: '',
        availableTools: [],
        maxRounds: 5,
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
