/**
 * 终端渲染管理器 - 解决 Ink TUI 闪烁问题的最终方案
 *
 * 设计理念（借鉴 OpenClaw 的 pi-tui 和 Claude Code 的 ScrollBox）：
 * 
 * 1. **双缓冲架构**:
 *    - 静态区域（Ink 管理）：欢迎界面、历史消息、输入框
 *    - 动态区域（原生管理）：流式输出文本
 * 
 * 2. **渲染周期控制**:
 *    - 类似 OpenClaw 的 `requestRender()` 模式
 *    - 流式文本更新不立即触发屏幕刷新
 *    - 通过 requestAnimationFrame 或微任务批量合并
 * 
 * 3. **光标位置管理**:
 *    - 跟踪流式输出区域的精确位置
 *    - 使用 ANSI 转义序列原地更新
 *    - 与 Ink 的渲染周期协调
 *
 * @module ui/render-manager
 */

export interface RenderRegion {
  /** 区域起始行（相对于终端顶部） */
  startRow: number;
  /** 区域高度（行数） */
  height: number;
}

export type RenderMode = 'static' | 'streaming' | 'idle';

/**
 * 渲染管理器
 * 
 * 协调 Ink（静态 UI）和原生终端输出（动态流式文本），
 * 实现无闪烁的流式输出体验。
 */
export class RenderManager {
  /** 当前渲染模式 */
  private mode: RenderMode = 'idle';
  
  /** 流式输出的当前文本 */
  private streamText = '';
  
  /** 流式输出是否活跃 */
  private isStreamingActive = false;
  
  /** 流式输出区域信息 */
  private streamRegion: RenderRegion | null = null;
  
  /** 上一次渲染的内容（用于增量更新） */
  private lastRenderedText = '';
  
  /** 渲染回调队列 */
  private renderCallbacks: Array<() => void> = [];
  
  /** 是否有待处理的渲染请求 */
  private renderPending = false;
  
  /** 渲染节流定时器 ID */
  private throttleTimerId: ReturnType<typeof setTimeout> | null = null;
  
  /** 渲染节流间隔（毫秒） */
  private readonly THROTTLE_MS = 16; // ~60fps
  
  /** 前缀文本 */
  private readonly prefix: string;
  
  /** 终端宽度缓存 */
  private terminalWidth = 80;

  constructor(prefix: string = '✨ Sharon: ') {
    this.prefix = prefix;
    this.detectTerminalSize();
  }

  /**
   * 检测终端尺寸
   */
  private detectTerminalSize(): void {
    try {
      if (process.stdout.columns && process.stdout.columns > 0) {
        this.terminalWidth = process.stdout.columns;
      }
      
      process.stdout.on('resize', () => {
        if (process.stdout.columns && process.stdout.columns > 0) {
          this.terminalWidth = process.stdout.columns;
        }
      });
    } catch {
      // 使用默认值
    }
  }

  /**
   * 设置流式输出区域
   * 应在 Ink 首次渲染完成后调用
   */
  setStreamRegion(region: RenderRegion): void {
    this.streamRegion = region;
  }

  /**
   * 获取当前渲染模式
   */
  getMode(): RenderMode {
    return this.mode;
  }

  /**
   * 开始流式输出会话
   */
  startStreaming(): void {
    this.mode = 'streaming';
    this.isStreamingActive = true;
    this.streamText = '';
    this.lastRenderedText = '';
    
    // 移动到流式输出区域并准备接收内容
    this.prepareStreamArea();
  }

  /**
   * 准备流式输出区域
   */
  private prepareStreamArea(): void {
    if (!this.streamRegion) {
      // 如果没有设置区域，尝试自动检测
      // 假设在屏幕底部
      this.streamRegion = {
        startRow: process.stdout.rows ? process.stdout.rows - 2 : 20,
        height: 10
      };
    }

    const { startRow } = this.streamRegion;
    
    // 移动光标到起始位置
    process.stdout.write(`\x1b[${startRow};1H`);
    
    // 清除该行及下方可能的残留
    for (let i = 0; i < this.streamRegion.height; i++) {
      process.stdout.write(`\x1b[${startRow + i};1H\x1b[2K`);
    }
    
    // 回到起始位置
    process.stdout.write(`\x1b[${startRow};1H`);
  }

  /**
   * 更新流式文本（核心方法）
   * 
   * 这个方法的设计原则：
   * 1. 不触发 React/Ink 重渲染
   * 2. 直接操作终端输出
   * 3. 支持节流以避免过高频率
   */
  updateStreamText(text: string): void {
    if (!this.isStreamingActive) {
      this.startStreaming();
    }

    this.streamText = text;
    
    // 使用节流机制，避免过于频繁的终端写入
    this.scheduleRender();
  }

