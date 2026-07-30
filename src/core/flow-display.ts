/**
 * 流程展示模块（FlowDisplay）
 *
 * 集中管理 14 条设计理念 + 6 步子规划流程的展示文本与发射逻辑。
 * 提供 showStep() 在执行时把"设计理念 → 代码落点 → 现场数据"映射关系呈现给观众。
 *
 * 设计：
 * - 14 条理念 + 6 步流程的描述来自 docs/基于状态锚点和数据实体的本地小模型工具调用可信框架.md
 * - 任何业务模块都可调用 emit() 触发流程展示事件
 * - 通过 SHARON_FLOW_DISPLAY 环境变量控制显示详细程度（on/off，默认 on）
 * - 事件通过 emitEvent 发送，由 TUI 渲染为带设计理念标签的卡片
 *
 * @module core/flow-display
 */

import type { FlowStepEventData } from '../types/agent.js';
import type { AgentEvent, AgentEventHandler } from '../types/agent.js';

/**
 * 14 条设计理念的结构化定义
 * 字段直接对应 docs 文档原文
 */
export const CONCEPTS = {
  1: {
    title: '状态锚点流转',
    description:
      '把工作系统的任务（包括工具调用任务和自然语言对话任务）的整体流程转化为系统的情景状态锚点从起始锚点，到中间锚点，再到结果锚点之间的状态流转。',
  },
  2: {
    title: '工作目录数据作为实体',
    description:
      '将工作系统里的工作目录数据作为实体对象，包括对任务过程中的关键中间数据进行磁盘文件系统存储，作为划分任务中间锚点的关键依据。',
  },
  3: {
    title: '锚点规划递归二分',
    description:
      '锚点规划会从起始和终止状态开始规划任务的完成路径，路径中重要的数据实体对象作为重要的情景锚点(2a)，然后再规划 (1a)→(2a) 和 (2a)→(1b) 之间的中间锚点，以此类推。',
  },
  4: {
    title: '工具强验证注册',
    description:
      '工具能力通过有限工具集实现，必须通过强验证规则才能完成工具的注册。系统能够自己创造工具，但需要通过工具注册认证才能使用。',
  },
  5: {
    title: '统一框架（无预设模板）',
    description:
      '通过情景状态的架构统一了工具调用任务和自然语言对话任务，通过架构理念设计将各类任务都统一到一种框架里，而不需要传统的预设模板。',
  },
  6: {
    title: '失败回退 + 备用路径',
    description:
      '工作任务路径执行失败后，能够进行情景状态锚点的回退，然后开始备用路径的线路规划。',
  },
  7: {
    title: 'Workflow 主体 + LLM 流式上下文',
    description:
      '整个工作流程中，工作系统是工作执行流程的主体，LLM 的使用作为流式的上下文框架在不同的位置进行流转。每个锚点进行自己的上下文设计规划。',
  },
  8: {
    title: '情景状态定义',
    description:
      '一个场景状态由输入实体、输出实体、可用工具集、最大轮次、验证器等元数据共同描述，是状态机的"节点"定义。',
  },
  9: {
    title: '情景状态锚点分析器',
    description:
      '能够分析出一个情景状态锚点中对应的数据实体对象是什么——包括 user_entity、system_stance_entity、目标回复实体等。',
  },
  10: {
    title: '锚点持有 user + system 实体',
    description:
      '每个锚点要有基本的数据实体维护：一个用户的实体、一个系统的实体（包括维护系统的立场）。',
  },
  11: {
    title: '任务路线规划器',
    description:
      '分析从现在的情景锚点的实体得到目标情景锚点所要求的实体的可实现路径——通过 produces/consumes 结构化匹配（无文本回退，所有工具必须在注册时显式声明能力）。',
  },
  12: {
    title: '路线锚点规划器',
    description:
      '从可实现路径里面找到拥有重要的实体变化以及中间实体出现的一个中间情景锚点，或者判断出不需要新增锚点。',
  },
  13: {
    title: '中间情景锚点（重要实体变化）',
    description:
      '需要出现重要的数据实体、或者重要的数据实体发生重要的变化的运行中间的情景。',
  },
  14: {
    title: '锚点描述状态，操作在 transition 中',
    description:
      '情景锚点对需要的数据实体进行要求，描述的是情景的状态，但是不在锚点中进行任务操作，而是操作都是由一个锚点到另一个锚点之间的转换中进行的。',
  },
  15: {
    title: '状态验证',
    description:
      '在每个锚点和锚点的状态转移过程后，进入新的锚点状态时，需要验证当前锚点的状态是否符合要求。如果不符合要求，需要进行状态回退，然后开始备用路径的线路规划。',
  },
} as const satisfies Record<number, { title: string; description: string }>;

/**
 * 6 步子规划流程的结构化定义
 * 来自 docs 文档 33-46 行
 */
