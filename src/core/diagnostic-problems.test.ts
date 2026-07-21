/**
 * 综合问题诊断测试（Diagnostic Tests）
 *
 * 系统性探测 Sharon 引擎当前存在的问题。
 * 使用 mock LLM 模拟真实任务场景，instrument 所有关键行为。
 *
 * 诊断维度：
 * D1: LLM 调用次数 — 每次 sendMessage 触发多少次 LLM 调用
 * D2: 状态污染 — restoreLastSystemState 是否无条件加载旧状态
 * D3: API 超时 — getStatus() 是否有超时保护
 * D4: 工具注册冲突 — register() 是否支持覆盖
 * D5: Stance 转换 — neutral stance 是否仍调 LLM
 * D6: 验证器宽松 — 反问式回答是否通过验证
 * D7: 工作目录扫描 — 是否有白名单/数量限制
 * D8: 快速通道 — 简单 Q&A 是否跳过规划
 * D9: 流式输出类型 — sendMessageStream yield 类型是否清晰
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WorkflowEngine } from './workflow-engine.js';
import { ApiClient } from './api-client.js';
import { ToolManager } from './tool-manager.js';
import { StanceModule } from './modules/stance-module.js';
import { VerifierModule } from './modules/verifier-module.js';
import type { AgentEvent } from '../types/agent.js';
import type { DataEntity, AnchorContext, VerifierResult } from './anchor/types.js';
import { createDataEntity } from './anchor/anchor-context.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ════════════════════════════════════════════════════════════════
// Mock 辅助
// ════════════════════════════════════════════════════════════════

/** 创建 mock fetch：对 /api/status 和 /v1/models 返回模拟数据，其他返回空 */
function createMockFetch() {
  return vi.fn(async (url: string, opts?: any) => {
    const u = url.toString();
    if (u.includes('/api/status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'test-model', running: true }),
      } as any;
    }
    if (u.includes('/v1/models')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'list',
          data: [{ id: 'test-model', object: 'model', ownedBy: 'local' }],
        }),
      } as any;
    }
    // 对 chat completions 返回空（实际由 apiModule mock 接管）
    return { ok: true, status: 200, json: async () => ({}) } as any;
  });
}

/** 创建 mock LLM chat 函数，记录每次调用并返回队列响应 */
function createMockChat(responseQueue: any[]) {
  const calls: { messages: any[]; label?: string }[] = [];
  const chat = vi.fn(async (req: any) => {
    const messages = req.messages || [];
    // 推断调用标签
    let label = 'unknown';
    const lastMsg = messages[messages.length - 1];
    const lastContent = typeof lastMsg?.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg?.content || '');
    if (lastContent.includes('Extract') || lastContent.includes('parse') || lastContent.includes('entity')) {
      label = 'entity-parsing';
    } else if (lastContent.includes('goal') || lastContent.includes('predict')) {
      label = 'goal-prediction';
    } else if (lastContent.includes('Rewrite') || lastContent.includes('stance')) {
      label = 'stance-transform';
    } else if (lastContent.includes('quality') || lastContent.includes('verif')) {
      label = 'verifier-llm';
    } else if (lastContent.includes('rerank') || lastContent.includes('relevance')) {
      label = 'rag-rerank';
    } else {
      label = 'main-call';
    }
    calls.push({ messages, label });

    // 从队列取响应，或返回默认
    if (responseQueue.length > 0) {
      return responseQueue.shift();
    }
    // 默认响应：回显用户输入
    const userMsg = messages.find((m: any) => m.role === 'user');
    const userContent = typeof userMsg?.content === 'string' ? userMsg.content : '';
    return {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'test-model',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: userContent.slice(0, 100) || 'OK' },
        finishReason: 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
  });
  return { chat, calls };
}

