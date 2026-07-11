/**
 * Sharon 终端用户界面 - 直接输出模式
 *
 * 所有内容直接写入 stderr，终端自然滚动，无分页/隐藏。
 * 类似 Claude Code / Warp 的流式交互体验。
 *
 * @module ui/tui
 */

import { Agent } from '../core/agent.js';
import type { AgentEvent, FlowStepEventData } from '../types/index.js';
import type {
  ExecutionLogEntryEventData,
  EFSMProgressEventData,
  VerifierDecisionEventData,
  LastStateLoadedEventData,
} from '../types/agent.js';
import { StreamAssembler } from './stream-assembler.js';
import { wrapText, visibleWidth, stripAnsi } from './ansi.js';
import { renderSimpleMarkdown } from './markdown.js';
import { extractUrls, addOsc8Hyperlinks } from './osc8-hyperlinks.js';
import { theme } from './theme.js';
import type { Interface as ReadlineInterface } from 'node:readline';

/** 获取终端宽度（安全默认 80） */
function getTermWidth(): number {
  try {
    return process.stdout.columns || process.stderr.columns || 80;
  } catch {
    return 80;
  }
}

export class SharonTUI {
  private agent: Agent;
  private streamAssembler: StreamAssembler;
  private streamRunCounter = 0;

  // 状态
  private running = true;
  private processing = false;
  private mode: 'idle' | 'thinking' | 'streaming' | 'tool_running' = 'idle';

  // 流式状态
  private streamingText = '';
  private streamingActive = false;
  private streamingStarted = false;

  // 输入缓冲
  private inputBuffer = '';

  // 非 TTY 模式下的 readline
  private rl: ReadlineInterface | null = null;

  // 转义序列缓冲区
  private escBuffer = '';

  // v1.4 Part III：4 步流程标签映射
  private static readonly STEP_LABEL: Record<string, string> = {
    'capture-input': '📥 捕获输入',
    'build-and-call': '🛠️ 构建与调用',
    'execute-tools': '⚙️ 执行工具',
    'emit-and-stance': '📤 输出与立场',
  };

  // v1.4 Part III：旧 number → 4 步字符串兼容映射
  private static readonly LEGACY_STEP_NAME_MAP: Record<number, string> = {
    1: 'capture-input',
    2: 'build-and-call',
    3: 'build-and-call',
    4: 'build-and-call',
    5: 'execute-tools',
    6: 'emit-and-stance',
  };

  // v1.4 Part III：累积 ExecutionLogEntry（按路径分组）
  private executionLogBuffer: ExecutionLogEntryEventData['entry'][] = [];

  // v1.4 Part III：最近一次 EFSM 进度（用于覆盖式更新）
  private lastEFSMProgress: EFSMProgressEventData | null = null;

  // v1.4 Part III：累积 verifier_decision（按路径分组）
  private verifierDecisionBuffer: VerifierDecisionEventData[] = [];

  // v1.4 Part III：当前正在执行的步骤（用于决定是否输出 ExecutionLog）
  private currentInnerLoopStep: 'capture-input' | 'build-and-call' | 'execute-tools' | 'emit-and-stance' | null = null;

  constructor(agent: Agent) {
    this.agent = agent;
    this.streamAssembler = new StreamAssembler();

    this.setupEventListeners();
    this.setupInputHandling();
    this.printWelcome();
  }

  // ========== 直接输出方法 ==========

  /** 写入一行到 stderr */
  private writeln(text: string = ''): void {
    process.stderr.write(text + '\n');
  }

  private write(text: string): void {
    process.stderr.write(text);
  }

  /** 打印欢迎信息 */
  private printWelcome(): void {
    const width = getTermWidth();
    const border = theme.border('═'.repeat(Math.min(width, 40)));
    this.writeln(theme.header(`╔${border}╗`));
    this.writeln(theme.header('║    欢迎进入sharon本地模型执行框架    ║'));
    this.writeln(theme.header(`╚${border}╝`));
    // v1.4 Part III：第一原则 banner（锚点=状态，路径=执行）
    this.writeln(theme.dim('── 第一原则：锚点 = 状态记录点（不执行）；路径 = 任务执行轨迹 ──'));
    this.writeln();
  }

