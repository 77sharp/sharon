/**
 * 演示脚本：节点生成 + 路径执行 + 结构化审查 端到端（可独立运行）
 *
 * 运行：npx tsx workflow/anchor-inner-loop-e2e-demo.ts
 *
 * 演示完整流程：
 * 1. 节点生成：构造锚点 + transition（模拟 AnchorPlanner 输出）
 * 2. 路径执行：anchorInnerLoop 4 步
 * 3. PathExecutionRecorder 记录
 * 4. ExecutionReviewer 审查
 */

import type { WorkflowContext } from './types.js';
import type { AnchorContext, Anchor, DataEntity, Transition } from '../src/core/anchor/types.js';
import type { IModule, ModuleContext } from '../src/core/module-registry.js';
import { StepExecutor } from './index.js';
import { anchorInnerLoop } from './workflows/anchor-inner-loop.js';
import { PathExecutionRecorderModule } from '../src/core/modules/path-execution-recorder-module.js';
import { ExecutionReviewerModule } from '../src/core/modules/execution-reviewer-module.js';
import { deriveAnchorRequirement } from '../src/core/anchor/execution-types.js';

async function main(): Promise<void> {
  // 构造锚点 + transition（模拟 AnchorPlanner 输出）
  const anchor: Anchor = {
    id: 'a-end',
    name: 'FinalOutputAnchor',
    inputEntities: [{ type: 'final_output', mustExist: true, description: '最终答案实体' }],
  };
  const transition: Transition = {
    from: 'a-start',
    to: 'a-end',
    name: 'generate-final-output',
    action: async (ctx: AnchorContext) => ctx,
    inputEntity: { type: 'user_input', mustExist: true, description: '用户问题' },
    outputEntity: { type: 'final_output', mustExist: true, description: '生成的最终答案' },
    promptTemplate: '请回答用户问题',
    availableTools: [],
    maxRounds: 3,
    verifiers: [],
  };

  // 构造 AnchorContext
  const intermediate: DataEntity[] = [];
  const inputs: DataEntity[] = [];
  const user: DataEntity = {
    id: 'u-1', type: 'user_input', content: '什么是光合作用？',
    provenance: { anchorId: 'a-end' }, verified: false, dependencies: [],
    createdAt: Date.now(), summary: 'User input: 什么是光合作用？',
  };
  const stance: DataEntity = {
    id: 's-1', type: 'system_stance', content: { tone: 'friendly' },
    provenance: { anchorId: 'a-end' }, verified: false, dependencies: [],
    createdAt: Date.now(), summary: 'System stance',
  };
  const actxStorage: Record<string, unknown> = {
    anchor, sessionId: 'demo-session', entities: [], inputs, intermediate,
    userEntity: user, systemStanceEntity: stance, roundCount: 0,
    addIntermediate: (e: DataEntity) => { intermediate.push(e); },
    setOutput: (e: DataEntity) => { actxStorage.output = e; },
    getInputEntities: () => inputs,
    getIntermediateEntities: () => intermediate,
    getOutput: () => actxStorage.output,
    getPreStanceOutput: () => actxStorage.preStanceOutput ?? actxStorage.output,
    incrementRound: () => { actxStorage.roundCount = (actxStorage.roundCount as number) + 1; },
    resetOutput: () => { actxStorage.output = undefined; },
    addEntity: (e: DataEntity) => { intermediate.push(e); },
  };
  const actx = actxStorage as unknown as AnchorContext;

  // 注册 modules
  const recorder = new PathExecutionRecorderModule();
  const reviewer = new ExecutionReviewerModule();
  const reg = new Map<string, IModule>();
  reg.set(recorder.name, recorder);
  reg.set(reviewer.name, reviewer);
  const moduleContext: ModuleContext = {
    getModule: <T extends IModule>(n: string): T | undefined => reg.get(n) as T | undefined,
    hasModule: (n: string) => reg.has(n),
    config: { workspaceDir: '/tmp' },
  };
  await recorder.initialize(moduleContext);
  await reviewer.initialize(moduleContext);
  recorder.startSession('demo-session-1');

  const modules = new Map<string, unknown>();
  modules.set('prompt', { name: 'prompt' });
  modules.set('context', { name: 'context', buildForAnchor: async () => ({ system: 'You are a helpful assistant.', messages: [{ role: 'user', content: '什么是光合作用？' }] }) });
  modules.set('api', { name: 'api', getClient: () => ({ chat: async () => ({ choices: [{ index: 0, message: { role: 'assistant', content: '光合作用是植物利用光能将二氧化碳和水转化为葡萄糖的过程。' }, finishReason: 'stop' }] }) }) });
  const sessionMessages: unknown[] = [];
  modules.set('session', { name: 'session', getManager: () => ({ addMessage: (m: unknown) => { sessionMessages.push(m); }, id: 'demo-session', getMessages: () => sessionMessages }) });
  modules.set('stance', { name: 'stance', apply: async (o: DataEntity) => ({ ...o, type: 'final_output', summary: `Final: ${o.summary || 'output'}` }) });
  modules.set('tools', { name: 'tools', getManager: () => ({ execute: async () => ({ success: true, data: 'tool result' }), toApiFormat: () => [], get: () => undefined, getAll: () => [] }) });
  modules.set('path-execution-recorder', recorder);
  modules.set('execution-reviewer', reviewer);

  const ctx = {
    userInput: '什么是光合作用？',
    messages: [], sessionMessages: [], finalResponse: null,
    roundCount: 0, maxRounds: 5, hasToolCalls: false, isStreaming: false,
    abortSignal: undefined, anchorContext: actx, transition,
    getModule: ((n: string) => modules.get(n)) as WorkflowContext['getModule'],
    snapshots: [],
    entityRepository: { _sharedToolCallHistory: new Map(), _sharedToolCallCount: new Map() } as unknown as WorkflowContext['entityRepository'],
    model: 'test-model', maxTokens: 4096, temperature: 0.7,
    basePrompt: 'You are a helpful assistant.', workspaceDir: '',
    toolTimeout: 30000, toolMaxRetries: 0, memoryEnabled: false,
    executionLog: [], checkpoints: [], metadata: {},
    emit: () => {},
  } as unknown as WorkflowContext;

  console.log('═══════════════════════════════════════════════════════');
  console.log('  端到端演示：节点生成 + 路径执行 + 结构化审查');
  console.log('═══════════════════════════════════════════════════════');
  console.log();

  console.log('【1/4】节点生成（模拟 AnchorPlanner 输出）');
  console.log('  - 锚点:', anchor.id, anchor.name);
  console.log('  - Transition:', transition.from, '→', transition.to, '(', transition.name, ')');
  console.log('  - maxRounds:', transition.maxRounds);
  console.log();

  console.log('【2/4】路径执行：anchorInnerLoop 4 步');
  const executor = new StepExecutor();
  const startTs = Date.now();
  await executor.execute(anchorInnerLoop, ctx);
  const durationMs = Date.now() - startTs;
  console.log(`  ✓ 4 步执行完成，耗时 ${durationMs}ms`);
  console.log('  - executionLog entries:', ctx.executionLog.length);
  console.log('  - executionLog 步骤名:', Array.from(new Set(ctx.executionLog.map((e) => e.step))).join(' / '));
  console.log();

  console.log('【3/4】PathExecutionRecorder 记录');
  const records = recorder.getRecords();
  console.log(`  ✓ 记录数: ${records.length}`);
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    console.log(`  --- Record ${i + 1} ---`);
    console.log(`  recordId: ${r.recordId}`);
    console.log(`  transition: ${r.transition.from} → ${r.transition.to}`);
    console.log(`  llmExchanges: ${r.llmExchanges.length} 条`);
    for (let j = 0; j < r.llmExchanges.length; j++) {
      const ex = r.llmExchanges[j];
      console.log(`    [${j + 1}] round=${ex.round} finishReason=${ex.output.finishReason} refusal=${ex.meta.refusalDetected}`);
      console.log(`        input: ${ex.input.contextMessages.length} messages, ${ex.input.toolsOffered.length} tools`);
      console.log(`        output: "${ex.output.rawContent.slice(0, 60)}${ex.output.rawContent.length > 60 ? '...' : ''}"`);
      console.log(`        tokens: prompt=${ex.meta.tokenUsage.prompt} completion=${ex.meta.tokenUsage.completion}`);
    }
    console.log(`  toolExecutions: ${r.toolExecutions.length} 条`);
    for (let j = 0; j < r.toolExecutions.length; j++) {
      const t = r.toolExecutions[j];
      console.log(`    [${j + 1}] ${t.toolName} success=${t.success} duration=${t.durationMs}ms`);
    }
    console.log(`  entityChanges: ${r.entityChanges.length} 条`);
    for (let j = 0; j < r.entityChanges.length; j++) {
      const c = r.entityChanges[j];
      console.log(`    [${j + 1}] ${c.changeType} ${c.entityType} (${c.entityId})`);
    }
    console.log(`  metrics:`);
    console.log(`    totalRounds: ${r.metrics.totalRounds}`);
    console.log(`    totalTokens: prompt=${r.metrics.totalTokens.prompt} completion=${r.metrics.totalTokens.completion}`);
    console.log(`    llmRefusalCount: ${r.metrics.llmRefusalCount}`);
    console.log(`    llmEmptyResponseCount: ${r.metrics.llmEmptyResponseCount}`);
    console.log(`    toolFailureCount: ${r.metrics.toolFailureCount} (rate=${(r.metrics.toolFailureRate * 100).toFixed(0)}%)`);
    console.log(`    confidence: ${r.metrics.confidence.toFixed(2)}`);
  }
  console.log();

  console.log('【4/4】ExecutionReviewer 审查');
  const requirement = deriveAnchorRequirement(anchor);
  console.log(`  - 目标锚点: ${requirement.anchorName}`);
  console.log(`  - 必填实体: ${requirement.requiredEntities.map((e) => `${e.type}${e.mustExist ? '*' : ''}`).join(', ')}`);
  console.log(`  - 质量约束: maxRefusal=${requirement.qualityConstraints?.maxLLMRefusalCount}, maxFailureRate=${requirement.qualityConstraints?.maxToolFailureRate}, minConfidence=${requirement.qualityConstraints?.minConfidence}`);
  const report = await reviewer.review(records[0], requirement);
  console.log();
  console.log(`  ✓ VerifierReport:`);
  console.log(`    overall: ${report.overall.toUpperCase()}`);
  console.log(`    confidence: ${report.confidence.toFixed(2)}`);
  console.log(`    suggestedAction: ${report.suggestedAction}`);
  console.log(`    summary: ${report.summary}`);
  console.log();
  console.log(`    分维度审查:`);
  for (const check of report.dimensionalChecks) {
    const icon = check.status === 'pass' ? '✓' : (check.status === 'fail' ? '✗' : (check.status === 'warn' ? '⚠' : '○'));
    console.log(`    ${icon} ${check.dimension.padEnd(20)} status=${check.status.padEnd(5)} score=${check.score.toFixed(2)} evidence="${check.evidence.slice(0, 80)}"`);
  }
  console.log();
  console.log('═══════════════════════════════════════════════════════');
  console.log('  ✓ 端到端流程完成');
  console.log('═══════════════════════════════════════════════════════');
}

main().catch((e: unknown) => {
  console.error('演示失败:', e);
  process.exit(1);
});
