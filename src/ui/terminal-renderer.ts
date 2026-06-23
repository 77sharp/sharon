/**
 * 终端渲染器 - 命令式 TUI 核心
 *
 * 完全借鉴 OpenClaw/pi-tui 的设计模式：
 *
 * 1. 命令式 API：直接操作组件状态，不使用 React/Virtual DOM
 * 2. 延迟渲染：状态更新不立即触发屏幕刷新
 * 3. 手动刷新：通过 requestRender() 控制渲染时机
 * 4. 增量更新：只重绘变化的行，避免全屏闪烁
 * 5. 分区布局：header / chatLog / status / footer / inputEditor
 *
 * @module ui/terminal-renderer
 */

export interface Position {
  row: number;
  col: number;
}

export interface Size {
  width: number;
  height: number;
}

/**
 * 渲染行 - 表示终端中的一行内容
 */
class RenderLine {
  readonly index: number;
  private text: string = '';
  private lastRenderedText: string | null = null;
  dirty: boolean = false;

  constructor(index: number) {
    this.index = index;
  }

  setText(text: string): void {
    if (this.text !== text) {
      this.text = text;
      this.dirty = true;
    }
  }

  getText(): string {
    return this.text;
  }

  markClean(): void {
    this.lastRenderedText = this.text;
    this.dirty = false;
  }

  needsRender(): boolean {
    return this.dirty || this.lastRenderedText !== this.text;
  }

  clear(): void {
    this.setText('');
  }
}

/**
 * 终端渲染器类
 */
export class TerminalRenderer {
  private buffer: RenderLine[] = [];
  private size: Size = { width: 80, height: 24 };
  private needsFullRedraw = true;
  private renderCount = 0;
  private lastRenderTime = 0;
  private readonly MIN_RENDER_INTERVAL = 16; // ~60fps
  private renderPending = false;

  constructor() {
    this.detectTerminalSize();
    this.initBuffer();

    process.stdout.on('resize', () => {
      this.detectTerminalSize();
      this.needsFullRedraw = true;
      // 重新初始化缓冲区以适应新尺寸
      this.initBuffer();
    });
  }

  private detectTerminalSize(): void {
    try {
      const cols = process.stdout.columns || 80;
      const rows = process.stdout.rows || 24;
      this.size = { width: cols, height: rows };
    } catch {
      this.size = { width: 80, height: 24 };
    }
  }

  private initBuffer(): void {
    this.buffer = [];
    for (let i = 0; i < this.size.height; i++) {
      this.buffer.push(new RenderLine(i));
    }
  }

  getSize(): Size {
    return { ...this.size };
  }

  setLine(row: number, text: string): void {
    this.ensureBuffer(row);
    this.buffer[row].setText(text);
  }

  getLine(row: number): string {
    this.ensureBuffer(row);
    return this.buffer[row].getText();
  }

  private ensureBuffer(row: number): void {
    while (this.buffer.length <= row) {
      this.buffer.push(new RenderLine(this.buffer.length));
    }
  }

  clear(): void {
    for (const line of this.buffer) {
      line.clear();
    }
    this.needsFullRedraw = true;
  }

  clearRange(startRow: number, endRow: number): void {
    for (let i = startRow; i <= endRow && i < this.buffer.length; i++) {
      this.buffer[i].clear();
    }
  }

  requestRender(): void {
    if (this.renderPending) return;

    const now = Date.now();
    const elapsed = now - this.lastRenderTime;

    if (elapsed >= this.MIN_RENDER_INTERVAL) {
      this.renderPending = false;
      this.performRender();
      this.lastRenderTime = now;
    } else {
      this.renderPending = true;
      setTimeout(() => {
        this.renderPending = false;
        this.performRender();
        this.lastRenderTime = Date.now();
      }, this.MIN_RENDER_INTERVAL - elapsed);
    }
  }

  private performRender(): void {
    this.renderCount++;

    if (this.needsFullRedraw) {
      this.fullRedraw();
      this.needsFullRedraw = false;
      return;
    }

    let hasDirtyLines = false;
    for (const line of this.buffer) {
      if (line.needsRender()) {
        hasDirtyLines = true;
        break;
      }
    }

    if (!hasDirtyLines) return;

    process.stdout.write(`\x1b[1;1H`);

    for (const line of this.buffer) {
      if (line.needsRender()) {
        this.renderLine(line.index, line.getText());
        line.markClean();
      } else {
        process.stdout.write(`\x1b[${line.index + 1};1H`);
      }
    }
  }

  private fullRedraw(): void {
    process.stdout.write('\x1b[?25l');
    process.stdout.write('\x1b[2J\x1b[H');

    for (const line of this.buffer) {
      this.renderLine(line.index, line.getText());
      line.markClean();
    }

    process.stdout.write('\x1b[?25h');
  }

  private renderLine(row: number, text: string): void {
    process.stdout.write(`\x1b[${row + 1};1H`);
    process.stdout.write('\x1b[2K');

    if (text.length > 0) {
      const truncated = text.substring(0, this.size.width);
      process.stdout.write(truncated);
    }
  }

  invalidate(): void {
    this.needsFullRedraw = true;
  }

  getStats() {
    return {
      renderCount: this.renderCount,
      bufferSize: this.buffer.length,
      terminalSize: this.size,
    };
  }

  destroy(): void {
    this.clear();
    this.fullRedraw();
    process.stdout.write('\x1b[?25h');
    process.stdout.write(`\x1b[${this.size.height};1H`);
  }
}

let globalInstance: TerminalRenderer | null = null;

export function getTerminalRenderer(): TerminalRenderer {
  if (!globalInstance) {
    globalInstance = new TerminalRenderer();
  }
  return globalInstance;
}
