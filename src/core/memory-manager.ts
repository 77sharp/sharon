/**
 * 记忆管理器核心模块
 * 管理长期记忆（MEMORY.md）和短期记忆（每日笔记）的读写、搜索和晋升
 * 
 * 设计参考：
 * - Claude Code: MEMORY.md 入口点 + 类型化记忆目录 + frontmatter 元数据
 * - OpenClaw: 每日笔记 + 短期→长期晋升 + 关键词搜索
 * 
 * 文件结构：
 * .sharon/memory/
 *   MEMORY.md              - 长期记忆（自动加载到系统提示词）
 *   memory/
 *     2026-05-09.md        - 今日笔记
 *     2026-05-08.md        - 昨日笔记
 * 
 * 记忆类型分类（参考 Claude Code）：
 * - user: 用户偏好、角色定义、沟通风格
 * - feedback: 用户反馈、方法指导、改进建议
 * - project: 项目上下文、技术栈、架构决策
 * - reference: 外部系统指针、文档引用、API 端点
 * 
 * 记忆层级：
 * - 长期记忆（MEMORY.md）：
 *   - 持久化存储，跨会话保留
 *   - 自动加载到系统提示词
 *   - 有行数和字节数限制，超出自动截断
 *   - 适用于：用户偏好、项目关键信息、重要决策
 * 
 * - 短期记忆（每日笔记）：
 *   - 按日期组织的临时记忆
 *   - 默认加载最近 2 天的笔记
 *   - 适用于：临时上下文、日常观察、待办事项
 * 
 * 搜索机制：
 * - 基于关键词的全文搜索
 * - 自动提取查询关键词（去除停用词）
 * - 同时搜索长期记忆和每日笔记
 * - 按匹配度排序（匹配关键词比例）
 * 
 * @module core/memory-manager
 */

import { homedir } from 'node:os';
import { cwd } from 'node:process';
import { join } from 'node:path';
import { mkdir, readdir, readFile, writeFile, stat, appendFile } from 'node:fs/promises';
import type {
  MemoryConfig,
  MemorySearchResult,
  MemoryFrontmatter,
  MemoryType
} from '../types/memory.js';

/** 合法的记忆类型集合，用于验证 */
const MEMORY_TYPES_SET = new Set<string>(['user', 'feedback', 'project', 'reference']);

/**
 * 默认记忆配置
 * 适用于大多数使用场景
 */
export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  memoryDir: join(cwd(), '.sharon', 'memory'),
  /** MEMORY.md 最大行数限制，超出自动截断 */
  maxEntrypointLines: 200,
  /** MEMORY.md 最大字节数限制（25KB），超出自动截断 */
  maxEntrypointBytes: 25_000,
  /** 搜索结果最大返回数量 */
  maxSearchResults: 10,
  /** 每日笔记加载天数（今天 + 最近 N 天） */
  dailyNotesDays: 2
};

/** 长期记忆入口点文件名 */
const ENTRYPOINT_NAME = 'MEMORY.md';

/** 每日笔记子目录名 */
const DAILY_DIR_NAME = 'memory';

/**
 * 记忆管理器类
 * 管理长期记忆和短期记忆的完整生命周期
 * 
 * 核心功能：
 * - 记忆存储：saveMemory（长期/短期）
 * - 记忆搜索：search（关键词匹配）
 * - 记忆读取：readFileContent（按行范围读取）
 * - 记忆列表：listFiles（列出所有记忆文件）
 * - 系统提示词注入：buildSystemPromptSection（自动加载到 Agent）
 * - 状态查询：getStatus（初始化状态、文件数量等）
 * 
 * 文件操作：
 * - ensureDirExists: 确保记忆目录存在
 * - loadEntrypoint / saveEntrypoint: 读写长期记忆
 * - loadDailyNotes / appendToDailyNote: 读写短期记忆
 * 
 * @example
 * ```typescript
 * const memory = new MemoryManager({ memoryDir: '~/.sharon/memory' });
 * 
 * // 保存长期记忆
 * await memory.saveMemory({
 *   type: 'user',
 *   content: '用户偏好使用 TypeScript',
 *   scope: 'long-term'
 * });
 * 
 * // 搜索记忆
 * const results = await memory.search('TypeScript');
 * 
 * // 构建系统提示词片段
 * const section = await memory.buildSystemPromptSection();
 * ```
 */
