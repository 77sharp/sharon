/**
 * 记忆系统类型定义模块
 * 定义记忆管理器的接口、记忆条目和搜索结果等类型
 * 
 * 设计参考：
 * - Claude Code: 类型化记忆分类（user/feedback/project/reference）
 * - OpenClaw: 短期/长期记忆分层，每日笔记
 */

/**
 * 记忆类型枚举
 * 约束记忆的分类，只保存不可从当前项目状态推导出的信息
 */
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/**
 * 记忆条目
 * 表示单条记忆记录，包含元数据和内容
 */
export interface MemoryEntry {
  /** 记忆类型 */
  type: MemoryType;
  
  /** 记忆内容摘要（用于搜索和展示） */
  description: string;
  
  /** 记忆正文 */
  content: string;
  
  /** 创建时间 */
  createdAt: Date;
  
  /** 来源文件路径（相对于记忆根目录） */
  sourceFile: string;
}

/**
 * 记忆搜索结果
 * 搜索操作返回的单条匹配结果
 */
export interface MemorySearchResult {
  /** 匹配的文件路径（相对于记忆根目录） */
  filePath: string;
  
  /** 匹配的内容片段 */
  snippet: string;
  
  /** 匹配的相关度分数（0-1，越高越相关） */
  score: number;
  
  /** 记忆类型（如果可从 frontmatter 解析） */
  type: MemoryType | undefined;
  
  /** 文件最后修改时间 */
  mtimeMs: number;
}

/**
 * 记忆管理器配置
 */
export interface MemoryConfig {
  /** 记忆根目录路径 */
  memoryDir: string;
  
  /** MEMORY.md 最大行数限制 */
  maxEntrypointLines: number;
  
  /** MEMORY.md 最大字节数限制 */
  maxEntrypointBytes: number;
  
  /** 搜索结果最大返回数量 */
  maxSearchResults: number;
  
  /** 每日笔记加载天数（今天 + 最近 N 天） */
  dailyNotesDays: number;
}

/**
 * 记忆保存参数
 * memory_save 工具的输入参数
 */
export interface MemorySaveParams {
  /** 记忆类型 */
  type: MemoryType;
  
  /** 记忆内容 */
  content: string;
  
  /** 记忆描述/摘要 */
  description?: string;
  
  /** 保存位置：long-term 写入 MEMORY.md，short-term 写入每日笔记 */
  scope: 'long-term' | 'short-term';
}

/**
 * 记忆搜索参数
 * memory_search 工具的输入参数
 */
export interface MemorySearchParams {
  /** 搜索查询关键词 */
  query: string;
  
  /** 最大返回结果数 */
  maxResults?: number;
}

/**
 * 记忆读取参数
 * memory_read 工具的输入参数
 */
export interface MemoryReadParams {
  /** 要读取的文件名（相对于记忆目录） */
  path: string;
  
  /** 起始行号（从 0 开始） */
  from?: number;
  
  /** 读取行数 */
  lines?: number;
}

/**
 * Frontmatter 结构
 * 记忆文件的 YAML 头部元数据
 */
export interface MemoryFrontmatter {
  /** 记忆类型 */
  type?: MemoryType;
  
  /** 记忆描述 */
  description?: string;
  
  /** 创建日期 */
  created?: string;
  
  /** 最后更新日期 */
  updated?: string;
}