  /** 打印分隔线 */
  private printDivider(title: string, color: (t: string) => string): void {
    const width = getTermWidth();
    const titleText = ` ${title} `;
    const rightLen = Math.max(2, width - 2 - visibleWidth(stripAnsi(titleText)));
    this.writeln(`${theme.border('─'.repeat(2))}${color(titleText)}${theme.border('─'.repeat(rightLen))}`);
  }

  /** 打印用户消息 */
  private printUserMessage(text: string): void {
    this.writeln();
    this.printDivider('You', theme.fg);
    const width = getTermWidth();
    const contentWidth = Math.max(20, width - 2);
    for (const line of wrapText(text, contentWidth)) {
      this.writeln(` ${line}`);
    }
  }

  /** 打印助手消息（思考/回复内容） */
  private printAssistantMessage(text: string): void {
    if (!text) return;
    this.writeln();
    this.printDivider('Sharon', theme.accent);
    const width = getTermWidth();
    const contentWidth = Math.max(20, width - 2);
    const rendered = renderSimpleMarkdown(text);
    const urls = extractUrls(text);
    const lines = wrapText(rendered, contentWidth);
    const linked = addOsc8Hyperlinks(lines, urls);
    for (const line of linked) {
      this.writeln(` ${line}`);
    }
  }

  /** 打印工具调用记录 */
  private printToolEntry(name: string, status: string, result?: string): void {
    const icon = status === 'error' ? '❌' : status === 'success' ? '✅' : '⏳';
    const color = status === 'error' ? theme.error : status === 'success' ? theme.success : theme.dim;
    const label = status === 'running' ? 'running' : status === 'success' ? 'done' : 'failed';
    this.writeln();
    this.writeln(` ${icon} ${theme.toolTitle(name)} ${theme.dim('•')} ${color(label)}`);
    if (result && status !== 'running') {
      const width = getTermWidth();
      const preview = result.split('\n')[0].substring(0, width - 8);
      const suffix = result.length > preview.length ? '...' : '';
      this.writeln(`   ${theme.dim(preview + suffix)}`);
    }
  }

  /** 打印系统消息 */
  private printSystemMessage(text: string): void {
    this.writeln();
    this.writeln(` ${theme.dim('•')} ${theme.system(text)}`);
  }

  /**
   * 打印流程展示卡片（设计理念 → 代码落点 → 现场数据）
   *
   * 视觉风格：
   * - 顶部：带颜色的标签条（理念编号 + 状态图标 + 短标题）
   * - 中部：换行缩进的理念描述
   * - 底部：可选的现场数据列表（每行一个）
   */
  private printFlowStep(data: FlowStepEventData): void {
    // 状态 → 颜色 + 图标
    const statusMap: Record<FlowStepEventData['status'], { color: (t: string) => string; icon: string; label: string }> = {
      start: { color: theme.accent, icon: '○', label: '开始' },
      progress: { color: theme.accentSoft, icon: '●', label: '进行中' },
      done: { color: theme.success, icon: '✓', label: '完成' },
      failed: { color: theme.error, icon: '✗', label: '失败' },
      rollback: { color: theme.error, icon: '↶', label: '回退' },
      alternate: { color: theme.accent, icon: '↪', label: '备用路径' },
    };
    const s = statusMap[data.status];

    // 标签：理念/步骤编号（v1.4 Part III：4 步字符串标签 + 旧 number 兼容）
    let tag: string;
    if (data.concept) {
      tag = `理念 ${data.concept}`;
    } else if (data.step !== undefined) {
      const stepKey = String(data.step);
      let stepLabel: string;
      if (typeof data.step === 'number') {
        // 旧 number 兼容：1→capture-input, 2/3/4→build-and-call, 5→execute-tools, 6→emit-and-stance
        const mapped = SharonTUI.LEGACY_STEP_NAME_MAP[data.step];
        if (mapped) {
          stepLabel = SharonTUI.STEP_LABEL[mapped] || mapped;
        } else {
          stepLabel = `步骤 ${data.step}/6`;
        }
        // DEBUG 模式输出"step 数值已弃用"提示
        if (process.env.DEBUG || process.env.SHARON_DEBUG === 'on') {
          this.writeln(theme.dim(`⚠️ step 数值（${data.step}）已弃用，请改用 4 步字符串`));
        }
      } else {
        stepLabel = SharonTUI.STEP_LABEL[stepKey] || stepKey;
      }
      tag = stepLabel;
    } else {
      tag = '阶段';
    }

    // 顶部标签条
    const width = getTermWidth();
    const innerWidth = Math.max(20, width - 2);
    const tagBar = ` ${s.icon} ${theme.bold(s.color(tag))} ${theme.dim('·')} ${s.color(data.title)} ${theme.dim('·')} ${theme.dim(s.label)} `;
    this.writeln();
    this.writeln(theme.border('┌─') + tagBar + theme.border('─'.repeat(Math.max(2, innerWidth - stripAnsi(tagBar).length - 1)) + '┐'));

    // 描述
    const descLines = wrapText(data.description, innerWidth - 2);
    for (const line of descLines) {
      this.writeln(theme.border('│') + ` ${s.color(line)} ` + theme.border('│'));
    }

    // 现场数据
    if (data.context && data.context.length > 0) {
      this.writeln(theme.border('│') + ` ${theme.dim('─'.repeat(innerWidth - 2))} ` + theme.border('│'));
      for (const ctx of data.context) {
        const ctxLines = wrapText('• ' + ctx, innerWidth - 4);
        for (const line of ctxLines) {
          this.writeln(theme.border('│') + `   ${theme.dim(line)} ` + theme.border('│'));
        }
      }
    }

    // 底部
    this.writeln(theme.border('└' + '─'.repeat(innerWidth) + '┘'));
  }