export class MemoryManager {
  /** 记忆配置 */
  private config: MemoryConfig;

  /**
   * 创建记忆管理器实例
   * @param config - 可选的部分配置，未提供的字段使用默认值
   */
  constructor(config?: Partial<MemoryConfig>) {
    this.config = { ...DEFAULT_MEMORY_CONFIG, ...config };
  }

  /**
   * 获取当前配置的副本
   * @returns 记忆配置对象
   */
  getConfig(): MemoryConfig {
    return { ...this.config };
  }

  /**
   * 获取记忆根目录路径
   * @returns 记忆目录的绝对路径
   */
  getMemoryDir(): string {
    return this.config.memoryDir;
  }

  /**
   * 获取长期记忆入口点文件路径
   * @returns MEMORY.md 的绝对路径
   */
  getEntrypointPath(): string {
    return join(this.config.memoryDir, ENTRYPOINT_NAME);
  }

  /**
   * 获取每日笔记目录路径
   * @returns memory/ 子目录的绝对路径
   */
  getDailyDir(): string {
    return join(this.config.memoryDir, DAILY_DIR_NAME);
  }

  /**
   * 获取指定日期的每日笔记文件路径
   * @param date - 日期对象，默认为今天
   * @returns 每日笔记文件的绝对路径（格式：YYYY-MM-DD.md）
   */
  getDailyNotePath(date?: Date): string {
    const d = date || new Date();
    const dateStr = d.toISOString().split('T')[0];
    return join(this.getDailyDir(), `${dateStr}.md`);
  }

  /**
   * 确保记忆目录和每日笔记子目录存在
   * 如果目录不存在则递归创建
   * 在所有文件操作前调用，确保目录结构完整
   */
  async ensureDirExists(): Promise<void> {
    await mkdir(this.config.memoryDir, { recursive: true });
    await mkdir(this.getDailyDir(), { recursive: true });
  }

  /**
   * 加载长期记忆入口点内容
   * 读取 MEMORY.md 文件内容，并自动截断超出限制的部分
   * 
   * 截断规则：
   * - 超过 maxEntrypointLines 行 → 截断到最大行数
   * - 超过 maxEntrypointBytes 字节 → 在最近的换行符处截断
   * - 截断后追加警告提示
   * 
   * @returns MEMORY.md 的内容字符串，文件不存在时返回空字符串
   */
  async loadEntrypoint(): Promise<string> {
    try {
      const content = await readFile(this.getEntrypointPath(), 'utf-8');
      return this.truncateEntrypoint(content);
    } catch {
      return '';
    }
  }

  /**
   * 保存长期记忆入口点内容
   * 完全覆盖写入 MEMORY.md 文件
   * 
   * @param content - 要写入的完整内容
   */
  async saveEntrypoint(content: string): Promise<void> {
    await this.ensureDirExists();
    await writeFile(this.getEntrypointPath(), content, 'utf-8');
  }

  /**
   * 追加内容到长期记忆入口点
   * 在 MEMORY.md 末尾追加新内容，自动处理分隔符
   * 
   * 分隔符逻辑：
   * - 如果现有内容不以换行结尾，添加双换行分隔
   * - 如果以换行结尾，添加单换行分隔
   * 
   * @param section - 要追加的内容片段
   */
  async appendToEntrypoint(section: string): Promise<void> {
    await this.ensureDirExists();
    const existing = await this.loadEntrypoint();
    const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n\n' : '\n';
    await appendFile(this.getEntrypointPath(), `${separator}${section}`, 'utf-8');
  }

  /**
   * 加载每日笔记内容
   * 读取最近 N 天的每日笔记并拼接
   * 
   * 加载顺序：今天 → 昨天 → 前天 ...
   * 每个笔记以日期标题和分隔线区分
   * 缺失的日期笔记会被跳过
   * 
   * @param days - 要加载的天数，默认使用配置中的 dailyNotesDays
   * @returns 拼接后的每日笔记内容，无笔记时返回空字符串
   */
  async loadDailyNotes(days?: number): Promise<string> {
    const loadDays = days ?? this.config.dailyNotesDays;
    const parts: string[] = [];
    const today = new Date();

    for (let i = 0; i < loadDays; i++) {
      const date = new Date(today);
      date.setDate(date.getDate() - i);
      const path = this.getDailyNotePath(date);
      try {
        const content = await readFile(path, 'utf-8');
        const dateStr = date.toISOString().split('T')[0];
        parts.push(`## Daily Note: ${dateStr}\n\n${content}`);
      } catch {
        // skip missing daily notes
      }
    }

    return parts.join('\n\n---\n\n');
  }

