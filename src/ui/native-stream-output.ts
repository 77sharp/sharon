/**
 * 原生流式输出管理器
 * 
 * 解决 Ink TUI 闪烁问题的最终方案：
 * 
 * 核心思路：
 * - 将流式输出从 React/Ink 的状态管理中完全解耦
 * - 使用原生 process.stdout + ANSI 转义序列直接写入终端
 * - 流式文本在固定位置原地更新，不触发任何 React 重渲染
 * 
 * 工作原理：
 * 1. 初始化时记录流式输出区域的起始位置（行号）
 * 2. 每次更新时：移动光标 → 清除旧内容 → 写入新内容
 * 3. 完全绕过 Virtual DOM 和布局计算
 *
 * @module ui/native-stream-output
 */

export class NativeStreamOutput {
  /** 是否已初始化 */
  private initialized = false;
  
  /** 流式输出区域的起始行号（相对于屏幕顶部） */
  private startRow = 0;
  
  /** 当前显示的文本内容 */
  private currentText = '';
  
  /** 是否正在流式输出 */
  private isStreaming = false;
  
  /** 前缀文本（如 "✨ Sharon: "） */
  private readonly prefix: string;
  
  /** 终端列数（用于换行计算） */
  private terminalCols = 80;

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
        this.terminalCols = process.stdout.columns;
      }
      
      // 监听终端尺寸变化
      process.stdout.on('resize', () => {
        if (process.stdout.columns && process.stdout.columns > 0) {
          this.terminalCols = process.stdout.columns;
        }
      });
    } catch {
      // 使用默认值
    }
  }

  /**
   * 初始化流式输出区域
   * 应在 Ink 渲染完静态内容后调用
   * 
   * @param row - 流式输出区域的起始行号（通常在所有静态内容之后）
   */
  init(row: number): void {
    this.startRow = row;
    this.initialized = true;
    
    // 移动光标到起始位置并准备接收输入
    this.moveToStart();
  }

  /**
   * 移动光标到流式输出区域起始位置
   */
  private moveToStart(): void {
    if (!this.initialized) return;
    
    // ANSI: 移动光标到指定行列 (1-based)
    process.stdout.write(`\x1b[${this.startRow};1H`);
  }

  /**
   * 清除流式输出区域的内容
   * 从当前位置清除到行尾，以及后续所有行（如果有多行内容）
   */
  private clearContent(): void {
    if (!this.initialized) return;
    
    // 计算当前内容占用的行数
    const contentLines = this.getContentLineCount(this.currentText);
    
    // 清除当前行及之后的所有行
    for (let i = 0; i <= contentLines; i++) {
      process.stdout.write(`\x1b[${this.startRow + i};1H`); // 移动到该行开头
      process.stdout.write('\x1b[2K'); // 清除整行
    }
    
    // 回到起始位置
    this.moveToStart();
  }

  /**
   * 计算文本内容占用的行数
   */
  private getContentLineCount(text: string): number {
    if (!text) return 0;
    
    const displayText = `${this.prefix}${text}`;
    const lines = Math.ceil(displayText.length / this.terminalCols);
    return Math.max(1, lines);
  }

  /**
   * 更新流式输出的文本内容
   * 
   * 这是核心方法！直接写入终端，不经过 React 状态
   * 
   * @param text - 新的文本内容
   * @param streaming - 是否仍在流式输出中（显示光标）
   */
  update(text: string, streaming: boolean = true): void {
    if (!this.initialized) {
      // 如果未初始化，先尝试自动初始化
      this.init(this.getCursorPosition().row + 1);
    }

    this.isStreaming = streaming;
    
    // 清除旧内容
    this.clearContent();
    
    // 更新内部状态
    this.currentText = text;
    
    // 构建要显示的文本
    const cursor = streaming ? '▊' : '';
    const displayText = text ? `${this.prefix}${text}${cursor}` : '';
    
    if (displayText) {
      // 直接写入新内容
      process.stdout.write(displayText);
      
      // 确保光标在文本末尾（Ink 可能会移动它）
      // 不需要额外操作，因为 write 后光标就在末尾
    }
  }

  /**
   * 获取当前光标位置
   * 注意：这可能不准确，因为 Ink 可能在我们之后移动了光标
   */
  private getCursorPosition(): { row: number; col: number } {
    // 这是一个近似值
    // 更准确的方法需要读取终端响应，但在非 raw mode 下不可靠
    return { row: this.startRow, col: 1 };
  }

  /**
   * 开始新的流式输出会话
   * 重置状态并准备接收新内容
   */
  start(): void {
    this.currentText = '';
    this.isStreaming = true;
    this.update('', true);
  }

  /**
   * 结束流式输出会话
   * 最终确定显示的文本
   */
  end(finalText?: string): void {
    this.isStreaming = false;
    if (finalText !== undefined) {
      this.update(finalText, false);
    } else {
      // 只移除光标
      this.clearContent();
      const displayText = this.currentText ? `${this.prefix}${this.currentText}` : '';
      if (displayText) {
        process.stdout.write(displayText);
      }
    }
  }

  /**
   * 完全清理流式输出区域
   * 用于将内容"移交"给 Ink 管理（如添加到历史消息）
   */
  clear(): void {
    this.clearContent();
    this.currentText = '';
    this.isStreaming = false;
  }

  /**
   * 获取当前文本内容
   */
  getText(): string {
    return this.currentText;
  }

  /**
   * 检查是否正在流式输出
   */
  getIsStreaming(): boolean {
    return this.isStreaming;
  }

  /**
   * 销毁实例，清理资源
   */
  destroy(): void {
    this.clear();
    this.initialized = false;
  }
}

/**
 * 创建全局单例实例
 */
let globalInstance: NativeStreamOutput | null = null;

export function getNativeStreamOutput(): NativeStreamOutput {
  if (!globalInstance) {
    globalInstance = new NativeStreamOutput();
  }
  return globalInstance;
}

export default NativeStreamOutput;