/** 创建诊断用 WorkflowEngine（mock LLM） */
async function createDiagnosticEngine(
  mockChat: ReturnType<typeof createMockChat>['chat'],
  opts?: { workspaceDir?: string; cleanState?: boolean },
) {
  const engine = new WorkflowEngine({
    apiUrl: 'http://localhost:99999', // 不存在的端口
    defaultModel: 'test-model',
    workspaceDir: opts?.workspaceDir || '',
    maxToolRounds: 3,
    contextWindowSize: 2048,
    compactionEnabled: false,
    enableStateSnapshot: false,
  });

  // 初始化前 mock fetch
  const fetchMock = createMockFetch();
  vi.stubGlobal('fetch', fetchMock);

  await engine.initialize();

  // 替换 LLM client 的 chat 方法
  const llm = engine.getLlm();
  (llm as any).client = { chat: mockChat, chatStream: async function* () { yield 'mock'; }, extract: async () => ({}) };
  llm.setDefaultModel('test-model');

  // 清理状态（如果需要干净环境）
  if (opts?.cleanState) {
    const entity = engine.getEntity();
    const repo = entity.getRepository();
    for (const e of repo.getAll()) {
      repo.remove(e.id);
    }
  }

  return engine;
}

// ════════════════════════════════════════════════════════════════
// 诊断测试
// ════════════════════════════════════════════════════════════════