  /**
   * 追加内容到每日笔记
   * 在指定日期的笔记末尾追加内容
   * 如果笔记文件不存在，则创建新文件
   * 
   * @param content - 要追加的内容
   * @param date - 目标日期，默认为今天
   */
  async appendToDailyNote(content: string, date?: Date): Promise<void> {
    await this.ensureDirExists();
    const path = this.getDailyNotePath(date);
    try {
      const existing = await readFile(path, 'utf-8');
      const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n\n' : '';
      await appendFile(path, `${separator}${content}`, 'utf-8');
    } catch {
      await writeFile(path, content, 'utf-8');
    }
  }

  /**
   * 保存记忆
   * 根据作用域将记忆保存到长期记忆或短期记忆
   * 
   * 保存逻辑：
   * - long-term: 追加到 MEMORY.md，以 Markdown 标题格式组织
   * - short-term: 追加到今日每日笔记，以列表项格式组织
   * 
   * 长期记忆格式：
   * ```markdown
   * ### [type] 标题
   * 
   * 内容
   * ```
   * 
   * 短期记忆格式：
   * ```markdown
   * - [type] 内容
   * ```
   * 
   * @param params - 保存参数（类型、内容、描述、作用域）
   * @returns 保存结果（成功/失败、文件路径、可能的错误信息）
   */
  async saveMemory(params: {
    type: MemoryType;
    content: string;
    description?: string;
    scope: 'long-term' | 'short-term';
  }): Promise<{ success: boolean; path: string; error?: string }> {
    await this.ensureDirExists();

    if (params.scope === 'long-term') {
      try {
        const title = params.description || params.content.slice(0, 60);
        await this.appendToEntrypoint(`\n### [${params.type}] ${title}\n\n${params.content}\n`);
        return { success: true, path: ENTRYPOINT_NAME };
      } catch (error) {
        return {
          success: false,
          path: ENTRYPOINT_NAME,
          error: error instanceof Error ? error.message : String(error)
        };
      }
    } else {
      try {
        await this.appendToDailyNote(`\n- [${params.type}] ${params.content}\n`);
        const relativePath = join(DAILY_DIR_NAME, `${new Date().toISOString().split('T')[0]}.md`);
        return { success: true, path: relativePath };
      } catch (error) {
        return {
          success: false,
          path: this.getDailyNotePath(),
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }
  }

  /**
   * 搜索记忆
   * 在长期记忆和每日笔记中搜索匹配的内容
   * 
   * 搜索流程：
   * 1. 提取查询关键词（去除停用词）
   * 2. 搜索 MEMORY.md 中的匹配行
   * 3. 搜索所有每日笔记中的匹配行
   * 4. 按相关度分数排序
   * 5. 返回前 N 条结果
   * 
   * 相关度计算：
   * score = 匹配的关键词数 / 总关键词数
   * 完全匹配所有关键词的行得分为 1.0
   * 
   * @param query - 搜索查询字符串
   * @param maxResults - 最大返回结果数，默认使用配置值
   * @returns 按相关度排序的搜索结果数组
   */
  async search(query: string, maxResults?: number): Promise<MemorySearchResult[]> {
    const limit = maxResults ?? this.config.maxSearchResults;
    const keywords = this.extractKeywords(query);

    if (keywords.length === 0) {
      return [];
    }

    const results: MemorySearchResult[] = [];

    const entrypointResults = await this.searchFile(this.getEntrypointPath(), keywords, ENTRYPOINT_NAME);
    results.push(...entrypointResults);

    const dailyResults = await this.searchDailyNotes(keywords);
    results.push(...dailyResults);

    results.sort((a, b) => b.score - a.score);

    return results.slice(0, limit);
  }

  /**
   * 读取记忆文件内容
   * 支持按行范围读取，适用于大文件的部分读取
   * 
   * @param relativePath - 相对于记忆根目录的文件路径
   * @param from - 起始行号（从 0 开始），默认 0
   * @param lines - 读取行数，默认读取全部
   * @returns 文件内容字符串
   * @throws 当文件不存在或无法读取时抛出错误
   */
  async readFileContent(relativePath: string, from?: number, lines?: number): Promise<string> {
    const absolutePath = join(this.config.memoryDir, relativePath);
    try {
      const content = await readFile(absolutePath, 'utf-8');
      const allLines = content.split('\n');

      const startLine = from ?? 0;
      const lineCount = lines ?? allLines.length;
      const endLine = Math.min(startLine + lineCount, allLines.length);

      return allLines.slice(startLine, endLine).join('\n');
    } catch {
      throw new Error(`Cannot read memory file: ${relativePath}`);
    }
  }

  /**
   * 列出所有记忆文件
   * 返回记忆根目录下的所有文件信息，按修改时间倒序排列
   * 
   * 包含的文件：
   * - MEMORY.md（长期记忆入口点）
   * - memory/*.md（每日笔记）
   * 
   * @returns 文件信息数组（路径、大小、修改时间）
   */
  async listFiles(): Promise<Array<{ path: string; size: number; mtimeMs: number }>> {
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];

    try {
      const entrypointStat = await stat(this.getEntrypointPath());
      files.push({
        path: ENTRYPOINT_NAME,
        size: entrypointStat.size,
        mtimeMs: entrypointStat.mtimeMs
      });
    } catch {
      // entrypoint doesn't exist yet
    }

    try {
      const dailyEntries = await readdir(this.getDailyDir(), { withFileTypes: true });
      for (const entry of dailyEntries) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          const fullPath = join(this.getDailyDir(), entry.name);
          try {
            const fstat = await stat(fullPath);
            files.push({
              path: join(DAILY_DIR_NAME, entry.name),
              size: fstat.size,
              mtimeMs: fstat.mtimeMs
            });
          } catch {
            // skip unreadable files
          }
        }
      }
    } catch {
      // daily dir doesn't exist yet
    }