  /**
   * 调度渲染（带节流）
   * 
   * 类似 OpenClaw 的 requestRender() + Claude Code 的 queueMicrotask
   */
  private scheduleRender(): void {
    if (this.renderPending) return;
    
    this.renderPending = true;
    
    if (this.throttleTimerId !== null) {
      clearTimeout(this.throttleTimerId);
    }
    
    this.throttleTimerId = setTimeout(() => {
      this.renderPending = false;
      this.throttleTimerId = null;
      this.performStreamRender();
    }, this.THROTTLE_MS);
  }

  /**
   * 执行实际的流式文本渲染
   */
  private performStreamRender(): void {
    if (!this.isStreamingActive || !this.streamRegion) return;
    
    const { startRow } = this.streamRegion;
    const textToRender = this.streamText;
    
    // 如果文本没有变化，跳过渲染
    if (textToRender === this.lastRenderedText) return;
    
    // 计算需要清除的行数（基于上一次渲染的内容）
    const oldLines = this.getTextLineCount(this.lastRenderedText);
    const newLines = this.getTextLineCount(textToRender);
    const maxLines = Math.max(oldLines, newLines, 1);
    
    // 移动到起始位置并清除旧内容
    for (let i = 0; i < maxLines; i++) {
      process.stdout.write(`\x1b[${startRow + i};1H\x1b[2K`);
    }
    
    // 回到起始位置
    process.stdout.write(`\x1b[${startRow};1H`);
    
    // 写入新内容
    if (textToRender) {
      const displayText = `${this.prefix}${textToRender}▊`;
      process.stdout.write(displayText);
    }
    
    // 更新缓存
    this.lastRenderedText = textToRender;
    
    // 执行注册的渲染回调
    this.executeCallbacks();
  }

  /**
   * 计算文本占用的终端行数
   */
  private getTextLineCount(text: string): number {
    if (!text) return 0;
    const displayText = `${this.prefix}${text}`;
    return Math.ceil(displayText.length / this.terminalWidth);
  }

  /**
   * 结束流式输出会话
   */
  endStreaming(finalText?: string): void {
    if (finalText !== undefined) {
      this.streamText = finalText;
    }
    
    this.isStreamingActive = false;
    
    // 最后一次渲染（不带光标）
    this.performFinalRender();
    
    this.mode = 'idle';
  }

  /**
   * 执行最终渲染（移除光标）
   */
  private performFinalRender(): void {
    if (!this.streamRegion) return;
    
    const { startRow } = this.streamRegion;
    const textToRender = this.streamText;
    
    const lines = this.getTextLineCount(textToRender);
    
    // 清除并重新渲染
    for (let i = 0; i <= lines; i++) {
      process.stdout.write(`\x1b[${startRow + i};1H\x1b[2K`);
    }
    
    process.stdout.write(`\x1b[${startRow};1H`);
    
    if (textToRender) {
      process.stdout.write(`${this.prefix}${textToRender}`);
    }
    
    this.lastRenderedText = textToRender;
  }

  /**
   * 清理流式输出区域
   * 当内容被"移交"给 Ink 管理时调用
   */
  clearStreamArea(): void {
    if (!this.streamRegion) return;
    
    const { startRow, height } = this.streamRegion;
    
    // 清除所有行
    for (let i = 0; i < height; i++) {
      process.stdout.write(`\x1b[${startRow + i};1H\x1b[2K`);
    }
    
    // 回到起始位置
    process.stdout.write(`\x1b[${startRow};1H`);
    
    // 重置状态
    this.streamText = '';
    this.lastRenderedText = '';
    this.isStreamingActive = false;
    this.mode = 'idle';
  }

  /**
   * 注册渲染后回调
   */
  onRender(callback: () => void): () => void {
    this.renderCallbacks.push(callback);
    return () => {
      const idx = this.renderCallbacks.indexOf(callback);
      if (idx !== -1) {
        this.renderCallbacks.splice(idx, 1);
      }
    };
  }

  /**
   * 执行所有注册的回调
   */
  private executeCallbacks(): void {
    const callbacks = [...this.renderCallbacks];
    for (const cb of callbacks) {
      try {
        cb();
      } catch (e) {
        console.error('[RenderManager] Callback error:', e);
      }
    }
  }

  /**
   * 获取当前流式文本
   */
  getStreamText(): string {
    return this.streamText;
  }

  /**
   * 检查是否正在流式输出
   */
  isStreaming(): boolean {
    return this.isStreamingActive;
  }

  /**
   * 强制请求一次渲染（用于外部触发）
   */
  requestRender(): void {
    this.scheduleRender();
  }

  /**
   * 销毁实例
   */
  destroy(): void {
    if (this.throttleTimerId !== null) {
      clearTimeout(this.throttleTimerId);
      this.throttleTimerId = null;
    }
    
    this.clearStreamArea();
    this.renderCallbacks = [];
    this.mode = 'idle';
  }
}

/**
 * 全局单例
 */
let globalInstance: RenderManager | null = null;

export function getRenderManager(): RenderManager {
  if (!globalInstance) {
    globalInstance = new RenderManager();
  }
  return globalInstance;
}

export default RenderManager;