  /**
   * v1.4 Part III (A2)：打印路径执行轨迹
   * 在 emit-and-stance 步骤开始时输出
   */
  private printExecutionLog(): void {
    if (this.executionLogBuffer.length === 0) return;
    this.writeln();
    this.writeln(theme.accent('📋 路径执行轨迹:'));
    for (const entry of this.executionLogBuffer) {
      const stepLabel = SharonTUI.STEP_LABEL[entry.step] || entry.step;
      const duration = entry.durationMs !== undefined ? ` ${entry.durationMs}ms` : '';
      let toolInfo = '';
      if (entry.toolName) {
        toolInfo = ` [tool:${entry.toolName}`;
        if (entry.roundIndex !== undefined) {
          toolInfo += ` round:${entry.roundIndex}`;
        }
        toolInfo += ']';
      }
      this.writeln(`  ${theme.dim('•')} ${theme.assistantText(stepLabel)}${theme.dim(duration)}${theme.dim(toolInfo)}`);
    }
    // 输出后清空（防止下次 emit-and-stance 重复输出）
    this.executionLogBuffer = [];
  }

  /**
   * v1.4 Part III (A3)：打印 EFSM 任务进度
   * 同一任务多次 progress 事件时覆盖前一行（用 ANSI 光标回退）
   */
  private printEFSMProgress(data: EFSMProgressEventData): void {
    this.lastEFSMProgress = data;
    const displayIdx = data.currentIndex + 1;
    const text = `🔄 段 ${displayIdx}/${data.totalCount} → 原始目标: ${data.originalGoal || '(无)'}`;
    // 同一任务多次 progress 时，向上回退一行覆盖
    if (this.processing) {
      this.write(`\x1b[1A\r${theme.dim(text)}\x1b[K\n`);
    } else {
      this.writeln(theme.dim(text));
    }
  }

  /** v1.4 Part III (A4)：lastStateLoaded 提示 */
  private printLastStateLoaded(data: LastStateLoadedEventData): void {
    this.writeln(theme.system(`♻️ 已加载上次任务的 user/stance 实体 (stateId=${data.stateId})`));
  }

  /** v1.4 Part III (A6)：verifier_decision 输出 */
  private printVerifierDecision(data: VerifierDecisionEventData): void {
    if (data.valid) {
      const type = data.outputType ? `, type=${data.outputType}` : '';
      this.writeln(theme.success(`✅ 验证通过（命中 ${data.hitSource ?? 'output'}${type}）`));
    } else {
      const reason = data.reason ? `, reason=${data.reason}` : '';
      this.writeln(theme.error(`❌ 验证失败（来源 ${data.hitSource ?? 'output'}${reason}）`));
    }
  }

  /** v1.4 Part III (A6)：累积的 verifier_decision 一次性输出（emit-and-stance 时触发） */
  private printVerifierDecisionBuffer(): void {
    if (this.verifierDecisionBuffer.length === 0) return;
    this.writeln();
    this.writeln(theme.accent('🔍 验证器决策:'));
    for (const vd of this.verifierDecisionBuffer) {
      this.printVerifierDecision(vd);
    }
    this.verifierDecisionBuffer = [];
  }