    return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  /**
   * 构建系统提示词片段
   * 将长期记忆和每日笔记格式化为可注入系统提示词的文本
   * 
   * 输出格式：
   * ```markdown
   * ## Long-term Memory (MEMORY.md)
   * 
   * [长期记忆内容]
   * 
   * ---
   * 
   * ## Recent Daily Notes
   * 
   * [每日笔记内容]
   * ```
   * 
   * 如果没有任何记忆内容，返回空字符串
   * 
   * @returns 格式化的记忆内容字符串，用于注入系统提示词
   */
  async buildSystemPromptSection(): Promise<string> {
    const entrypoint = await this.loadEntrypoint();
    const dailyNotes = await this.loadDailyNotes();

    const parts: string[] = [];

    if (entrypoint) {
      parts.push('## Long-term Memory (MEMORY.md)\n\n' + entrypoint);
    }

    if (dailyNotes) {
      parts.push('## Recent Daily Notes\n\n' + dailyNotes);
    }

    if (parts.length === 0) {
      return '';
    }

    return parts.join('\n\n---\n\n');
  }

  /**
   * 获取记忆系统状态
   * 返回记忆系统的初始化状态和文件统计信息
   * 
   * @returns 状态对象，包含：
   * - initialized: 是否已初始化（存在任何记忆文件）
   * - entrypointExists: MEMORY.md 是否存在
   * - entrypointSize: MEMORY.md 文件大小（字节）
   * - dailyNoteCount: 每日笔记文件数量
   * - memoryDir: 记忆根目录路径
   */
  async getStatus(): Promise<{
    initialized: boolean;
    entrypointExists: boolean;
    entrypointSize: number;
    dailyNoteCount: number;
    memoryDir: string;
  }> {
    let entrypointExists = false;
    let entrypointSize = 0;
    let dailyNoteCount = 0;

    try {
      const eStat = await stat(this.getEntrypointPath());
      entrypointExists = true;
      entrypointSize = eStat.size;
    } catch {
      // doesn't exist
    }

    try {
      const entries = await readdir(this.getDailyDir(), { withFileTypes: true });
      dailyNoteCount = entries.filter(e => e.isFile() && e.name.endsWith('.md')).length;
    } catch {
      // doesn't exist
    }

    return {
      initialized: entrypointExists || dailyNoteCount > 0,
      entrypointExists,
      entrypointSize,
      dailyNoteCount,
      memoryDir: this.config.memoryDir
    };
  }