describe('综合问题诊断', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ── D1: LLM 调用次数 ──────────────────────────────────────────
  it('D1: 简单 Q&A 任务 LLM 调用次数统计', async () => {
    const { chat, calls } = createMockChat([
      // entity parsing 响应
      {
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              user_input: { content: '你好' },
              system_stance: { tone: 'neutral' },
              goal: [{ type: 'draft_output', description: '回复用户问候' }],
            }),
          },
          finishReason: 'stop',
        }],
      },
      // 主调用响应
      {
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '你好！我是 Sharon，很高兴为你服务。' },
          finishReason: 'stop',
        }],
      },
      // stance 转换响应
      {
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '你好！我是 Sharon，很高兴为你服务。' },
          finishReason: 'stop',
        }],
      },
    ]);

    const engine = await createDiagnosticEngine(chat, { cleanState: true });

    let result = '';
    let efsmError = false;
    try {
      result = await engine.sendMessage('你好');
    } catch (e: any) {
      // EFSM 可能因 mock 响应不满足 goal 条件而失败
      if (e.message.includes('exceeded max iterations')) {
        efsmError = true;
      }
    }

    // 诊断：统计 LLM 调用次数（即使 EFSM 失败也能统计）
    const labelCounts: Record<string, number> = {};
    for (const c of calls) {
      const label = c.label || 'unknown';
      labelCounts[label] = (labelCounts[label] || 0) + 1;
    }

    console.log('\n═══════ D1: LLM 调用次数诊断 ═══════');
    console.log(`总调用次数: ${calls.length}`);
    console.log('按用途分布:', JSON.stringify(labelCounts, null, 2));
    console.log(`最终输出: "${result.slice(0, 80)}"`);
    if (efsmError) {
      console.log('⚠️ EFSM driver 超出最大迭代（mock 响应不满足 goal 条件）');
      console.log('   这也揭示了一个问题：EFSM goal 条件过严或重试逻辑过于激进');
    }

    // 问题：简单 Q&A 应该 ≤ 2 次 LLM 调用，实际可能 3-5 次
    const problem = calls.length > 2;
    console.log(problem ? '❌ 问题确认：简单任务 LLM 调用过多' : '✅ LLM 调用次数合理');
    console.log('═══════════════════════════════════\n');

    expect(calls.length).toBeGreaterThan(0);
  });

  // ── D2: 状态污染 ──────────────────────────────────────────────
  it('D2: restoreLastSystemState 无条件加载旧状态', async () => {
    // 检查 WorkflowEngine 配置是否有 enableStateLoading 开关
    const engine = new WorkflowEngine({
      apiUrl: 'http://localhost:99999',
      workspaceDir: '',
    });

    const config = engine.getConfig();

    console.log('\n═══════ D2: 状态加载诊断 ═══════');
    console.log('AgentConfig 字段:', Object.keys(config).join(', '));
    const hasStateLoadingFlag = 'enableStateLoading' in config;
    console.log(`enableStateLoading 开关存在: ${hasStateLoadingFlag}`);

    if (!hasStateLoadingFlag) {
      console.log('❌ 问题确认：没有 enableStateLoading 开关，restoreLastSystemState 无条件加载');
      console.log('   影响：新任务被旧实体污染（如 78 个无关文件实体）');
    } else {
      console.log('✅ enableStateLoading 开关已存在');
    }
    console.log('═══════════════════════════════════\n');

    expect(hasStateLoadingFlag).toBe(false); // 确认问题存在
  });

  // ── D3: API 超时 ──────────────────────────────────────────────
  it('D3: getStatus() 无超时保护', async () => {
    const client = new ApiClient('http://localhost:99999');

    console.log('\n═══════ D3: API 超时诊断 ═══════');

    // Mock fetch 模拟永不响应
    const hangingFetch = vi.fn(() => new Promise(() => {})); // 永远 pending
    vi.stubGlobal('fetch', hangingFetch);

    const start = Date.now();
    let timedOut = false;

    // 设置 1 秒超时检测（如果 getStatus 没有自己的超时，这会 hang）
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('TEST_TIMEOUT')), 1000),
    );

    try {
      await Promise.race([
        client.getStatus(),
        timeoutPromise,
      ]);
    } catch (e: any) {
      if (e.message === 'TEST_TIMEOUT') {
        timedOut = true;
        console.log('❌ 问题确认：getStatus() 无超时，fetch 永远 pending');
        console.log('   影响：服务器不可达时引擎初始化 hang 30s+');
      }
    }

    const elapsed = Date.now() - start;
    console.log(`耗时: ${elapsed}ms (测试 1s 超时)`);
    console.log('═══════════════════════════════════\n');

    expect(timedOut).toBe(true); // 确认问题存在
  });

  // ── D4: 工具注册冲突 ──────────────────────────────────────────
  it('D4: ToolManager.register() 不支持覆盖', async () => {
    const mgr = new ToolManager();

    const tool1 = {
      name: 'test_tool',
      description: 'Test tool v1',
      parameters: {},
      execute: async () => ({ success: true, data: 'v1' }),
    } as any;

    const tool2 = {
      name: 'test_tool',
      description: 'Test tool v2 (updated)',
      parameters: {},
      execute: async () => ({ success: true, data: 'v2' }),
    } as any;

    console.log('\n═══════ D4: 工具注册冲突诊断 ═══════');

    // 第一次注册成功
    mgr.register(tool1);
    console.log('✓ 第一次注册成功');

    // 第二次注册同名工具
    let throws = false;
    let errorMsg = '';
    try {
      mgr.register(tool2);
    } catch (e: any) {
      throws = true;
      errorMsg = e.message;
    }

    if (throws) {
      console.log(`❌ 问题确认：重复注册抛错 — "${errorMsg}"`);
      console.log('   影响：无法更新已注册的工具（如热重载、测试复用）');
      console.log('   建议：增加 force 参数或 registerOrReplace 方法');
    } else {
      console.log('✅ 重复注册可覆盖');
    }
    console.log('═══════════════════════════════════\n');

    expect(throws).toBe(true); // 确认问题存在
  });

  // ── D5: Stance 转换 ───────────────────────────────────────────
  it('D5: neutral stance 仍调用 LLM', async () => {
    const stanceModule = new StanceModule();
    // 缓存 mock LLM 对象，避免每次 getModule 返回新对象
    const chatMock = vi.fn(async () => ({
      choices: [{
        message: { role: 'assistant', content: 'rewritten by LLM' },
        finishReason: 'stop',
      }],
    }));
    const mockLlm = { chat: chatMock };
    const moduleCtx = {
      config: {},
      getModule: (name: string) => {
        if (name === 'llm') return mockLlm;
        return undefined;
      },
    } as any;
    await stanceModule.initialize(moduleCtx);

    // 创建 neutral stance
    const draft = createDataEntity({
      type: 'draft_output',
      content: 'Hello world',
      provenance: { anchorId: 'a-1' },
      summary: 'draft',
    });
    const stance = createDataEntity({
      type: 'system_stance',
      content: { tone: 'neutral' },
      provenance: { anchorId: 'a-1' },
      summary: 'neutral stance',
    });

    console.log('\n═══════ D5: Stance 转换诊断 ═══════');

    // 检查 useLlm 默认值
    const useLlm = (stanceModule as any).useLlm;
    console.log(`useLlm 默认值: ${useLlm}`);

    // 调用 apply
    const result = await stanceModule.apply(draft, stance);

    // 检查是否调用了 LLM（使用缓存的 chatMock）
    const llmCalled = chatMock.mock.calls.length > 0;

    console.log(`stance 内容: ${JSON.stringify(stance.content)}`);
    console.log(`LLM 被调用: ${llmCalled} (${chatMock.mock.calls.length} 次)`);
    console.log(`输出 provenance.llm: ${result.provenance.llm}`);

    if (llmCalled && useLlm) {
      console.log('❌ 问题确认：neutral stance 仍调用 LLM');
      console.log('   影响：每个任务多 1 次 LLM 调用，浪费推理资源');
      console.log('   建议：neutral/空 stance 跳过 LLM，直接返回 draft');
    } else {
      console.log('✅ neutral stance 未调用 LLM');
    }
    console.log('═══════════════════════════════════\n');

    expect(llmCalled).toBe(true); // 确认问题存在
  });

  // ── D6: 验证器宽松 ────────────────────────────────────────────
  it('D6: 反问式回答通过验证器', async () => {
    const verifier = new VerifierModule();
    await verifier.initialize({
      config: {},
      getModule: () => undefined,
    } as any);

    // 模拟反问式回答（LLM 不给答案，只是反问）
    const refusalOutput = createDataEntity({
      type: 'draft_output',
      content: "Hey there! I'd love to help you with Python code execution. Just let me know what you're working on! Could you share: 1. The Python code you'd like me to run 2. Any specific problem or question you have...",
      provenance: { anchorId: 'a-1' },
      summary: 'Refusal response',
    });

    // 模拟 AnchorContext
    const actx = {
      getOutput: () => refusalOutput,
      getPreStanceOutput: () => refusalOutput,
      getIntermediateEntities: () => [],
      getInputEntities: () => [],
      anchor: { id: 'a-1', name: 'TestAnchor', inputEntities: [] },
      transition: {
        from: '',
        to: 'a-1',
        name: '->a-1',
        outputEntity: { type: 'draft_output', mustExist: false, description: '计算结果' },
        inputEntity: { type: 'user_input', mustExist: true, description: 'input' },
      },
    } as unknown as AnchorContext;

    console.log('\n═══════ D6: 验证器宽松诊断 ═══════');
    console.log(`输出内容（反问式）: "${String(refusalOutput.content).slice(0, 80)}..."`);

    // 运行默认验证器
    const verifiers = ['output_exists', 'output_non_empty', 'output_type_match'];
    const results: { name: string; valid: boolean; reason?: string }[] = [];
    for (const name of verifiers) {
      const v = verifier.get(name);
      if (v) {
        const r = await Promise.resolve(v.verify(actx));
        results.push({ name, valid: r.valid, reason: r.reason });
      }
    }

    for (const r of results) {
      console.log(`  ${r.valid ? '✓' : '✗'} ${r.name}: ${r.valid ? '通过' : r.reason}`);
    }

    const allPass = results.every((r) => r.valid);
    if (allPass) {
      console.log('❌ 问题确认：反问式回答通过所有验证器');
      console.log('   影响：LLM 不给答案时验证器不报错，错误答案被当作正确输出');
      console.log('   建议：增加 answer_meaningful 验证器（检测反问模式、检测答案相关性）');
    } else {
      console.log('✅ 验证器能拒绝反问式回答');
    }
    console.log('═══════════════════════════════════\n');

    expect(allPass).toBe(true); // 确认问题存在
  });

  // ── D7: 工作目录扫描 ──────────────────────────────────────────
  it('D7: 工作目录扫描无白名单/数量限制', async () => {
    console.log('\n═══════ D7: 工作目录扫描诊断 ═══════');

    // 读取 WorkspaceScanner 源码检查配置
    const scannerSource = fs.readFileSync(
      path.join(__dirname, 'anchor', 'workspace-scanner.ts'),
      'utf-8',
    );

    const hasWhitelist = /whitelist|allowList|allowedExtensions|includeExtensions/i.test(scannerSource);
    const hasBlacklist = /blacklist|denyList|excludeExtensions/i.test(scannerSource);
    const hasMaxFiles = /maxFiles|maxFiles|fileLimit|MAX_FILES/i.test(scannerSource);
    const hasMaxSize = /maxSize|maxSize|sizeLimit/i.test(scannerSource);

    console.log(`白名单机制: ${hasWhitelist ? '有' : '无'}`);
    console.log(`黑名单机制: ${hasBlacklist ? '有' : '无'}`);
    console.log(`文件数量限制: ${hasMaxFiles ? '有' : '无'}`);
    console.log(`文件大小限制: ${hasMaxSize ? '有' : '无'}`);

    const hasProblem = !hasWhitelist; // 有数量限制但无类型白名单
    if (hasProblem) {
      console.log('❌ 问题确认：工作目录扫描无文件类型白名单（虽有数量限制）');
      console.log('   影响：.jpg/.docx/二进制等无关文件也被扫描为实体，浪费 token');
      console.log('   建议：增加文件类型白名单（默认只扫 .md/.txt/.json/.py 等）');
    } else {
      console.log('✅ 扫描有白名单机制');
    }
    console.log('═══════════════════════════════════\n');

    expect(hasProblem).toBe(true); // 确认问题存在
  });

  // ── D8: 快速通道 ──────────────────────────────────────────────
  it('D8: 简单 Q&A 无快速通道（总是走完整 EFSM 规划）', async () => {
    console.log('\n═══════ D8: 快速通道诊断 ═══════');

    // 检查是否有快速通道/规则路由相关代码
    const engineSource = fs.readFileSync(
      path.join(__dirname, 'workflow-engine.ts'),
      'utf-8',
    );

    const hasFastPath = /fastPath|fast.?channel|quickPath|skipPlann/i.test(engineSource);
    const hasRuleRouter = /ruleBased|RuleBased|ruleRouter/i.test(engineSource);
    const hasAnswerDetector = /answerDetector|AnswerDetector/i.test(engineSource);

    console.log(`快速通道: ${hasFastPath ? '有' : '无'}`);
    console.log(`规则路由: ${hasRuleRouter ? '有' : '无'}`);
    console.log(`答案检测器: ${hasAnswerDetector ? '有' : '无'}`);

    const hasProblem = !hasFastPath && !hasRuleRouter;
    if (hasProblem) {
      console.log('❌ 问题确认：简单 Q&A 无快速通道，总是走完整 EFSM 规划');
      console.log('   影响：简单任务延迟过长（规划阶段 4-5s）');
      console.log('   建议：实现 RuleBasedTaskRouter + 简单 Q&A 快速通道');
    } else {
      console.log('✅ 有快速通道机制');
    }
    console.log('═══════════════════════════════════\n');

    expect(hasProblem).toBe(true); // 确认问题存在
  });

  // ── D9: 流式输出类型 ──────────────────────────────────────────
  it('D9: sendMessageStream yield 类型不清晰', async () => {
    console.log('\n═══════ D9: 流式输出类型诊断 ═══════');

    const engineSource = fs.readFileSync(
      path.join(__dirname, 'workflow-engine.ts'),
      'utf-8',
    );

    // 检查 sendMessageStream 的签名
    const streamMatch = engineSource.match(/async\s+\*sendMessageStream[^{]*\{([\s\S]*?)\n  \}/);
    if (streamMatch) {
      const body = streamMatch[1];
      // 检查 yield 语句
      const yields = body.match(/yield\s+([^;]+)/g) || [];
      console.log(`yield 语句数量: ${yields.length}`);
      for (const y of yields) {
        console.log(`  ${y.trim()}`);
      }

      // 检查返回类型声明
      const sigMatch = engineSource.match(/async\s+\*sendMessageStream\s*\([^)]*\)\s*:\s*(\S+)/);
      if (sigMatch) {
        console.log(`返回类型: ${sigMatch[1]}`);
      }

      const hasProblem = yields.some((y) => y.includes('yield;') || y.includes('yield void'));
      if (hasProblem) {
        console.log('❌ 问题确认：sendMessageStream yield void，调用方无法获取流式数据');
        console.log('   影响：流式消费者无法获取增量内容');
        console.log('   建议：yield string | StreamEvent');
      } else {
        console.log('✅ yield 类型清晰');
      }
    } else {
      console.log('⚠️ 无法匹配 sendMessageStream 方法');
    }
    console.log('═══════════════════════════════════\n');
  });

  // ── D10: EntityParser 对中文处理 ──────────────────────────────
  it('D10: EntityParser 对中文用户输入的解析能力', async () => {
    console.log('\n═══════ D10: EntityParser 中文解析诊断 ═══════');

    // 读取 EntityParser 检查是否有中文处理
    const parserSource = fs.readFileSync(
      path.join(__dirname, 'anchor', 'entity-parser.ts'),
      'utf-8',
    );

    const hasCJKSupport = /[\u4e00-\u9fff]|CJK|chinese|中文/.test(parserSource);
    console.log(`中文支持: ${hasCJKSupport ? '有' : '无'}`);

    // 读取 prompt 看 EntityParser 用什么语言
    const promptMatch = parserSource.match(/prompt\s*[:=]\s*[`'"]([\s\S]*?)[`'"]/);
    if (promptMatch) {
      const prompt = promptMatch[1];
      const isEnglishPrompt = /^[\x00-\x7F]+$/.test(prompt.slice(0, 200));
      console.log(`EntityParser prompt 语言: ${isEnglishPrompt ? '英文' : '含非英文'}`);
      console.log(`prompt 前 100 字符: ${prompt.slice(0, 100)}`);

      if (isEnglishPrompt) {
        console.log('⚠️ 潜在问题：EntityParser 用英文 prompt 解析中文输入，可能影响实体提取质量');
      }
    }

    console.log('═══════════════════════════════════\n');
  });

  // ── D11: RAG 检索对中文的关键词提取 ───────────────────────────
  it('D11: EntityManagerModule RAG 中文关键词提取', async () => {
    console.log('\n═══════ D11: RAG 中文关键词诊断 ═══════');

    const managerSource = fs.readFileSync(
      path.join(__dirname, 'modules', 'entity-manager-module.ts'),
      'utf-8',
    );

    const hasCJKExtraction = /\\u4e00|\\u9fff|\\u3400|CJK|bigram|trigram/i.test(managerSource);
    console.log(`CJK 关键词提取: ${hasCJKExtraction ? '有' : '无'}`);

    if (hasCJKExtraction) {
      // 检查提取逻辑
      const cjkMatch = managerSource.match(/[\s\S]*?(\\u4e00[\s\S]*?bigram|trigram)[\s\S]*?/);
      if (cjkMatch) {
        console.log('✅ CJK bigram/trigram 提取已实现');
      }
    } else {
      console.log('❌ 问题确认：RAG 无 CJK 关键词提取，中文检索效果差');
    }

    console.log('═══════════════════════════════════\n');
  });

  // ── D12: 错误处理 — LLM 返回空响应 ────────────────────────────
  it('D12: LLM 返回空响应时的错误处理', async () => {
    const { chat, calls } = createMockChat([
      // entity parsing 返回无效 JSON
      {
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '这不是 JSON' },
          finishReason: 'stop',
        }],
      },
      // 后续调用返回空
      {
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '' },
          finishReason: 'stop',
        }],
      },
    ]);

    console.log('\n═══════ D12: 空响应错误处理诊断 ═══════');

    let engine: WorkflowEngine | undefined;
    let error: string | undefined;
    let result = '';

    try {
      engine = await createDiagnosticEngine(chat, { cleanState: true });
      result = await engine.sendMessage('测试空响应');
    } catch (e: any) {
      error = e.message;
    }

    console.log(`是否抛错: ${error ? '是' : '否'}`);
    if (error) console.log(`错误信息: ${error.slice(0, 100)}`);
    console.log(`返回结果: "${result.slice(0, 100)}"`);
    console.log(`LLM 调用次数: ${calls.length}`);

    if (!error && result === '') {
      console.log('⚠️ 问题：LLM 返回空时，引擎返回空字符串而非报错');
    } else if (!error && result.length > 0) {
      console.log('✓ 引擎有兜底机制（返回非空结果）');
    }

    console.log('═══════════════════════════════════\n');

    expect(true).toBe(true); // 诊断性测试，不断言
  });
});