  /** 更新输入提示行（TTY 模式下重绘当前行） */
  private redrawInput(): void {
    if (!process.stdin.isTTY) return;
    const prompt = `${theme.fg('You: ')}${this.inputBuffer}${theme.dim('▊')}`;
    // 使用 \r 回到行首，清空后重绘
    process.stderr.write(`\r${' '.repeat(getTermWidth())}\r${prompt}`);
  }

  /** 清除当前输入行（用于在输出前清理） */
  private clearInputLine(): void {
    if (!process.stdin.isTTY) return;
    process.stderr.write(`\r${' '.repeat(getTermWidth())}\r`);
  }

  /** 打印状态指示 */
  private printStatus(): void {
    const text = this.getStatusText();
    if (text) {
      this.writeln();
      this.writeln(text);
    }
  }

  /** 打印完成提示 */
  private printDone(): void {
    this.writeln();
    this.writeln(`${theme.success('✨ Done')}${theme.dim(' — Ready for next input')}`);
  }

  private getStatusText(): string {
    switch (this.mode) {
      case 'thinking': return theme.accent('🤔  Thinking...');
      case 'streaming': return theme.accent('✨  Writing...');
      case 'tool_running': return theme.accent('🔧  Running tool...');
      default: return '';
    }
  }

  // ========== 事件处理 ==========

  private setupEventListeners(): void {
    this.agent.onEvent((event: AgentEvent) => {
      this.handleAgentEvent(event);
    });
  }