export const SUBPLANNING_STEPS = {
  1: {
    title: '分析起始锚点 0a + 预测目标锚点 0b',
    description:
      '分析现在的场景锚点 0a、以及预测用户的输入真正完成后的场景锚点 0b（EntityParser + AnchorAnalyzer）。',
  },
  2: {
    title: '用情景状态锚点分析器分析数据实体',
    description:
      '分析 (1a)、(1b) 中分别有的数据实体。user_entity 和 system_stance_entity 是基本实体，另外因回答需要实际回复的文本，所以需要一个 draft_output 数据实体。',
  },
  3: {
    title: '用任务路线规划器规划可实现路径',
    description:
      '调用 RoutePlanner 分析从当前情景锚点实体到目标锚点所要求实体的可实现路径（基于工具 produces/consumes 结构化匹配）。',
  },
  4: {
    title: '用路线锚点规划器找中间锚点或判断不需要',
    description:
      '规划路径的一个中间情景锚点 (2a)，或者判断出不需要新增锚点。如果需要新增则进行子规划流程 (1a)→(2a)、(2a)→(1b)，以此类推。',
  },
  5: {
    title: '系统从端点开始执行已确认可行的任务',
    description:
      'driveEFSM 按 transitions + guard 驱动锚点流转，每进入一个锚点执行 4 步 inner loop：capture-input→build-and-call→execute-tools→emit-and-stance。',
  },
  6: {
    title: '模块化（LLM/上下文为通用模块）',
    description:
      '框架通过调用模块来实现功能。LLM 写为通用的工具模块（ApiModule + LlmModule），还有匹配的通用的上下文构造等模块（ContextBuilderModule + AnchorContextImpl）。',
  },
} as const satisfies Record<number, { title: string; description: string }>;

/**
 * 检查流程展示是否启用
 * 通过环境变量 SHARON_FLOW_DISPLAY 控制（默认 on）
 *  - 'off' / '0' / 'false' → 关闭
 *  - 其他 / 未设置 → 开启
 */
function isFlowDisplayEnabled(): boolean {
  const v = (process.env.SHARON_FLOW_DISPLAY ?? 'on').toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/**
 * 内部事件发射器（由 WorkflowEngine 注入，避免循环依赖）
 */
let eventEmitter: ((event: AgentEvent) => void) | null = null;

/**
 * 注册事件发射器（WorkflowEngine.initialize 时调用）
 */
export function setFlowDisplayEmitter(emitter: (event: AgentEvent) => void): void {
  eventEmitter = emitter;
}

/**
 * 清除事件发射器（测试用）
 */
export function clearFlowDisplayEmitter(): void {
  eventEmitter = null;
}

/**
 * v1.4 Part III：通用扩展事件发射器
 * 由模块（verifier / context-builder 等）使用，发送非 flow_step 的扩展事件
 * （verifier_decision / efsm_progress 等）
 */
export function emitExtensionEvent(type: AgentEvent['type'], data: unknown): void {
  if (!eventEmitter) {
    if (process.env.SHARON_DEBUG) {
      console.warn('[flow-display] eventEmitter not set, event dropped:', type);
    }
    return;
  }
  try {
    eventEmitter({ type, data, timestamp: new Date() });
  } catch {
    // 发射失败不影响主流程
  }
}

/**
 * 发射 flow_step 事件
 * @param data 流程步骤数据
 */
export function emit(data: FlowStepEventData): void {
  if (!isFlowDisplayEnabled()) return;
  if (!eventEmitter) return;
  const event: AgentEvent = {
    type: 'flow_step',
    data,
    timestamp: new Date(),
  };
  try {
    eventEmitter(event);
  } catch {
    // 展示失败不影响主流程
  }
}

/**
 * 便捷函数：展示一个设计理念
 */
export function showConcept(
  conceptNum: keyof typeof CONCEPTS,
  status: FlowStepEventData['status'],
  context?: string[],
  customTitle?: string,
  customDescription?: string,
): void {
  const c = CONCEPTS[conceptNum];
  emit({
    concept: conceptNum,
    status,
    title: customTitle ?? c.title,
    description: customDescription ?? c.description,
    context,
  });
}

/**
 * 便捷函数：展示一个规划概念步骤（数字 1-6）
 * 数字 step 只代表规划概念，不代表内循环步骤
 */
export function showStep(
  stepNum: keyof typeof SUBPLANNING_STEPS,
  status: FlowStepEventData['status'],
  context?: string[],
  customTitle?: string,
  customDescription?: string,
): void {
  const s = SUBPLANNING_STEPS[stepNum];
  emit({
    step: stepNum,
    status,
    title: customTitle ?? s.title,
    description: customDescription ?? s.description,
    context,
  });
}

/**
 * 便捷函数：展示一个 4 步内循环步骤（字符串）
 * 与 showStep() 语义分离：数字=规划概念，字符串=内循环步骤
 */
export function showInnerLoopStep(
  step: 'capture-input' | 'build-and-call' | 'execute-tools' | 'emit-and-stance',
  status: FlowStepEventData['status'],
  context?: string[],
  customTitle?: string,
  customDescription?: string,
): void {
  const labels: Record<typeof step, { title: string; description: string }> = {
    'capture-input': {
      title: '捕获输入',
      description: '将用户消息添加到会话管理器并生成 user_input 数据实体',
    },
    'build-and-call': {
      title: '构建与调用',
      description: '构建上下文（per-anchor 实体选择 + token 预算）→ 检查压缩 → 调用 LLM',
    },
    'execute-tools': {
      title: '执行工具',
      description: '解析并执行工具/Skill 调用，有调用时 loop 回 build-and-call',
    },
    'emit-and-stance': {
      title: '输出与立场',
      description: '从锚点输出实体得到最终响应，应用 stance 转换',
    },
  };
  const s = labels[step];
  emit({
    step,
    status,
    title: customTitle ?? s.title,
    description: customDescription ?? s.description,
    context,
  });
}

/**
 * 通用阶段展示（不属于特定理念或步骤）
 */
export function showPhase(
  status: FlowStepEventData['status'],
  title: string,
  description: string,
  context?: string[],
): void {
  emit({ status, title, description, context });
}

/**
 * 类型导出：FlowStepEventData 从 agent.ts 透传
 */
export type { FlowStepEventData, AgentEvent, AgentEventHandler };