  /**
   * 截断入口点内容
   * 当 MEMORY.md 超过行数或字节数限制时进行截断
   * 
   * 截断策略：
   * 1. 先检查行数限制，超出则截断到最大行数
   * 2. 再检查字节数限制，超出则在最近的换行符处截断
   * 3. 截断后追加警告提示，提醒保持内容简洁
   * 
   * @param raw - 原始内容字符串
   * @returns 截断后的内容字符串
   */
  private truncateEntrypoint(raw: string): string {
    const trimmed = raw.trim();
    const contentLines = trimmed.split('\n');
    const lineCount = contentLines.length;
    const byteCount = trimmed.length;

    const wasLineTruncated = lineCount > this.config.maxEntrypointLines;
    const wasByteTruncated = byteCount > this.config.maxEntrypointBytes;

    if (!wasLineTruncated && !wasByteTruncated) {
      return trimmed;
    }

    let truncated = wasLineTruncated
      ? contentLines.slice(0, this.config.maxEntrypointLines).join('\n')
      : trimmed;

    if (truncated.length > this.config.maxEntrypointBytes) {
      const cutAt = truncated.lastIndexOf('\n', this.config.maxEntrypointBytes);
      truncated = truncated.slice(0, cutAt > 0 ? cutAt : this.config.maxEntrypointBytes);
    }

    return truncated + `\n\n> WARNING: ${ENTRYPOINT_NAME} was truncated. Keep entries concise.`;
  }

  /**
   * 构建 Frontmatter 字符串
   * 生成 YAML 格式的文件头部元数据
   * 
   * 输出格式：
   * ```yaml
   * ---
   * type: user
   * description: "用户偏好"
   * created: 2026-05-09T12:00:00.000Z
   * ---
   * ```
   * 
   * @param meta - 元数据对象（类型和可选描述）
   * @returns 格式化的 Frontmatter 字符串
   */
  private buildFrontmatter(meta: { type: MemoryType; description?: string }): string {
    const lines = ['---'];
    lines.push(`type: ${meta.type}`);
    if (meta.description) {
      lines.push(`description: "${meta.description.replace(/"/g, '\\"')}"`);
    }
    lines.push(`created: ${new Date().toISOString()}`);
    lines.push('---');
    return lines.join('\n');
  }

  /**
   * 解析 Frontmatter
   * 从文件内容中提取 YAML 头部元数据
   * 
   * 解析规则：
   * - 必须以 "---" 开头
   * - 寻找第二个 "---" 作为结束标记
   * - 解析 key: value 格式的属性行
   * - 字符串值支持双引号包裹
   * 
   * @param content - 文件内容字符串
   * @returns 解析结果，包含 frontmatter 对象和正文内容
   */
  private parseFrontmatter(content: string): { frontmatter: MemoryFrontmatter; body: string } {
    const frontmatter: MemoryFrontmatter = {};

    if (!content.startsWith('---')) {
      return { frontmatter, body: content };
    }

    const endIdx = content.indexOf('---', 3);
    if (endIdx === -1) {
      return { frontmatter, body: content };
    }

    const fmText = content.slice(3, endIdx).trim();
    const body = content.slice(endIdx + 3).trim();

    for (const line of fmText.split('\n')) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim();
      let value: string = line.slice(colonIdx + 1).trim();

      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }

      if (key === 'type' && MEMORY_TYPES_SET.has(value)) {
        frontmatter.type = value as MemoryType;
      } else if (key === 'description') {
        frontmatter.description = value;
      } else if (key === 'created') {
        frontmatter.created = value;
      } else if (key === 'updated') {
        frontmatter.updated = value;
      }
    }

    return { frontmatter, body };
  }

  /**
   * 从查询字符串中提取关键词
   * 去除英文停用词，保留有意义的词汇
   * 
   * 处理流程：
   * 1. 转换为小写
   * 2. 按空白和标点符号分割
   * 3. 过滤掉单字符词和停用词
   * 
   * 停用词列表包含：
   * - 冠词（a, an, the）
   * - 介词（in, on, at, with）
   * - 连词（and, but, or）
   * - 代词（I, you, he, she）
   * - 助动词（is, are, was, were）
   * - 其他常见无意义词
   * 
   * @param query - 搜索查询字符串
   * @returns 提取的关键词数组
   */
  private extractKeywords(query: string): string[] {
    const stopWords = new Set([
      'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
      'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
      'should', 'may', 'might', 'shall', 'can', 'need', 'dare', 'ought',
      'used', 'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
      'as', 'into', 'through', 'during', 'before', 'after', 'above', 'below',
      'between', 'out', 'off', 'over', 'under', 'again', 'further', 'then',
      'once', 'and', 'but', 'or', 'nor', 'not', 'so', 'yet', 'both',
      'either', 'neither', 'each', 'every', 'all', 'any', 'few', 'more',
      'most', 'other', 'some', 'such', 'no', 'only', 'own', 'same', 'than',
      'too', 'very', 'just', 'because', 'if', 'when', 'where', 'how',
      'what', 'which', 'who', 'whom', 'this', 'that', 'these', 'those',
      'i', 'me', 'my', 'myself', 'we', 'our', 'ours', 'ourselves',
      'you', 'your', 'yours', 'yourself', 'yourselves', 'he', 'him', 'his',
      'she', 'her', 'hers', 'it', 'its', 'they', 'them', 'their', 'theirs',
      'about', 'up', 'there', 'here', 'also', 'much', 'well',
    ]);

    return query
      .toLowerCase()
      .split(/[\s\p{P}]+/u)
      .filter(word => word.length > 1 && !stopWords.has(word));
  }

  /**
   * 搜索单个文件
   * 在指定文件中逐行搜索关键词匹配
   * 
   * 搜索逻辑：
   * 1. 读取文件内容
   * 2. 解析 Frontmatter 获取元数据
   * 3. 逐行检查是否包含关键词
   * 4. 计算匹配度分数（匹配关键词数 / 总关键词数）
   * 5. 提取匹配行及其上下文作为片段
   * 
   * @param filePath - 文件绝对路径
   * @param keywords - 搜索关键词数组
   * @param relativePath - 用于结果展示的相对路径
   * @returns 匹配结果数组
   */
  private async searchFile(
    filePath: string,
    keywords: string[],
    relativePath: string
  ): Promise<MemorySearchResult[]> {
    const results: MemorySearchResult[] = [];

    try {
      const content = await readFile(filePath, 'utf-8');
      const fStat = await stat(filePath);
      const { frontmatter } = this.parseFrontmatter(content);

      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const lineLower = lines[i].toLowerCase();
        let matchCount = 0;
        for (const kw of keywords) {
          if (lineLower.includes(kw)) {
            matchCount++;
          }
        }

        if (matchCount > 0) {
          const score = matchCount / keywords.length;
          const startLine = Math.max(0, i - 1);
          const endLine = Math.min(lines.length, i + 2);
          const snippet = lines.slice(startLine, endLine).join('\n');

          results.push({
            filePath: relativePath,
            snippet,
            score,
            type: frontmatter.type,
            mtimeMs: fStat.mtimeMs
          });
        }
      }
    } catch {
      // file doesn't exist or can't be read
    }

    return results;
  }

  /**
   * 搜索每日笔记目录
   * 遍历所有每日笔记文件，逐个搜索关键词
   * 
   * 遍历顺序：按文件名倒序（最新的笔记优先）
   * 
   * @param keywords - 搜索关键词数组
   * @returns 所有每日笔记中的匹配结果
   */
  private async searchDailyNotes(keywords: string[]): Promise<MemorySearchResult[]> {
    const results: MemorySearchResult[] = [];

    try {
      const entries = await readdir(this.getDailyDir(), { withFileTypes: true });
      const mdFiles = entries
        .filter(e => e.isFile() && e.name.endsWith('.md'))
        .sort((a, b) => b.name.localeCompare(a.name));

      for (const entry of mdFiles) {
        const fullPath = join(this.getDailyDir(), entry.name);
        const relativePath = join(DAILY_DIR_NAME, entry.name);
        const fileResults = await this.searchFile(fullPath, keywords, relativePath);
        results.push(...fileResults);
      }
    } catch {
      // daily dir doesn't exist
    }

    return results;
  }
}

/**
 * 获取默认记忆目录路径
 * 返回 ~/.sharon/memory/ 的绝对路径
 * 
 * @returns 默认记忆目录路径
 */
export function getDefaultMemoryDir(): string {
  return join(cwd(), '.sharon', 'memory');
}

export default MemoryManager;