  private handleAgentEvent(event: AgentEvent): void {
    switch (event.type) {
      case 'thinking':
        this.mode = 'thinking';
        this.streamRunCounter++;
        this.streamingActive = true;
        this.streamingStarted = false;
        this.streamingText = '';
        this.clearInputLine();
        this.printStatus();
        break;

      case 'stream_delta': {
        const data = event.data as { text: string };
        const displayText = this.streamAssembler.ingestDelta(
          `run-${this.streamRunCounter}`,
          data.text
        );
        if (displayText !== null) {
          this.mode = 'streaming';
          this.streamingText = displayText;
          if (!this.streamingStarted) {
            this.clearInputLine();
            this.writeln();
            this.streamingStarted = true;
          }
          this.write(data.text);
        }
        break;
      }

      case 'stream_end': {
        const data = event.data as { hasToolCalls: boolean; fullContent: string; finishReason?: string | null };
        const finalText = this.streamAssembler.finalize(
          `run-${this.streamRunCounter}`,
          data.hasToolCalls,
          data.fullContent,
          data.finishReason
        );

        if (this.streamingStarted) {
          // 流式输出已实时显示，结束当前行即可
          this.writeln();
        } else if (finalText !== null && finalText.length > 0) {
          // 没有收到流式增量时，直接显示完整结果
          this.printAssistantMessage(finalText);
        }

        this.streamingActive = false;
        this.streamingStarted = false;
        this.streamingText = '';

        // 只有在没有更多工具调用时才标记为完成
        if (!data.hasToolCalls) {
          this.mode = 'idle';
          this.processing = false;
          // 不在这里打印 Done，等 done 事件统一输出，避免重复
        }
        // 有工具调用时保持 processing=true，不显示输入提示
        break;
      }

      case 'tool_call': {
        const toolData = event.data as { id?: string; name: string; arguments: string } | Array<{ id?: string; name: string; arguments: string }>;
        const calls = Array.isArray(toolData) ? toolData : [toolData];
        for (const call of calls) {
          this.printToolEntry(call.name, 'running');
        }
        this.mode = 'tool_running';
        break;
      }

      case 'tool_result': {
        const resultData = event.data as { id?: string; name: string; success: boolean; result: string };
        this.printToolEntry(resultData.name, resultData.success ? 'success' : 'error', resultData.result);
        break;
      }

      case 'error': {
        const errorMsg = typeof event.data === 'string' ? event.data : String(event.data);
        this.printSystemMessage(`❌ Error: ${errorMsg}`);
        this.processing = false;
        this.mode = 'idle';
        this.redrawInput();
        break;
      }

      case 'done':
        this.processing = false;
        this.mode = 'idle';
        this.printDone();
        this.redrawInput();
        break;

      case 'flow_step': {
        // 流程展示卡片：理念 → 代码落点 → 现场数据
        const flowData = event.data as FlowStepEventData;
        // v1.4 Part III：记录当前正在执行的 4 步之一（用于决定何时输出 ExecutionLog）
        if (flowData.step !== undefined) {
          if (typeof flowData.step === 'string') {
            this.currentInnerLoopStep = flowData.step;
            // 切到 emit-and-stance 时输出 ExecutionLog 与 VerifierDecision
            if (flowData.step === 'emit-and-stance' && flowData.status === 'start') {
              this.printExecutionLog();
              this.printVerifierDecisionBuffer();
            }
          } else if (typeof flowData.step === 'number') {
            // 旧 number 兼容：同步更新 currentInnerLoopStep
            const mapped = SharonTUI.LEGACY_STEP_NAME_MAP[flowData.step] as
              | 'capture-input' | 'build-and-call' | 'execute-tools' | 'emit-and-stance'
              | undefined;
            if (mapped) this.currentInnerLoopStep = mapped;
          }
        }
        this.clearInputLine();
        this.printFlowStep(flowData);
        break;
      }

      // v1.4 Part III：4 步流程轨迹
      case 'execution_log_entry': {
        const logData = event.data as ExecutionLogEntryEventData;
        this.executionLogBuffer.push(logData.entry);
        break;
      }

      // v1.4 Part III：EFSM 任务进度
      case 'efsm_progress': {
        const progData = event.data as EFSMProgressEventData;
        this.printEFSMProgress(progData);
        break;
      }

      // v1.4 Part III：跨任务衔接恢复信号
      case 'last_state_loaded': {
        const lsData = event.data as LastStateLoadedEventData;
        this.printLastStateLoaded(lsData);
        break;
      }

      // v1.4 Part III：验证器决策
      case 'verifier_decision': {
        const vdData = event.data as VerifierDecisionEventData;
        this.verifierDecisionBuffer.push(vdData);
        break;
      }

      // v1.4 Part III：stateStack 推送/弹出/超限驱逐（实时可见）
      case 'state_stack_update': {
        // 不在 TUI 喧宾夺主，仅在 state 栈变化时打一行提示（debug 友好）
        const sd = event.data as { kind: string; depth: number; stateId?: string; topStateId?: string };
        if (process.env.DEBUG || process.env.SHARON_DEBUG === 'on') {
          this.writeln(theme.dim(`[state-stack] ${sd.kind} depth=${sd.depth}${sd.stateId ? ' stateId=' + sd.stateId : ''}`));
        }
        break;
      }

      // v1.4 Part III：路径内检查点
      case 'checkpoint_created': {
        const cpData = event.data as { checkpoint: { id: string; stepName: string; roundIndex: number; intermediateIds: string[]; contextHash: string; timestamp: number } };
        if (process.env.DEBUG || process.env.SHARON_DEBUG === 'on') {
          this.writeln(theme.dim(`[checkpoint] ${cpData.checkpoint.id} round=${cpData.checkpoint.roundIndex} hash=${cpData.checkpoint.contextHash.slice(0, 8)}`));
        }
        break;
      }
    }
    // 不再每次事件后都 redrawInput，只在真正完成时调用
  }

  // ========== 输入处理 ==========

  private setupInputHandling(): void {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);

      process.stdin.on('data', (data: Buffer) => {
        const str = data.toString();
        this.escBuffer += str;

        while (this.escBuffer.length > 0) {
          if (this.escBuffer[0] === '\x1b') {
            // 转义序列
            if (this.escBuffer.length >= 3 && this.escBuffer[1] === '[') {
              this.escBuffer = this.escBuffer.substring(3); // 忽略方向键等
            } else if (this.escBuffer.length > 1) {
              this.escBuffer = this.escBuffer.substring(1);
            } else {
              // ESC 键：清空输入
              this.inputBuffer = '';
              this.escBuffer = '';
              this.redrawInput();
            }
          } else {
            const char = this.escBuffer[0];
            this.escBuffer = this.escBuffer.substring(1);

            switch (char) {
              case '\r':
              case '\n':
                if (this.inputBuffer.trim()) {
                  this.clearInputLine();
                  this.handleSubmit(this.inputBuffer.trim());
                  this.inputBuffer = '';
                }
                break;

              case '\x7f': // Backspace
                this.inputBuffer = this.inputBuffer.slice(0, -1);
                this.redrawInput();
                break;

              case '\x03': // Ctrl+C
                if (this.agent.isAgentRunning()) {
                  this.agent.abort();
                } else {
                  this.stop();
                }
                break;

              default:
                if (char.charCodeAt(0) >= 32) {
                  this.inputBuffer += char;
                  this.redrawInput();
                }
                break;
            }
          }
        }
      });
    } else {
      // 非 TTY 模式：使用 readline
      import('node:readline').then(({ createInterface }) => {
        this.rl = createInterface({
          input: process.stdin,
          output: process.stderr,
          terminal: false,
        });

        const prompt = () => {
          if (!this.running) {
            try { this.rl?.close(); } catch { /* ignore */ }
            this.rl = null;
            return;
          }
          if (!this.rl || (this.rl as any).closed) {
            this.rl = null;
            return;
          }

          this.rl.question('You: ', async (answer) => {
            const input = answer.trim();
            if (input && this.running) {
              await this.handleSubmit(input);
            }
            await new Promise(resolve => setTimeout(resolve, 10));
            if (this.running && this.rl && !(this.rl as any).closed) {
              prompt();
            } else {
              try { this.rl?.close(); } catch { /* ignore */ }
              this.rl = null;
            }
          });
        };
        prompt();
      });
    }
  }

  // ========== 命令处理 ==========

  async handleSubmit(input: string): Promise<void> {
    if (input.startsWith('/')) {
      const result = await this.handleSlashCommand(input);
      if (result) {
        this.printSystemMessage(result);
        if (process.stdin.isTTY) this.redrawInput();
      }
      return;
    }

    if (this.processing || this.agent.isAgentRunning()) {
      this.printSystemMessage('⏳ Please wait...');
      if (process.stdin.isTTY) this.redrawInput();
      return;
    }

    this.printUserMessage(input);

    this.processing = true;
    this.streamAssembler.clear(`run-${this.streamRunCounter}`);

    // v1.4 Part III：新任务开始时重置累积缓冲
    this.executionLogBuffer = [];
    this.verifierDecisionBuffer = [];
    this.currentInnerLoopStep = null;
    this.lastEFSMProgress = null;

    try {
      for await (const _ of this.agent.sendMessageStream(input)) {
        // 流式输出由事件处理器处理
      }
    } catch (error) {
      this.printSystemMessage(`❌ Error: ${error instanceof Error ? error.message : String(error)}`);
      this.processing = false;
      this.mode = 'idle';
      if (process.stdin.isTTY) this.redrawInput();
    }
  }

  private async handleSlashCommand(input: string): Promise<string | null> {
    const [command] = input.slice(1).split(/\s+/);

    switch (command.toLowerCase()) {
      case 'help':
      case '?':
        return `Available Commands:
  /help, /clear, /reset, /tools, /model, /memory, /tasks, /compact, /quit

Keyboard Shortcuts:
  Ctrl+C   - Abort current task / Quit
  Escape   - Clear input line`;

      case 'clear':
        this.agent.clearSession();
        return '✅ Conversation cleared.';

      case 'reset':
        this.agent.resetSession();
        return '✅ Session reset.';

      case 'tools': {
        const tools = this.agent.getTools().getAll();
        if (tools.length === 0) return 'No tools available.';
        return `Available Tools:\n${tools.map(t => `  🔧 ${t.name}: ${t.description}`).join('\n')}`;
      }

      case 'model':
        return `Current model: ${this.agent.getConfig().defaultModel}`;

      case 'quit':
      case 'exit':
      case 'q':
        this.stop();
        return null;

      default:
        return `Unknown command: /${command}. Type /help for available commands.`;
    }
  }

  // ========== 生命周期 ==========

  start(): void {
    // 直接输出模式下无需初始化渲染器
  }

  stop(): void {
    this.running = false;

    if (this.rl) {
      try { this.rl.close(); } catch { /* ignore */ }
      this.rl = null;
    }

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
      this.writeln(); // 换行
      setTimeout(() => process.exit(0), 50);
    }
  }

  isRunning(): boolean {
    return this.running;
  }
}
